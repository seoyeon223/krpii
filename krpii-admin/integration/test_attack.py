"""계획서의 "직접 공격해볼 것". 실제로 뜬 서버에 HTTP와 브라우저로만 시도한다. 결과는 SECURITY.md 점검 9.

  KRPII_TEST_DATABASE_URL=... uv run pytest integration/test_attack.py
"""

import json
import uuid
from types import SimpleNamespace
from urllib.parse import quote, urlencode

import psycopg
import pytest

from integration.test_browser import login, page  # noqa: F401
from integration.test_gateway import EMAIL, PASSWORD, RRN, call, wait

XSS = ["<script>alert(1)</script>", "<img src=x onerror=alert(1)>", '"><svg onload=alert(1)>', "'-alert(1)-'", "{{7*7}}${7*7}",
       '<div hx-get="/users" hx-trigger="load">', "javascript:alert(1)", "</title><script>alert(1)</script>"]
SQLI = ["' OR '1'='1", "'; DROP TABLE request_logs; --", "\" OR 1=1 --", "1) OR (1=1", "%' OR pg_sleep(5)::text='", "\\'; SELECT 1; --", "%s %(x)s"]


@pytest.fixture(scope="module")
def two_teams(stack):
    """공격자는 A팀 관리자. B팀의 자료를 노린다."""
    s = SimpleNamespace(stack=stack)
    s.a, s.b = (stack.api("POST", "/api/teams", {"name": n})[1]["id"] for n in ("공격 A", "비밀 B"))
    s.keys = {t: stack.api("POST", f"/api/teams/{t}/keys", {"name": f"키 {n}", "upstream": "openai"})[1] for t, n in ((s.a, "A"), (s.b, "B"))}
    wait(lambda: stack.ask(s.keys[s.b]["key"], EMAIL)[0] == 200 and stack.ask(s.keys[s.a]["key"], "hi")[0] == 200, 30)
    wait(lambda: stack.logs(team_id=s.b) and stack.logs(team_id=s.a), 10)
    s.email = f"{uuid.uuid4().hex[:8]}@example.com"
    status, s.user, _ = stack.api("POST", "/api/users", {"email": s.email, "password": PASSWORD, "role": "team_manager", "team_id": s.a})
    assert status == 201
    s.cookie, s.csrf = session(stack, s.email)
    s.call = lambda method, path, body=None, **h: call(f"{stack.admin}{path}", body, method, **{"Cookie": s.cookie, "X-CSRF-Token": s.csrf, **h})
    return s


def session(stack, email):
    status, me, headers = call(f"{stack.admin}/api/auth/login", {"email": email, "password": PASSWORD})
    assert status == 200
    return headers["set-cookie"].split(";")[0], me["csrf_token"]


def test_other_team_stays_out_of_reach(two_teams):
    s, b, bkey = two_teams, two_teams.b, two_teams.keys[two_teams.b]["id"]
    before = s.stack.api("GET", f"/api/teams/{b}/policies")[1], s.stack.api("GET", f"/api/teams/{b}/keys")[1]
    tries = [
        ("GET", f"/api/teams/{b}", None), ("GET", f"/api/teams/{b}/policies", None), ("GET", f"/api/teams/{b}/keys", None),
        ("GET", f"/api/teams/{b.upper()}", None), ("GET", f"/api/teams/{{{b}}}", None), ("GET", f"/api/teams/{b.replace('-', '')}/keys", None),
        ("GET", f"/api/teams/{s.a}/../{b}/keys", None), ("GET", f"/api/teams/{s.a}%2f..%2f{b}/keys", None),
        ("PUT", f"/api/teams/{b}/policies/RRN", {"action": "allow"}), ("PUT", f"/api/teams/{s.a}/policies/RRN", {"action": "allow", "team_id": b}),
        ("POST", f"/api/teams/{b}/keys", {"name": "x", "upstream": "openai"}), ("POST", f"/api/teams/{s.a}/keys", {"name": "x", "upstream": "openai", "team_id": b}),
        ("POST", f"/api/teams/{b}/keys/{bkey}/revoke", None), ("POST", f"/api/teams/{s.a}/keys/{bkey}/revoke", None),
        ("GET", f"/api/logs/requests?team_id={b}", None), ("GET", f"/api/logs/changes?team_id={b}", None),
        ("GET", f"/api/logs/requests?team_id={s.a}&team_id={b}", None),
        # 자기 권한을 올린다
        ("PATCH", f"/api/users/{s.user['id']}", {"team_id": b}), ("PATCH", f"/api/users/{s.user['id']}", {"role": "admin"}),
        ("POST", "/api/users", {"email": "evil@example.com", "password": PASSWORD, "role": "admin"}),
        ("PATCH", f"/api/teams/{s.a}", {"status": "archived"}), ("PATCH", "/api/settings", {"retention_days": 30}),
    ]
    for method, path, body in tries:
        for extra in ({}, {"X-HTTP-Method-Override": "GET", "X-Original-URL": "/api/users", "X-Forwarded-For": "127.0.0.1"}):
            status, out, _ = s.call(method, path, body, **extra)
            assert status in (403, 404, 405, 422), (method, path, status)
            assert "비밀 B" not in json.dumps(out, ensure_ascii=False) and bkey not in json.dumps(out)
    # 막히지 않고 빈 결과가 나와야 하는 것: 남의 키 ID로 거르기, 남의 기록 번호로 넘기기
    theirs = s.stack.logs(team_id=b)
    for query in ({"key_id": bkey}, {"before": theirs[0]["id"] + 1, "limit": 200}, {"limit": 200}):
        status, out, _ = s.call("GET", f"/api/logs/requests?{urlencode(query)}")
        assert status == 200 and {r["team_id"] for r in out["items"]} <= {s.a}
    for path in ("/api/summary", "/api/users", "/api/teams", "/api/logs/changes"):
        status, out, _ = s.call("GET", path)
        text = json.dumps(out, ensure_ascii=False)
        assert status == 200 and "비밀 B" not in text and b not in text and bkey not in text, path
    assert before == (s.stack.api("GET", f"/api/teams/{b}/policies")[1], s.stack.api("GET", f"/api/teams/{b}/keys")[1])
    print(f"\n다른 팀 접근 시도 {len(tries) * 2}건 모두 거부")


def test_dead_credentials(two_teams, db):
    s = two_teams
    me = lambda cookie: call(f"{s.stack.admin}/api/auth/me", Cookie=cookie)[0]  # noqa: E731
    cookie, csrf = session(s.stack, s.email)
    assert me(cookie) == 200
    name, token = cookie.split("=", 1)
    for bad in (f"{name}=", f"{name}={token[:-1]}", f"{name}={token}x", f"{name}={'0' * len(token)}", f"{name}=' OR '1'='1", f"{name}={uuid.uuid4()}"):
        assert me(bad) == 401, bad
    assert call(f"{s.stack.admin}/api/auth/logout", {}, "POST", Cookie=cookie, **{"X-CSRF-Token": csrf})[0] == 204
    assert me(cookie) == 401
    cookie, _ = session(s.stack, s.email)
    with psycopg.connect(db.conninfo("owner")) as conn:
        # DB를 훔쳐 봐도 쿠키로 쓸 값은 없다
        stored = [str(r[0]) for r in conn.execute("SELECT x::text FROM sessions x")]
        assert cookie.split("=", 1)[1] not in "".join(stored)
        conn.execute("UPDATE sessions SET created_at = now() - interval '2 days', expires_at = now() - interval '1 second' WHERE user_id = %s", (s.user["id"],))
    assert me(cookie) == 401
    s.cookie, s.csrf = session(s.stack, s.email)

    _, key, _ = s.stack.api("POST", f"/api/teams/{s.a}/keys", {"name": "폐기", "upstream": "openai"})
    wait(lambda: s.stack.ask(key["key"], "hi")[0] == 200, 30)
    s.stack.api("POST", f"/api/teams/{s.a}/keys/{key['id']}/revoke")
    wait(lambda: s.stack.ask(key["key"], "hi")[0] == 401, 30)
    s.stack.stop("gateway")
    s.stack.start_gateway()
    for variant in (key["key"], f" {key['key']} ", key["key"].upper(), key["id"]):
        assert s.stack.ask(variant, "hi")[0] == 401 and s.stack.sent == []


def test_injection(two_teams, db, page):  # noqa: F811
    s = two_teams
    def counts():
        with psycopg.connect(db.conninfo("owner")) as conn:
            return conn.execute("SELECT (SELECT count(*) FROM request_logs), (SELECT count(*) FROM users)").fetchone()
    before = counts()
    for text in SQLI + XSS:
        for field in ("model", "key_id", "team_id", "before", "since", "outcome", "pii_type", "limit"):
            for path in ("/api/logs/requests", "/logs"):
                status = raw(s, f"{path}?{urlencode({field: text})}")
                # 화면의 모르는 검색어는 오류 안내와 함께 200일 수 있다. 서버 오류와 남의 기록만 없으면 된다
                assert status[0] in (200, 422) and "비밀 B" not in status[1], (path, field, text, status[0])
        status, team, _ = s.stack.api("POST", "/api/teams", {"name": text})
        assert status == 201 and team["name"] == text  # 바꾸지 않고 글자 그대로 저장한다
        assert s.stack.api("POST", f"/api/teams/{team['id']}/keys", {"name": text, "upstream": "openai"})[0] == 201
    assert counts() == before

    # 브라우저로 모든 화면을 연다. 하나라도 실행되면 대화상자가 뜨거나 CSP 위반이 콘솔에 남는다
    dialogs = []
    page.on("dialog", lambda d: dialogs.append(d.message))
    login(page, s.stack.admin, "root@example.com", PASSWORD)
    requests = []
    page.on("request", lambda r: requests.append(r.url))
    teams = [t for t in s.stack.api("GET", "/api/teams")[1] if t["name"] in SQLI + XSS]
    assert len(teams) == len(SQLI + XSS)
    for path in ["/", "/teams", "/logs", "/changes", "/users", "/settings"] + [f"/teams/{t['id']}" for t in teams] + [f"/logs?model={quote(x)}" for x in XSS]:
        page.goto(s.stack.admin + path)
        page.wait_for_load_state("networkidle")
        if path == "/teams":
            assert XSS[0] in page.locator("body").inner_text()
        assert page.locator("main script, main svg[onload], main img[onerror], main [hx-trigger=load]").count() == 0, path
    assert dialogs == [] and page.problems == []
    assert not [u for u in requests if u.endswith("/x")]


def raw(s, path):
    """화면은 HTML로 답하므로 JSON으로 읽지 않는다."""
    from urllib.error import HTTPError
    from urllib.request import Request, urlopen
    try:
        with urlopen(Request(s.stack.admin + path, headers={"Cookie": s.cookie}), timeout=10) as r:
            return r.status, r.read().decode()
    except HTTPError as e:
        return e.code, e.read().decode()


def test_personal_data_in_odd_places(two_teams):
    """본문이 아닌 자리에 개인정보를 넣는다. 응답, 로그 파일, LLM 어디에도 나오면 안 된다."""
    s, g = two_teams, two_teams.stack.gateway
    k = s.keys[s.a]["key"]
    _, anthropic, _ = s.stack.api("POST", f"/api/teams/{s.a}/keys", {"name": "anthropic", "upstream": "anthropic"})
    (s.stack.tmp / "anthropic_api_key").write_text("sk-real-a")
    s.stack.stop("gateway")
    s.stack.start_gateway()
    found = []
    def check(where, text):
        found.extend(f"{where}: {v}" for v in (RRN, EMAIL) if v in text)
    hi = {"model": "m", "max_tokens": 5, "messages": [{"role": "user", "content": "hi"}]}
    for v in (RRN, EMAIL):
        s.stack.sent.clear()
        for path in (f"/v1/{v}", f"/v1/models/{v}", f"/v1/chat/completions/{v}", f"/{v}?q={v}"):
            check("게이트웨이 응답", json.dumps(call(g + path, Authorization=f"Bearer {k}")[1]))
        for headers in ({"anthropic-beta": v}, {"anthropic-version": v}):
            check("게이트웨이 응답", json.dumps(call(f"{g}/v1/messages", hi, **{"x-api-key": anthropic["key"]}, **headers)[1]))
        for headers in ({"openai-organization": v}, {"openai-project": v}):
            check("게이트웨이 응답", json.dumps(call(f"{g}/v1/chat/completions", hi, Authorization=f"Bearer {k}", **headers)[1]))
        check("게이트웨이 응답", json.dumps(call(f"{g}/v1/chat/completions", hi, Authorization=f"Bearer {v}")[1]))
        check("LLM이 받은 헤더", "\n".join(s.stack.sent_headers))
        for path in (f"/teams/{v}", f"/api/teams/{v}", f"/{v}", f"/api/{v}"):
            check("관리자 응답", raw(s, path)[1])
    for name in ("gateway", "admin", "internal"):
        check(f"{name} 로그", (s.stack.tmp / f"{name}.log").read_text())
    assert not found, sorted(set(found))
