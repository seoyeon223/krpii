"""관리 화면. 서버에서 그리는 HTML이고, 일부만 바꿀 때 HTMX를 쓴다.

권한 검사와 변경은 모두 routes/의 API 함수를 그대로 부른다. 화면에만 있는 규칙을 만들지 않는다.
"""

from datetime import date, datetime, time, timedelta
from pathlib import Path
from typing import Annotated
from urllib.parse import urlencode
from uuid import UUID

from fastapi import APIRouter, Depends, Form, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import HTMLResponse, RedirectResponse
from fastapi.templating import Jinja2Templates
from pydantic import ValidationError
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import labels
from .pii_types import ALL_TYPES, PiiType
from .routes import auth, keys, logs, policies, summary, teams, users
from .routes import settings as settings_routes
from .security import csrf_token
from .session import Admin, AnyUser, Config, Manager, Pool, User, current_user, same_origin

router = APIRouter(default_response_class=HTMLResponse)
templates = Jinja2Templates(directory=Path(__file__).parent / "templates")
templates.env.globals["L"] = labels
templates.env.filters["when"] = labels.when


def page(request: Request, user: User, name: str, status_code: int = 200, **context) -> HTMLResponse:
    return templates.TemplateResponse(
        request, name, {"user": user, "csrf": csrf_token(user.session_token), **context}, status_code=status_code)


def go(url: str) -> Response:
    """HTMX 요청에 대한 이동. 일반 리다이렉트는 HTMX가 따라가서 화면 조각으로 끼워 넣는다."""
    return Response(headers={"HX-Redirect": url})


def saved(request: Request, text: str = "저장했습니다") -> HTMLResponse:
    return templates.TemplateResponse(request, "_message.html", {"text": text, "ok": True})


# ─── 로그인 ───

@router.get("/login")
def login_page(request: Request, pool: Pool, settings: Config):
    try:
        current_user(request, pool, settings)
        return RedirectResponse("/", 303)
    except HTTPException:
        return templates.TemplateResponse(request, "login.html")


@router.post("/login", dependencies=[Depends(same_origin)])
def login(request: Request, pool: Pool, settings: Config, email: Annotated[str, Form()] = "", password: Annotated[str, Form()] = ""):
    response = RedirectResponse("/", 303)
    try:
        auth.login(auth.Login(email=email, password=password), request, response, pool, settings)
        return response
    except ValidationError:
        status, error = 401, "이메일 또는 비밀번호가 맞지 않습니다"
    except HTTPException as e:
        status, error = e.status_code, e.detail
    return templates.TemplateResponse(request, "login.html", {"error": error}, status_code=status)


@router.post("/logout")
def logout(user: AnyUser, pool: Pool, settings: Config):
    response = go("/login")
    auth.logout(user, response, pool, settings)
    return response


# ─── 요약 ───

@router.get("/")
def home(request: Request, user: AnyUser, pool: Pool):
    rows = summary.summary(user, pool, days=7)
    totals = {k: sum(r[k] for r in rows) for k in ("requests", "with_pii", "blocked", "errors")}
    pii = {}
    for r in rows:
        for t, n in r["pii_counts"].items():
            pii[t] = pii.get(t, 0) + n
    return page(request, user, "home.html", rows=rows, totals=totals, pii=sorted(pii.items(), key=lambda x: -x[1]))


# ─── 팀, 정책, 키 ───

@router.get("/teams")
def teams_page(request: Request, user: AnyUser, pool: Pool):
    return page(request, user, "teams.html", teams=teams.list_teams(user, pool))


@router.post("/teams")
def create_team(body: Annotated[teams.TeamCreate, Form()], user: Admin, pool: Pool):
    return go(f"/teams/{teams.create_team(body, user, pool)['id']}")


@router.get("/teams/{team_id}")
def team_page(request: Request, team_id: UUID, user: AnyUser, pool: Pool):
    return page(request, user, "team.html", team=teams.get_team(team_id, user, pool), can_edit=user.role != "auditor",
                policies=policies.list_policies(team_id, user, pool), keys=keys.list_keys(team_id, user, pool))


@router.patch("/teams/{team_id}")
def update_team(team_id: UUID, body: Annotated[teams.TeamUpdate, Form()], user: Admin, pool: Pool):
    teams.update_team(team_id, body, user, pool)
    return go(f"/teams/{team_id}")


@router.put("/teams/{team_id}/policies/{pii_type}")
def set_policy(request: Request, team_id: UUID, pii_type: PiiType, body: Annotated[policies.PolicyUpdate, Form()], user: Manager, pool: Pool):
    row = policies.set_policy(team_id, pii_type, body, user, pool)
    return page(request, user, "_policy_row.html", p=row, team={"id": team_id}, can_edit=True)


@router.post("/teams/{team_id}/keys")
def create_key(request: Request, team_id: UUID, body: Annotated[keys.KeyCreate, Form()], user: Manager, pool: Pool):
    """원본 키는 이 응답에만 있다. 화면을 떠나면 다시 볼 수 없다."""
    created = keys.create_key(team_id, body, user, pool)
    return page(request, user, "_key_created.html", created=created, team={"id": team_id}, can_edit=True,
                keys=keys.list_keys(team_id, user, pool))


@router.post("/teams/{team_id}/keys/{key_id}/revoke")
def revoke_key(request: Request, team_id: UUID, key_id: str, user: Manager, pool: Pool):
    return page(request, user, "_key_row.html", k=keys.revoke_key(team_id, key_id, user, pool), team={"id": team_id}, can_edit=True)


# ─── 기록 ───

def parse_filter(request: Request, model: type[logs.Page]) -> tuple[logs.Page, dict[str, str], str | None]:
    """빈 칸은 조건이 아니다. 날짜는 한국 시간 하루로 바꾼다. 잘못된 조건이면 이유를 돌려준다."""
    raw = {k: v.strip() for k, v in request.query_params.items() if v.strip()}
    data: dict = dict(raw)
    try:
        for key, extra in (("since", 0), ("until", 1)):  # 종료일은 그날까지 포함한다
            if key in data:
                data[key] = datetime.combine(date.fromisoformat(data[key]) + timedelta(days=extra), time(), labels.TZ)
        return model.model_validate(data), raw, None
    except ValidationError as e:
        names = ", ".join(dict.fromkeys(labels.FIELD.get(str(x["loc"][0]), str(x["loc"][0])) for x in e.errors() if x["loc"]))
        return model(), raw, f"조건을 확인하세요: {names}"
    except (ValueError, OverflowError):
        return model(), raw, "날짜를 확인하세요"


def log_page(request: Request, user: User, pool: Pool, name: str, fetch, model: type[logs.Page]) -> HTMLResponse:
    filters, raw, error = parse_filter(request, model)
    result = {"items": [], "next": None} if error else fetch(filters, user, pool)
    more = f"{request.url.path}?{urlencode({**raw, 'before': result['next']})}" if result["next"] else None
    context = {"items": result["items"], "more": more}
    if "before" in raw and "hx-request" in request.headers and not error:
        return page(request, user, f"_{name}_rows.html", team_names=team_names(user, pool), **context)
    return page(request, user, f"{name}.html", 422 if error else 200, error=error, raw=raw, types=ALL_TYPES,
                team_names=team_names(user, pool), **context)


def team_names(user: User, pool: Pool) -> dict[str, str]:
    return {str(t["id"]): t["name"] for t in teams.list_teams(user, pool)}


@router.get("/logs")
def logs_page(request: Request, user: AnyUser, pool: Pool):
    return log_page(request, user, pool, "logs", logs.request_logs, logs.RequestFilter)


@router.get("/changes")
def changes_page(request: Request, user: AnyUser, pool: Pool):
    return log_page(request, user, pool, "changes", logs.change_logs, logs.ChangeFilter)


# ─── 사용자, 설정 ───

@router.get("/users")
def users_page(request: Request, user: AnyUser, pool: Pool):
    return page(request, user, "users.html", users=users.list_users(user, pool), team_names=team_names(user, pool))


@router.post("/users")
def create_user(body: Annotated[users.UserCreate, Form()], user: Admin, pool: Pool):
    users.create_user(body, user, pool)
    return go("/users")


@router.patch("/users/{user_id}")
def update_user(request: Request, user_id: UUID, body: Annotated[users.UserUpdate, Form()], user: Admin, pool: Pool):
    row = users.update_user(user_id, body, user, pool)
    return page(request, user, "_user_row.html", u=row, team_names=team_names(user, pool), done=True)


@router.get("/settings")
def settings_page(request: Request, user: AnyUser, pool: Pool):
    return page(request, user, "settings.html", settings=settings_routes.get_settings(user, pool))


@router.patch("/settings")
def update_settings(request: Request, body: Annotated[settings_routes.SettingsUpdate, Form()], user: Admin, pool: Pool):
    settings_routes.update_settings(body, user, pool)
    return saved(request)


@router.post("/password")
def change_password(request: Request, body: Annotated[auth.PasswordChange, Form()], user: AnyUser, pool: Pool):
    auth.change_password(body, user, request, pool)
    return saved(request, "비밀번호를 바꿨습니다. 다른 기기의 로그인은 끝났습니다")


# ─── 오류 ───

def error_response(request: Request, status: int, text: str, headers: dict | None = None) -> Response:
    headers = dict(headers or {})
    if "hx-request" in request.headers:
        if status == 401:
            headers["HX-Redirect"] = "/login"
        return templates.TemplateResponse(request, "_message.html", {"text": text, "ok": False}, status_code=status, headers=headers)
    if status == 401:
        return RedirectResponse("/login", 303)
    return templates.TemplateResponse(request, "error.html", {"text": text}, status_code=status, headers=headers)


def http_error(request: Request, exc: StarletteHTTPException) -> Response:
    text = "페이지가 없습니다" if exc.detail == "Not Found" else str(exc.detail)
    return error_response(request, exc.status_code, text, exc.headers)


def validation_error(request: Request, exc: RequestValidationError) -> Response:
    """입력값은 되돌려 주지 않는다."""
    names = dict.fromkeys(labels.FIELD.get(str(e["loc"][-1]), str(e["loc"][-1])) for e in exc.errors() if e["loc"])
    return error_response(request, 422, "입력값을 확인하세요: " + ", ".join(names))
