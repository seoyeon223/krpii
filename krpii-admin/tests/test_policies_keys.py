"""정책·가상키 API와 게이트웨이용 내부 API."""

import hashlib
import re
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.routing import iter_route_contexts
from fastapi.testclient import TestClient

from app.config import Settings
from app.internal import create_app as create_internal
from app.pii_types import ALL_TYPES, FAST_TYPES
from tests.test_api import api, new_team, reset_attempts, world  # noqa: F401

SERVICE_KEY = "s" * 40
AUTH = {"Authorization": f"Bearer {SERVICE_KEY}"}


@pytest.fixture(scope="module")
def internal(db):
    with TestClient(create_internal(Settings(db.url("app")), SERVICE_KEY)) as c:
        yield c


def config(internal):
    r = internal.get("/internal/config", headers=AUTH)
    assert r.status_code == 200
    return r.json()


# ─── 정책 ───

def test_policies_list_every_detectable_type(world):
    rows = world["admin"].get(f"/api/teams/{world['mine']}/policies").json()
    assert [r["pii_type"] for r in rows] == list(ALL_TYPES)
    assert {r["pii_type"] for r in rows if r["action"] == "block"} == {"RRN", "ARN", "CREDIT_CARD"}
    assert {r["action"] for r in rows if r["version"] == 0} == {"mask"}
    assert {r["pii_type"] for r in rows if not r["needs_balanced"]} == set(FAST_TYPES)


def test_types_match_database(owner):
    """DB 제약에는 있지만 탐지기가 찾지 않는 유형은 둘뿐이다."""
    d = owner.execute("SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'policies_pii_type_check'").fetchone()[0]
    assert set(re.findall(r"'([A-Z0-9_]+)'", d)) - set(ALL_TYPES) == {"IPV6", "POSTAL_CODE"}
    assert len(ALL_TYPES) == 22


def test_policy_update(world, app):
    m, url = world["team_manager"], f"/api/teams/{world['mine']}/policies"
    first = m.put(f"{url}/EMAIL", json={"action": "allow", "version": 0}).json()
    assert (first["action"], first["version"]) == ("allow", 1)
    assert m.put(f"{url}/EMAIL", json={"action": "block", "version": 0}).status_code == 409
    assert m.put(f"{url}/EMAIL", json={"action": "allow"}).json()["version"] == 1  # 같은 값은 바꾸지 않는다
    assert m.put(f"{url}/EMAIL", json={"action": "block", "version": 1}).json()["version"] == 2
    logs = app.execute("SELECT user_id::text, target_id, before, after FROM admin_logs WHERE team_id = %s AND action = 'policy.update' ORDER BY id", (world["mine"],)).fetchall()
    assert logs == [(m.me["id"], "EMAIL", {"action": "mask"}, {"action": "allow"}), (m.me["id"], "EMAIL", {"action": "allow"}, {"action": "block"})]
    for bad in ("IPV6", "POSTAL_CODE", "PHONE", "email"):
        assert m.put(f"{url}/{bad}", json={"action": "allow"}).status_code == 422
    assert m.put(f"{url}/EMAIL", json={"action": "ignore"}).status_code == 422


def test_concurrent_first_update(world):
    """행이 없는 유형을 동시에 바꿔도 오류 없이 하나씩 처리된다."""
    url = f"/api/teams/{world['mine']}/policies/PASSPORT"
    with ThreadPoolExecutor(8) as ex:
        codes = list(ex.map(lambda i: world["admin"].put(url, json={"action": ["allow", "block"][i % 2], "version": 0}).status_code, range(8)))
    assert codes.count(200) == 1 and codes.count(409) == 7


# ─── 가상키 ───

def test_key_is_shown_once_and_only_hash_is_stored(world, app, internal):
    m, url = world["team_manager"], f"/api/teams/{world['mine']}/keys"
    r = m.post(url, json={"name": "백엔드", "upstream": "anthropic", "detection_mode": "balanced"})
    key = r.json()["key"]
    assert re.fullmatch(r"kp_[0-9a-f]{32}", key)
    digest = hashlib.sha256(key.encode()).hexdigest()
    assert app.execute("SELECT key_hash FROM virtual_keys WHERE id = %s", (r.json()["id"],)).fetchone() == (digest,)
    dump = "".join(str(app.execute(f"SELECT * FROM {t}").fetchall()) for t in ("virtual_keys", "admin_logs"))
    listed = m.get(url).text
    assert key not in dump + listed and key[3:] not in dump + listed and digest not in listed + r.text
    assert digest not in str(app.execute("SELECT * FROM admin_logs").fetchall())


def test_revoked_key_disappears_and_cannot_come_back(world, app, internal):
    a = world["admin"]
    assert world["my_key"] in [k["id"] for k in config(internal)["keys"]]
    url = f"/api/teams/{world['mine']}/keys/{world['my_key']}/revoke"
    first = a.post(url).json()["revoked_at"]
    assert first and a.post(url).json()["revoked_at"] == first
    assert world["my_key"] not in [k["id"] for k in config(internal)["keys"]]
    assert app.execute("SELECT count(*) FROM admin_logs WHERE action = 'key.revoke' AND target_id = %s", (world["my_key"],)).fetchone() == (1,)


def test_archived_team(world, internal):
    a = world["admin"]
    a.patch(f"/api/teams/{world['mine']}", json={"status": "archived"})
    c = config(internal)
    assert world["my_key"] not in [k["id"] for k in c["keys"]] and world["mine"] not in c["policies"]
    assert a.post(f"/api/teams/{world['mine']}/keys", json={"name": "k", "upstream": "openai"}).status_code == 409


# ─── 내부 API ───

def test_internal_config(world, internal):
    world["admin"].put(f"/api/teams/{world['mine']}/policies/EMAIL", json={"action": "allow"})
    c = config(internal)
    assert c["policies"][world["mine"]] == {"RRN": "block", "ARN": "block", "CREDIT_CARD": "block", "EMAIL": "allow"}
    key = next(k for k in c["keys"] if k["id"] == world["my_key"])
    assert set(key) == {"id", "key_hash", "team_id", "upstream", "detection_mode", "ner_fail_open"}
    assert {k["team_id"] for k in c["keys"]} <= set(c["policies"])


def test_internal_etag(world, internal):
    tag = internal.get("/internal/config", headers=AUTH).headers["etag"]
    assert internal.get("/internal/config", headers={**AUTH, "If-None-Match": tag}).status_code == 304
    world["admin"].put(f"/api/teams/{world['mine']}/policies/EMAIL", json={"action": "allow"})
    assert internal.get("/internal/config", headers={**AUTH, "If-None-Match": tag}).status_code == 200


@pytest.mark.parametrize("headers", [{}, {"Authorization": "Bearer wrong"}, {"Authorization": SERVICE_KEY}, {"Authorization": "é".encode()}])
def test_internal_requires_service_key(internal, headers):
    assert internal.get("/internal/config", headers=headers).status_code == 401


def test_session_does_not_open_internal_and_ports_are_separate(world, internal, api):
    cookies = dict(world["admin"].cookies)
    assert internal.get("/internal/config", headers={"Cookie": "; ".join(f"{k}={v}" for k, v in cookies.items())}).status_code == 401
    assert world["admin"].get("/internal/config", headers=AUTH).status_code == 404
    paths = lambda a: {r.path for r in iter_route_contexts(a.routes)}  # noqa: E731
    assert not any(p.startswith("/internal") for p in paths(api))
    assert paths(internal.app) == {"/health", "/internal/config", "/internal/request-logs"}


@pytest.mark.parametrize("content", [None, "short\n"])
def test_internal_refuses_weak_or_missing_key(tmp_path, monkeypatch, db, content):
    if content:
        (tmp_path / "internal_service_key").write_text(content)
    monkeypatch.setenv("KRPII_SECRETS_DIR", str(tmp_path))
    with pytest.raises(SystemExit):
        create_internal(Settings(db.url("app")))
