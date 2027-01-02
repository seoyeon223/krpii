"""관리 화면. 역할별 접근은 test_api.py의 표가 확인한다. 실제 브라우저로 하는 작업은 integration/test_browser.py."""

import re
import uuid
from pathlib import Path

import pytest

from app import labels
from app.pii_types import ALL_TYPES
from tests.test_api import COOKIE, PAGES, PASSWORD, add_user, api, client, new_team, reset_attempts, world  # noqa: F401
from tests.test_logs import entry, post
from tests.test_policies_keys import internal  # noqa: F401

XSS = '"><img src=x onerror=alert(1)><script>alert(1)</script>{{7*7}}\''
HX = {"HX-Request": "true"}


def test_login_and_logout_in_browser_form(api, app):
    c = client(api)
    email = add_user(app, "auditor")
    r = c.get("/", follow_redirects=False)
    assert (r.status_code, r.headers["location"]) == (303, "/login")
    bad = c.post("/login", data={"email": email, "password": "my-wrong-pw"})
    assert bad.status_code == 401 and "맞지 않습니다" in bad.text and "my-wrong-pw" not in bad.text
    assert c.post("/login", data={"email": "no-at-sign", "password": "x"}).status_code == 401
    assert c.post("/login", data={"email": email, "password": PASSWORD}, headers={"Sec-Fetch-Site": "cross-site"}).status_code == 403
    r = c.post("/login", data={"email": email, "password": PASSWORD}, follow_redirects=False)
    assert r.status_code == 303 and all(a in r.headers["set-cookie"] for a in ("HttpOnly", "Secure", "SameSite=strict"))
    home = c.get("/")
    assert email in home.text and c.get("/login", follow_redirects=False).headers["location"] == "/"
    token = re.search(r'"X-CSRF-Token": "(\w+)"', home.text)[1]
    assert c.post("/logout", headers=HX).status_code == 403  # CSRF 토큰 없이
    saved = c.cookies[COOKIE]
    assert c.post("/logout", headers={**HX, "X-CSRF-Token": token}).headers["hx-redirect"] == "/login"
    replay = client(api)
    replay.cookies.set(COOKIE, saved)
    assert replay.get("/logs", headers=HX).headers["hx-redirect"] == "/login"


def test_login_page_is_throttled(api, app):
    email = add_user(app, "admin")
    codes = [client(api).post("/login", data={"email": email, "password": "x"}).status_code for _ in range(6)]
    assert codes == [401] * 5 + [429]


@pytest.mark.parametrize("call", [p for p in PAGES if p[0] != "GET"], ids=lambda c: f"{c[0]} {c[1]}")
def test_every_page_change_needs_csrf_token(world, call):
    path = call[1].format(mine=world["mine"], other=world["other"], victim=world["victim"].me["id"], my_key=world["my_key"], other_key=world["other_key"])
    assert world["admin"].request(call[0], path, data=call[2], headers={**HX, "X-CSRF-Token": ""}).status_code == 403


def test_stored_text_is_escaped(world, app):
    a = world["admin"]
    team = a.post("/api/teams", json={"name": XSS[:60] + uuid.uuid4().hex[:8]}).json()["id"]
    a.post(f"/api/teams/{team}/keys", json={"name": XSS, "upstream": "openai"})
    created = a.post(f"/teams/{team}/keys", data={"name": XSS, "upstream": "openai"}, headers=HX)
    texts = [a.get(p).text for p in ("/", "/teams", f"/teams/{team}", "/logs", "/changes", "/users")] + [created.text]
    texts += [a.get("/logs", params={"model": XSS, "since": XSS, "team_id": XSS}).text, a.get("/changes", params={"action": XSS}).text]
    for text in texts:
        assert "<img" not in text and "<script>alert" not in text and "onerror=alert(1)>" not in text.replace("&gt;", "")
    assert sum("&lt;img" in t for t in texts) >= 5  # 실제로 그 값이 들어간 화면을 봤는지


def test_security_headers(world, api):
    for c, path in ((client(api), "/login"), (world["admin"], "/"), (world["admin"], "/nope"), (world["admin"], "/static/app.js")):
        r = c.get(path)
        csp = r.headers["content-security-policy"]
        assert "default-src 'none'" in csp and "script-src 'self';" in csp and "frame-ancestors 'none'" in csp and "unsafe" not in csp
    # 이 CSP로는 인라인 스크립트와 스타일이 동작하지 않는다
    for f in (Path(__file__).parent.parent / "app/templates").iterdir():
        text = f.read_text()
        assert not re.search(r"<script(?![^>]*src=)|\son\w+=|hx-on|style=|https?://|\|\s*safe", text), f.name


def test_raw_key_is_shown_only_once(world):
    m, url = world["team_manager"], f"/teams/{world['mine']}"
    raw = re.search(r"kp_[0-9a-f]{32}", m.post(f"{url}/keys", data={"name": "화면 키", "upstream": "openai"}, headers=HX).text)[0]
    for path in (url, "/", "/changes", "/logs"):
        assert raw not in m.get(path).text
    assert "화면 키" in m.get(url).text


def test_auditor_sees_no_controls(world):
    for path in ("/", "/teams", f"/teams/{world['mine']}", "/users", "/logs", "/changes"):
        assert not re.search(r"hx-(put|patch|delete)|hx-post=\"(?!/logout)", world["auditor"].get(path).text), path
    assert "hx-patch" not in world["auditor"].get("/settings").text


def test_policy_row_and_conflict(world):
    m, url = world["team_manager"], f"/teams/{world['mine']}/policies/EMAIL"
    r = m.put(url, data={"action": "allow", "version": "0"}, headers=HX)
    assert '"version": 1' in r.text and re.search(r'class="allow" aria-pressed="true"', r.text)
    conflict = m.put(url, data={"action": "block", "version": "0"}, headers=HX)
    assert conflict.status_code == 409 and "먼저 바꿨습니다" in conflict.text


def test_errors_do_not_echo_input(world):
    r = world["admin"].post("/users", data={"email": "bad", "password": "short-pw", "role": "admin", "extra": "zzz"}, headers=HX)
    assert r.status_code == 422 and "이메일" in r.text and "비밀번호" in r.text
    assert not any(s in r.text for s in ("short-pw", "zzz"))
    assert world["admin"].get("/api/nope").json() == {"detail": "Not Found"} and "페이지가 없습니다" in world["admin"].get("/nope").text


def test_user_edit(world, app):
    a, user = world["admin"], world["victim"].me["id"]
    def row():
        return app.execute("SELECT role, team_id::text, disabled_at IS NOT NULL FROM users WHERE id = %s", (user,)).fetchone()
    assert a.patch(f"/users/{user}", data={"role": "team_manager", "team_id": world["mine"]}, headers=HX).status_code == 200
    assert row() == ("team_manager", world["mine"], False)
    assert a.patch(f"/users/{user}", data={"role": "auditor", "team_id": ""}, headers=HX).status_code == 200
    assert row() == ("auditor", None, False)
    assert a.patch(f"/users/{user}", data={"role": "team_manager", "team_id": ""}, headers=HX).status_code == 422
    for disabled in (True, False):
        a.patch(f"/users/{user}", data={"disabled": str(disabled).lower()}, headers=HX)
        assert row()[2] is disabled


def test_log_search_and_more(world, internal):
    # 2026-09-21 23:59:59 KST 와 2026-09-22 00:00:01 KST
    rows = [entry(world["my_key"], occurred_at_ms=ms, model=m, pii_counts={"PASSPORT": 7}) for ms, m in ((1_790_002_799_000, "day-one"), (1_790_002_801_000, "day-two"))]
    post(internal, *rows)
    m = world["team_manager"]
    one = m.get("/logs", params={"since": "2026-09-21", "until": "2026-09-21", "team_id": "", "model": ""}).text
    assert "day-one" in one and "day-two" not in one and "2026-09-21 23:59:59" in one and "여권번호 7" in one
    assert "day-one" not in m.get("/logs", params={"since": "2026-09-22"}).text
    bad = m.get("/logs", params={"since": "9999-99-99"})
    assert bad.status_code == 422 and "날짜" in bad.text and "day-one" not in bad.text
    assert m.get("/logs", params={"until": "9999-12-31"}).status_code == 422
    assert "모델" in m.get("/logs", params={"model": "김 민수"}).text
    post(internal, *[entry(world["my_key"], model=f"many-{i:03}") for i in range(60)])
    first = m.get("/logs", params={"model": "many"}).text
    more = re.search(r'hx-get="([^"]+)"', first)[1].replace("&amp;", "&")
    second = m.get(more, headers=HX).text
    seen = re.findall(r"many-\d+", first) + re.findall(r"many-\d+", second)
    assert len(seen) == len(set(seen)) == 60 and "<html" not in second and "hx-get" not in second


def test_summary_counts(world, internal):
    post(internal, entry(world["my_key"]), entry(world["my_key"], status=403, blocked_reason="policy_block"),
         entry(world["my_key"], status=500, pii_counts={}), entry(world["other_key"]))
    (row,) = world["team_manager"].get("/api/summary").json()
    assert {k: row[k] for k in ("id", "requests", "blocked", "errors", "with_pii", "pii_counts", "active_keys")} == {
        "id": world["mine"], "requests": 3, "blocked": 1, "errors": 1, "with_pii": 2, "pii_counts": {"RRN": 4}, "active_keys": 1}
    assert {world["mine"], world["other"]} <= {r["id"] for r in world["auditor"].get("/api/summary").json()}


def test_labels_cover_everything(app):
    assert set(labels.PII) == set(ALL_TYPES)
    actions = {r[0] for r in app.execute("SELECT DISTINCT action FROM admin_logs WHERE action <> 'x'")}
    assert actions <= set(labels.ACTION)
