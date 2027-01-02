"""요청 기록과 변경 기록 조회. 고치거나 지우는 API는 없다 (DB 계정에도 권한이 없다)."""

from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Query
from psycopg import Connection
from pydantic import AwareDatetime, Field, StringConstraints

from ..pii_types import PiiType
from ..schemas import Body, ModelName
from ..session import AnyUser, Pool, User
from .teams import find_team

router = APIRouter(prefix="/api/logs")

OUTCOMES = {
    "ok": "l.status < 400",
    "blocked": "l.blocked_reason IS NOT NULL",
    "error": "l.status >= 400 AND l.blocked_reason IS NULL",
}


class Page(Body):
    """모르는 조건은 거부한다. 오타 난 조건이 무시되면 걸러지지 않은 결과를 걸러진 것으로 믿게 된다."""
    team_id: UUID | None = None
    since: AwareDatetime | None = None
    until: AwareDatetime | None = None
    before: Annotated[int, Field(ge=1, lt=2**63)] | None = None  # 앞 페이지의 next
    limit: Annotated[int, Field(ge=1, le=200)] = 50


class RequestFilter(Page):
    key_id: Annotated[str, StringConstraints(pattern=r"^vk_[0-9a-f]{32}$")] | None = None
    model: ModelName | None = None
    pii_type: PiiType | None = None
    outcome: Literal["ok", "blocked", "error"] | None = None


class ChangeFilter(Page):
    user_id: UUID | None = None
    action: Annotated[str, StringConstraints(pattern=r"^[a-z][a-z_.]{0,59}$")] | None = None


def fetch(conn: Connection, user: User, page: Page, query: str, time_column: str, filters: list[tuple[str, object]]) -> dict:
    """filters의 조건문은 이 파일에 적힌 것뿐이다. 입력값은 매개변수로만 넘긴다."""
    if page.team_id:
        find_team(conn, user, page.team_id)  # 남의 팀이면 404
    conditions = [
        ("l.team_id = %s", user.scope or page.team_id), (f"{time_column} >= %s", page.since), (f"{time_column} < %s", page.until),
        ("l.id < %s", page.before), *filters]
    used = [(c, v) for c, v in conditions if v is not None]
    where = " AND ".join(c for c, _ in used) or "true"
    rows = conn.execute(f"{query} WHERE {where} ORDER BY l.id DESC LIMIT %s", [v for _, v in used] + [page.limit + 1]).fetchall()
    more = len(rows) > page.limit
    rows = rows[:page.limit]
    return {"items": rows, "next": rows[-1]["id"] if more else None}


@router.get("/requests")
def request_logs(page: Annotated[RequestFilter, Query()], user: AnyUser, pool: Pool) -> dict:
    with pool.connection() as conn:
        return fetch(
            conn, user, page,
            "SELECT l.id, l.request_id, l.occurred_at, l.team_id, t.name AS team_name, l.virtual_key_id, k.name AS key_name, "
            "l.upstream, l.model, l.pii_counts, l.status, l.blocked_reason, l.latency_ms, l.tokens_in, l.tokens_out "
            "FROM request_logs l JOIN teams t ON t.id = l.team_id JOIN virtual_keys k ON k.id = l.virtual_key_id",
            "l.occurred_at",
            [("l.virtual_key_id = %s", page.key_id), ("strpos(l.model, %s) > 0", page.model), ("l.pii_counts ? %s", page.pii_type),
             (f"({OUTCOMES.get(page.outcome)}) = %s", True if page.outcome else None)])


@router.get("/changes")
def change_logs(page: Annotated[ChangeFilter, Query()], user: AnyUser, pool: Pool) -> dict:
    with pool.connection() as conn:
        result = fetch(
            conn, user, page,
            "SELECT l.id, l.recorded_at, l.user_id, u.email AS user_email, l.team_id, l.action, l.target_type, l.target_id, "
            "l.before, l.after FROM admin_logs l LEFT JOIN users u ON u.id = l.user_id",
            "l.recorded_at",
            [("l.user_id = %s", page.user_id), ("l.action = %s", page.action)])
    if user.scope:
        # 사용자가 팀을 옮긴 기록은 양쪽 팀에 남는다. 상대 팀이 어디인지는 보여주지 않는다
        for row in result["items"]:
            for side in (row["before"], row["after"]):
                if side and side.get("team_id") not in (None, str(user.scope)):
                    side["team_id"] = "other"
    return result
