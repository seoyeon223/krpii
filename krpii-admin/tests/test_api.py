"""로그인, 역할, 팀 범위. 실제 PostgreSQL에 krpii_app 계정으로 접속한다."""

import json
import random
import re
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from argon2 import PasswordHasher
from fastapi.routing import iter_route_contexts
from fastapi.testclient import TestClient

from app import throttle
from app.config import Settings
from app.main import create_app
from app.security import hash_password

PASSWORD = "correct horse battery"
# 테스트 계정만 가벼운 Argon2id를 쓴다 (검증은 해시에 적힌 설정을 따른다)
HASH = PasswordHasher(time_cost=1, memory_cost=8, parallelism=1).hash(PASSWORD)
COOKIE = "__Host-krpii_session"


@pytest.fixture(scope="module")
def api(db):
    app = create_app(Settings(db.url("app")))
    with TestClient(app, base_url="https://testserver"):  # DB 풀을 열어 둔다
        yield app


@pytest.fixture(autouse=True)
def reset_attempts(app):
    app.execute("DELETE FROM login_attempts")


def client(api, ip="10.0.0.1") -> TestClient:
    return TestClient(api, base_url="https://testserver", client=(ip, 1234))


def add_user(app, role, team_id=None):
    email = f"{uuid.uuid4().hex}@example.com"
    app.execute("INSERT INTO users (email, password_hash, role, team_id) VALUES (%s, %s, %s, %s)", (email, HASH, role, team_id))
    return email


def login(api, email, password=PASSWORD, ip="10.0.0.1") -> TestClient:
    c = client(api, ip)
    r = c.post("/api/auth/login", json={"email": email, "password": password})
    assert r.status_code == 200, r.text
    c.headers["X-CSRF-Token"] = r.json()["csrf_token"]
    c.me = r.json()
    return c


def new_team(app):
    return str(app.execute("INSERT INTO teams (name) VALUES (%s) RETURNING id", (uuid.uuid4().hex,)).fetchone()[0])


def new_key(app, team):
    return app.execute(
        "INSERT INTO virtual_keys (id, key_hash, team_id, name, upstream) VALUES (%s, %s, %s, 'k', 'openai') RETURNING id",
        (f"vk_{uuid.uuid4().hex}", uuid.uuid4().hex * 2, team)).fetchone()[0]


@pytest.fixture
def world(api, app):
    """두 팀과 역할별 로그인. 팀 관리자는 mine 소속이다."""
    mine, other = new_team(app), new_team(app)
    w = {"mine": mine, "other": other}
    for role in ("admin", "team_manager", "auditor"):
        w[role] = login(api, add_user(app, role, mine if role == "team_manager" else None))
    w["my_key"], w["other_key"] = new_key(app, mine), new_key(app, other)
    w["anonymous"] = client(api)
    w["victim"] = login(api, add_user(app, "team_manager", other))
    return w


# ─── 역할 × API 모든 조합 ───
# (메서드, 경로, 본문, (관리자, 팀 관리자, 감사자)). 로그인하지 않으면 모두 401

MATRIX = [
    ("GET", "/api/auth/me", None, (200, 200, 200)),
    ("POST", "/api/auth/password", {"current_password": PASSWORD, "new_password": "another long password"}, (204, 204, 204)),
    ("GET", "/api/teams", None, (200, 200, 200)),
    ("POST", "/api/teams", {"name": "$random"}, (201, 403, 403)),
    ("GET", "/api/teams/{mine}", None, (200, 200, 200)),
    ("GET", "/api/teams/{other}", None, (200, 404, 200)),
    ("PATCH", "/api/teams/{mine}", {"name": "$random"}, (200, 403, 403)),
    ("PATCH", "/api/teams/{other}", {"name": "$random"}, (200, 403, 403)),
    ("GET", "/api/teams/{mine}/policies", None, (200, 200, 200)),
    ("GET", "/api/teams/{other}/policies", None, (200, 404, 200)),
    ("PUT", "/api/teams/{mine}/policies/EMAIL", {"action": "allow"}, (200, 200, 403)),
    ("PUT", "/api/teams/{other}/policies/EMAIL", {"action": "allow"}, (200, 404, 403)),
    ("GET", "/api/teams/{mine}/keys", None, (200, 200, 200)),
    ("GET", "/api/teams/{other}/keys", None, (200, 404, 200)),
    ("POST", "/api/teams/{mine}/keys", {"name": "k", "upstream": "gemini"}, (201, 201, 403)),
    ("POST", "/api/teams/{other}/keys", {"name": "k", "upstream": "gemini"}, (201, 404, 403)),
    ("POST", "/api/teams/{mine}/keys/{my_key}/revoke", None, (200, 200, 403)),
    ("POST", "/api/teams/{other}/keys/{other_key}/revoke", None, (200, 404, 403)),
    ("POST", "/api/teams/{mine}/keys/{other_key}/revoke", None, (404, 404, 403)),
    ("GET", "/api/users", None, (200, 200, 200)),
    ("POST", "/api/users", {"email": "$random@example.com", "password": PASSWORD, "role": "admin"}, (201, 403, 403)),
    ("PATCH", "/api/users/{victim}", {"disabled": True}, (200, 403, 403)),
    ("GET", "/api/logs/requests", None, (200, 200, 200)),
    ("GET", "/api/logs/requests?team_id={mine}", None, (200, 200, 200)),
    ("GET", "/api/logs/requests?team_id={other}", None, (200, 404, 200)),
    ("GET", "/api/logs/changes", None, (200, 200, 200)),
    ("GET", "/api/logs/changes?team_id={mine}", None, (200, 200, 200)),
    ("GET", "/api/logs/changes?team_id={other}", None, (200, 404, 200)),
    ("GET", "/api/summary", None, (200, 200, 200)),
    ("GET", "/api/settings", None, (200, 200, 200)),
    ("PATCH", "/api/settings", {"retention_days": "$days"}, (200, 403, 403)),
    ("POST", "/api/auth/logout", None, (204, 204, 204)),
]
# 화면. 본문은 폼으로 보낸다
PAGES = [
    ("GET", "/", None, (200, 200, 200)),
    ("GET", "/teams", None, (200, 200, 200)),
    ("POST", "/teams", {"name": "$random"}, (200, 403, 403)),
    ("GET", "/teams/{mine}", None, (200, 200, 200)),
    ("GET", "/teams/{other}", None, (200, 404, 200)),
    ("PATCH", "/teams/{mine}", {"name": "$random"}, (200, 403, 403)),
    ("PATCH", "/teams/{other}", {"name": "$random"}, (200, 403, 403)),
    ("PUT", "/teams/{mine}/policies/EMAIL", {"action": "allow"}, (200, 200, 403)),
    ("PUT", "/teams/{other}/policies/EMAIL", {"action": "allow"}, (200, 404, 403)),
    ("POST", "/teams/{mine}/keys", {"name": "k", "upstream": "gemini"}, (200, 200, 403)),
    ("POST", "/teams/{other}/keys", {"name": "k", "upstream": "gemini"}, (200, 404, 403)),
    ("POST", "/teams/{mine}/keys/{my_key}/revoke", None, (200, 200, 403)),
    ("POST", "/teams/{other}/keys/{other_key}/revoke", None, (200, 404, 403)),
    ("GET", "/logs", None, (200, 200, 200)),
    ("GET", "/logs?team_id={other}", None, (200, 404, 200)),
    ("GET", "/changes", None, (200, 200, 200)),
    ("GET", "/changes?team_id={other}", None, (200, 404, 200)),
    ("GET", "/users", None, (200, 200, 200)),
    ("POST", "/users", {"email": "$random@example.com", "password": PASSWORD, "role": "admin", "team_id": ""}, (200, 403, 403)),
    ("PATCH", "/users/{victim}", {"disabled": "true"}, (200, 403, 403)),
    ("GET", "/settings", None, (200, 200, 200)),
    ("PATCH", "/settings", {"retention_days": "90"}, (200, 403, 403)),
    ("POST", "/password", {"current_password": PASSWORD, "new_password": "another long password"}, (200, 200, 200)),
    ("POST", "/logout", None, (200, 200, 200)),
]
PUBLIC = {("POST", "/api/auth/login"), ("GET", "/health"), ("GET", "/login"), ("POST", "/login")}


def send(c, w, method, path, body):
    page = not path.startswith("/api/")
    path = path.format(mine=w["mine"], other=w["other"], victim=w["victim"].me["id"], my_key=w["my_key"], other_key=w["other_key"])
    body = json.loads(json.dumps(body).replace("$random", uuid.uuid4().hex).replace('"$days"', str(random.randint(90, 3650)))) if body else None
    return c.request(method, path, data=body, headers={"HX-Request": "true"}) if page else c.request(method, path, json=body)


@pytest.mark.parametrize("call", MATRIX + PAGES, ids=lambda c: f"{c[0]} {c[1]}")
@pytest.mark.parametrize("role", ["admin", "team_manager", "auditor", "anonymous"])
def test_role_matrix(world, role, call):
    expected = 401 if role == "anonymous" else call[3][("admin", "team_manager", "auditor").index(role)]
    r = send(world[role], world, *call[:3])
    assert r.status_code == expected, r.text


def test_every_route_is_in_the_matrix(api):
    """API를 추가하고 표에 넣지 않으면 실패한다."""
    routes = {(m, r.path) for r in iter_route_contexts(api.routes) if r.path != "/static" for m in r.methods}

    def shape(path):
        return re.sub(r"{\w+}", "{}", path.split("?")[0]).replace("/EMAIL", "/{}")

    covered = {(m, shape(p)) for m, p, *_ in MATRIX + PAGES} | PUBLIC
    assert {(m, shape(p)) for m, p in routes} == covered


def test_team_manager_sees_only_own_team(world):
    m, admin = world["team_manager"], world["admin"]
    assert [t["id"] for t in m.get("/api/teams").json()] == [world["mine"]]
    assert {u["team_id"] for u in m.get("/api/users").json()} == {world["mine"]}
    for path in ("/api/teams", "/api/users", f"/api/teams/{world['other']}"):
        text = m.get(path).text
        assert world["other"] not in text.replace(path, "") and world["victim"].me["email"] not in text
    assert {world["mine"], world["other"]} <= {t["id"] for t in admin.get("/api/teams").json()}
    # 없는 팀과 남의 팀을 구분할 수 없다
    assert m.get(f"/api/teams/{world['other']}").json() == m.get(f"/api/teams/{uuid.uuid4()}").json()


# ─── 세션 ───

def test_session_cookie_and_storage(api, app):
    email = add_user(app, "admin")
    r = client(api).post("/api/auth/login", json={"email": email.upper(), "password": PASSWORD})
    cookie = r.headers["set-cookie"]
    for attr in ("HttpOnly", "Secure", "SameSite=strict", "Path=/"):
        assert attr in cookie
    token = r.cookies[COOKIE]
    dump = str(app.execute("SELECT * FROM sessions").fetchall())
    assert token not in dump and token not in r.text and r.json()["csrf_token"] not in dump
    assert r.headers["cache-control"] == "no-store"


def test_logged_out_session_is_rejected(api, app):
    c = login(api, add_user(app, "admin"))
    token = c.cookies[COOKIE]
    assert c.post("/api/auth/logout").status_code == 204
    replay = client(api)
    replay.cookies.set(COOKIE, token)
    assert replay.get("/api/auth/me").status_code == 401


def test_expired_session_is_rejected(api, app, owner):
    c = login(api, add_user(app, "admin"))
    assert c.get("/api/auth/me").status_code == 200
    owner.execute("UPDATE sessions SET created_at = now() - interval '2 h', expires_at = now() - interval '1 s' WHERE user_id = %s", (c.me["id"],))
    assert c.get("/api/auth/me").status_code == 401


@pytest.mark.parametrize("change", [{"disabled": True}, {"password": "a brand new password"}])
def test_disabling_or_resetting_ends_sessions(world, change):
    assert world["victim"].get("/api/auth/me").status_code == 200
    assert world["admin"].patch(f"/api/users/{world['victim'].me['id']}", json=change).status_code == 200
    assert world["victim"].get("/api/auth/me").status_code == 401


def test_role_change_applies_to_open_session(world):
    v = world["victim"]
    assert world["admin"].patch(f"/api/users/{v.me['id']}", json={"role": "auditor"}).json()["team_id"] is None
    assert v.get("/api/auth/me").json()["role"] == "auditor"
    assert len(v.get("/api/teams").json()) >= 2


def test_password_change_keeps_only_this_session(api, app):
    email = add_user(app, "admin")
    a, b = login(api, email), login(api, email)
    new = "another long password"
    assert a.post("/api/auth/password", json={"current_password": "wrong", "new_password": new}).status_code == 400
    assert a.post("/api/auth/password", json={"current_password": PASSWORD, "new_password": "short"}).status_code == 422
    assert a.post("/api/auth/password", json={"current_password": PASSWORD, "new_password": new}).status_code == 204
    assert a.get("/api/auth/me").status_code == 200
    assert b.get("/api/auth/me").status_code == 401
    assert client(api).post("/api/auth/login", json={"email": email, "password": PASSWORD}).status_code == 401
    login(api, email, new)


# ─── CSRF ───

@pytest.mark.parametrize("headers", [{"X-CSRF-Token": ""}, {"X-CSRF-Token": "0" * 64}, {"X-CSRF-Token": "é".encode()}, {"Sec-Fetch-Site": "cross-site"}, {"Sec-Fetch-Site": "same-site"}])
def test_csrf(world, headers):
    a = world["admin"]
    assert a.post("/api/teams", json={"name": uuid.uuid4().hex}, headers=headers).status_code == 403
    assert a.get("/api/auth/me").status_code == 200


def test_csrf_token_of_another_session_is_rejected(world):
    r = world["admin"].post("/api/teams", json={"name": "x"}, headers={"X-CSRF-Token": world["auditor"].me["csrf_token"]})
    assert r.status_code == 403


def test_cross_site_login_is_rejected(api, app):
    r = client(api).post("/api/auth/login", json={"email": add_user(app, "admin"), "password": PASSWORD}, headers={"Sec-Fetch-Site": "cross-site"})
    assert r.status_code == 403


# ─── 로그인 실패와 시도 제한 ───

def attempt(api, email, password="wrong", ip="10.0.0.1"):
    return client(api, ip).post("/api/auth/login", json={"email": email, "password": password})


def test_failures_look_the_same(api, app):
    disabled = add_user(app, "admin")
    app.execute("UPDATE users SET disabled_at = now() WHERE email = %s", (disabled,))
    rs = [attempt(api, "nobody@example.com"), attempt(api, add_user(app, "admin")), attempt(api, disabled, PASSWORD)]
    assert {(r.status_code, r.text) for r in rs} == {(401, rs[0].text)}


def test_throttle_per_email_and_ip(api, app):
    email = add_user(app, "admin")
    assert [attempt(api, email).status_code for _ in range(6)] == [401] * 5 + [429]
    assert attempt(api, email.upper(), PASSWORD).status_code == 429  # 맞는 비밀번호도, 대소문자를 바꿔도
    assert attempt(api, email, PASSWORD, ip="10.0.0.2").status_code == 200  # 다른 곳의 본인은 막지 않는다
    assert attempt(api, email).status_code == 429  # 다른 곳의 로그인이 이 IP의 횟수를 지우지 않는다


def test_throttle_expires(api, app, owner):
    email = add_user(app, "admin")
    for _ in range(6):
        attempt(api, email)
    owner.execute("UPDATE login_attempts SET attempted_at = attempted_at - interval '16 minutes'")
    assert attempt(api, email, PASSWORD).status_code == 200


def test_success_resets_only_own_count(api, app):
    email = add_user(app, "admin")
    for _ in range(3):
        assert [attempt(api, email).status_code for _ in range(4)] == [401] * 4
        assert attempt(api, email, PASSWORD).status_code == 200


def test_throttle_per_ip_and_per_email(api, app, monkeypatch):
    monkeypatch.setattr(throttle, "PER_IP", 3)
    assert [attempt(api, f"{i}@example.com", ip="10.1.1.1").status_code for i in range(4)] == [401] * 3 + [429]
    monkeypatch.setattr(throttle, "PER_EMAIL", 3)
    assert [attempt(api, "one@example.com", ip=f"10.2.2.{i}").status_code for i in range(4)] == [401] * 3 + [429]


def test_concurrent_guesses_do_not_exceed_limit(api, app):
    email = add_user(app, "admin")
    with ThreadPoolExecutor(20) as ex:
        codes = list(ex.map(lambda _: attempt(api, email).status_code, range(20)))
    assert set(codes) <= {401, 429} and codes.count(401) <= 5


def test_password_change_is_throttled(api, app):
    c = login(api, add_user(app, "admin"))
    body = {"current_password": "wrong", "new_password": "another long password"}
    assert [c.post("/api/auth/password", json=body).status_code for _ in range(6)] == [400] * 5 + [429]


# ─── 입력 ───

def test_new_passwords_use_strong_argon2id():
    assert hash_password("x").startswith("$argon2id$v=19$m=65536,t=3,p=4$")


@pytest.mark.parametrize("field", ["email", "password"])
def test_broken_unicode_is_rejected(api, field):
    body = {"email": "a@example.com", "password": "x", field: "a@\ud800"}
    r = client(api).post("/api/auth/login", content=json.dumps(body), headers={"Content-Type": "application/json"})
    assert r.status_code == 422


def test_validation_error_does_not_echo_input(api):
    r = client(api).post("/api/auth/login", json={"email": "not-an-email", "password": "my-secret-pw", "extra": "zzz"})
    assert r.status_code == 422
    for s in ("my-secret-pw", "not-an-email", "zzz"):
        assert s not in r.text


@pytest.mark.parametrize("body,code", [
    ({"name": ""}, 422), ({"name": "  "}, 422), ({"name": "a\x00b"}, 422), ({"name": "a" * 101}, 422), ({"name": "ok", "id": "x"}, 422),
    ({"name": "'; DROP TABLE teams; --"}, 201), ({"name": "<script>alert(1)</script>"}, 201),
])
def test_team_names(world, body, code):
    assert world["admin"].post("/api/teams", json=body).status_code == code


def test_duplicates_and_bad_teams(world):
    a = world["admin"]
    name = uuid.uuid4().hex
    assert a.post("/api/teams", json={"name": name}).status_code == 201
    assert a.post("/api/teams", json={"name": name.upper()}).status_code == 409
    user = {"email": world["victim"].me["email"].upper(), "password": PASSWORD}
    assert a.post("/api/users", json={**user, "role": "admin"}).status_code == 409
    assert a.post("/api/users", json={**user, "role": "team_manager"}).status_code == 422
    assert a.post("/api/users", json={**user, "role": "admin", "team_id": world["mine"]}).status_code == 422
    assert a.post("/api/users", json={"email": "new@example.com", "password": PASSWORD, "role": "team_manager", "team_id": str(uuid.uuid4())}).status_code == 422
    assert a.post("/api/users", json={"email": "new@example.com", "password": PASSWORD, "role": "root"}).status_code == 422
    assert a.patch(f"/api/users/{uuid.uuid4()}", json={"disabled": True}).status_code == 404


# ─── 관리자 보호 ───

def test_last_admin_cannot_be_removed(api, app):
    app.execute("UPDATE users SET disabled_at = now() WHERE role = 'admin'")
    a = login(api, add_user(app, "admin"))
    me = f"/api/users/{a.me['id']}"
    for change in ({"disabled": True}, {"role": "auditor"}):
        assert a.patch(me, json=change).status_code == 409
    add_user(app, "admin")
    assert a.patch(me, json={"role": "auditor"}).status_code == 200


def test_two_admins_cannot_remove_each_other(api, app):
    for _ in range(5):
        app.execute("UPDATE users SET disabled_at = now() WHERE role = 'admin'")
        a, b = login(api, add_user(app, "admin")), login(api, add_user(app, "admin"))
        with ThreadPoolExecutor(2) as ex:
            codes = list(ex.map(lambda p: p[0].patch(f"/api/users/{p[1].me['id']}", json={"disabled": True}).status_code, [(a, b), (b, a)]))
        assert codes.count(200) == 1, codes
        assert app.execute("SELECT count(*) FROM users WHERE role = 'admin' AND disabled_at IS NULL").fetchone() == (1,)


def test_admin_cannot_reset_own_password_without_current(world):
    a = world["admin"]
    assert a.patch(f"/api/users/{a.me['id']}", json={"password": "another long password"}).status_code == 400


# ─── 변경 기록 ───

def test_changes_are_logged_without_secrets(world, app):
    a, v, new = world["admin"], world["victim"], "another long password"
    a.patch(f"/api/users/{v.me['id']}", json={"team_id": world["mine"], "password": new})
    a.patch(f"/api/teams/{world['mine']}", json={"status": "archived"})
    a.patch(f"/api/teams/{world['mine']}", json={"status": "archived"})  # 바뀐 것이 없으면 남기지 않는다
    rows = app.execute("SELECT action, team_id::text, before, after FROM admin_logs WHERE user_id = %s AND action <> 'auth.login' ORDER BY id", (a.me["id"],)).fetchall()
    base = {"email": v.me["email"], "role": "team_manager", "disabled": False}
    b, f = {**base, "team_id": world["other"]}, {**base, "team_id": world["mine"]}
    assert rows == [
        ("user.update", world["other"], b, f), ("user.update", world["mine"], b, f),
        ("user.password_reset", world["mine"], None, None),
        ("team.update", world["mine"], {"status": "active"}, {"status": "archived"}),
    ]
    dump = str(app.execute("SELECT * FROM admin_logs").fetchall())
    assert "argon2" not in dump and new not in dump and PASSWORD not in dump


def test_failed_logins_are_logged(api, app):
    email = add_user(app, "admin")
    attempt(api, email)
    attempt(api, "my-password-by-mistake@x")
    uid = str(app.execute("SELECT id FROM users WHERE email = %s", (email,)).fetchone()[0])
    assert app.execute("SELECT user_id, action FROM admin_logs WHERE target_id = %s", (uid,)).fetchall() == [(None, "auth.login_failed")]
    assert "by-mistake" not in str(app.execute("SELECT * FROM admin_logs").fetchall() + app.execute("SELECT * FROM login_attempts").fetchall())


def test_refuses_to_start_with_owner_account(db):
    with pytest.raises(RuntimeError, match="krpii_owner"), TestClient(create_app(Settings(db.url("owner")))):
        pass
