"""요청 기록 수집, 조회, 보존 기간."""

import json
import logging
import os
import subprocess
import sys
import time
import uuid
from datetime import datetime
from concurrent.futures import ThreadPoolExecutor

import pytest

from tests.conftest import ROOT
from tests.test_api import MATRIX, api, new_key, new_team, reset_attempts, send, world  # noqa: F401
from tests.test_policies_keys import AUTH, internal  # noqa: F401

RRN = "800101-1000008"


def entry(key, **over):
    return {"request_id": str(uuid.uuid4()), "occurred_at_ms": int(time.time() * 1000), "virtual_key_id": key, "model": "gpt-4o",
            "pii_counts": {"RRN": 2}, "status": 200, "blocked_reason": None, "latency_ms": 12, "tokens_in": 3, "tokens_out": None, **over}


def post(internal, *rows):
    r = internal.post("/internal/request-logs", headers=AUTH, json=list(rows))
    assert r.status_code == 200, r.text
    return r.json()["rejected"]


def items(client, path="requests", **params):
    r = client.get(f"/api/logs/{path}", params=params)
    assert r.status_code == 200, r.text
    return r.json()["items"]


# ─── 수집 ───

def test_ingest_stores_once_and_updates_last_used(world, internal, app):
    row = entry(world["my_key"], occurred_at_ms=1_790_000_000_123)
    assert post(internal, row) == post(internal, row, row) == []
    (log,) = items(world["admin"], key_id=world["my_key"])
    assert log["request_id"] == row["request_id"] and log["team_id"] == world["mine"] and log["upstream"] == "openai"
    assert log["pii_counts"] == {"RRN": 2} and datetime.fromisoformat(log["occurred_at"]).timestamp() == pytest.approx(1_790_000_000.123)

    def last_used():
        return app.execute("SELECT extract(epoch FROM last_used_at)::float8, last_used_at <= now() FROM virtual_keys WHERE id = %s", (world["my_key"],)).fetchone()
    assert last_used() == (pytest.approx(1_790_000_000.123), True)
    post(internal, entry(world["my_key"], occurred_at_ms=1_780_000_000_000))  # 늦게 온 옛 기록
    assert last_used()[0] == pytest.approx(1_790_000_000.123)
    post(internal, entry(world["my_key"], occurred_at_ms=4_000_000_000_000))  # 앞서 가는 시계
    assert last_used()[1]


@pytest.mark.parametrize("bad", [
    None, "text", [], {}, {"model": RRN + " 홍길동"}, {"model": "gpt\n"}, {"pii_counts": {RRN: 1}}, {"pii_counts": {"RRN": RRN}}, {"pii_counts": {"RRN": 0}},
    {"blocked_reason": RRN}, {"status": 99}, {"status": "200"}, {"tokens_in": RRN}, {"tokens_out": -1}, {"latency_ms": 2**31},
    {"request_id": RRN}, {"virtual_key_id": "kp_raw"}, {"virtual_key_id": "vk_" + "0" * 32}, {"occurred_at_ms": 10**18}, {"prompt": RRN},
], ids=str)
def test_bad_rows_are_rejected_without_blocking_others(world, internal, bad):
    bad = {**entry(world["my_key"]), **bad} if bad and isinstance(bad, dict) else bad
    good = [entry(world["my_key"]), entry(world["other_key"])]
    assert post(internal, good[0], bad, good[1]) == [1]
    assert {good[0]["request_id"], good[1]["request_id"]} <= {r["request_id"] for r in items(world["admin"])}


def test_ingest_needs_service_key_and_hides_input(internal, world):
    for headers in ({}, {"Authorization": "Bearer wrong"}):
        assert internal.post("/internal/request-logs", headers=headers, json=[]).status_code == 401
    for body in ({"x": RRN}, [RRN] * 1001):
        r = internal.post("/internal/request-logs", headers=AUTH, json=body)
        assert r.status_code == 422 and RRN not in r.text
    # 관리자 화면 쪽에는 기록을 넣는 길이 없다
    assert world["admin"].post("/internal/request-logs", headers=AUTH, json=[]).status_code == 404


def test_logs_of_revoked_key_and_archived_team_are_kept(world, internal):
    a = world["admin"]
    a.post(f"/api/teams/{world['mine']}/keys/{world['my_key']}/revoke")
    a.patch(f"/api/teams/{world['mine']}", json={"status": "archived"})
    assert post(internal, entry(world["my_key"])) == []
    assert len(items(a, team_id=world["mine"])) == 1


def test_concurrent_batches_do_not_deadlock(world, internal, app):
    keys = [new_key(app, world["mine"]) for _ in range(20)]
    with ThreadPoolExecutor(8) as ex:
        results = list(ex.map(lambda i: post(internal, *[entry(k) for k in (keys if i % 2 else keys[::-1])]), range(24)))
    assert results == [[]] * 24
    assert app.execute("SELECT count(*) FROM request_logs WHERE virtual_key_id = ANY(%s)", (keys,)).fetchone()[0] == 480


# ─── 조회 ───

def test_team_manager_sees_only_own_logs(world, internal):
    post(internal, entry(world["my_key"]), entry(world["other_key"]))
    m = world["team_manager"]
    for path in ("requests", "changes"):
        rows = items(m, path)
        assert rows and {r["team_id"] for r in rows} == {world["mine"]}
        assert {world["mine"], world["other"]} <= {r["team_id"] for r in items(world["auditor"], path, limit=200)}
    assert items(m, key_id=world["other_key"]) == [] and items(m, "changes", user_id=world["victim"].me["id"]) == []


def test_moved_user_does_not_reveal_the_other_team(world):
    user = world["victim"].me["id"]
    assert world["admin"].patch(f"/api/users/{user}", json={"team_id": world["mine"]}).status_code == 200
    (row,) = items(world["team_manager"], "changes", action="user.update")
    assert (row["before"]["team_id"], row["after"]["team_id"]) == ("other", world["mine"])
    assert world["other"] not in json.dumps(row)
    assert items(world["auditor"], "changes", action="user.update", team_id=world["mine"])[0]["before"]["team_id"] == world["other"]


def test_request_filters(world, internal):
    t0 = 1_790_000_000_000
    rows = {
        "ok": entry(world["my_key"], occurred_at_ms=t0, pii_counts={}, model="gpt-5.4-mini"),
        "blocked": entry(world["my_key"], occurred_at_ms=t0 + 1000, status=403, blocked_reason="policy_block"),
        "error": entry(world["my_key"], occurred_at_ms=t0 + 2000, status=500, model=None, pii_counts={"EMAIL": 1}),
    }
    post(internal, *rows.values())
    names = {r["request_id"]: n for n, r in rows.items()}

    def found(**p):
        return [names[r["request_id"]] for r in items(world["team_manager"], **p)]
    assert found() == ["error", "blocked", "ok"]  # 최신순
    for outcome in rows:
        assert found(outcome=outcome) == [outcome]
    assert found(pii_type="RRN") == ["blocked"] and found(model="5.4") == ["ok"]
    assert found(since="2026-09-21T14:13:21Z") == ["error", "blocked"] and found(until="2026-09-21T14:13:21Z") == ["ok"]
    assert found(outcome="blocked", pii_type="EMAIL") == []


def test_pages_cover_everything_once(world, internal):
    sent = [entry(world["my_key"]) for _ in range(7)]
    post(internal, *sent)  # 한 묶음이라 recorded_at이 모두 같다
    seen, before = [], None
    while True:
        page = world["team_manager"].get("/api/logs/requests", params={"limit": 3, **({"before": before} if before else {})}).json()
        seen += [r["request_id"] for r in page["items"]]
        post(internal, entry(world["my_key"]))  # 넘기는 중에 새 기록이 들어와도 겹치지 않는다
        if not (before := page["next"]):
            break
    assert sorted(seen) == sorted(r["request_id"] for r in sent)


@pytest.mark.parametrize("path", ["requests", "changes"])
@pytest.mark.parametrize("params", [
    {"team": "x"}, {"team_id": "x"}, {"limit": 0}, {"limit": 201}, {"before": "1 OR 1=1"}, {"before": 2**63}, {"since": "2027-01-01T00:00:00"},
    {"model": "' OR 1=1 --"}, {"model": RRN + "\x00"}, {"pii_type": "x"}, {"outcome": "x"}, {"action": "'; DROP TABLE users"},
], ids=str)
def test_bad_filters_are_refused(world, path, params):
    r = world["team_manager"].get(f"/api/logs/{path}", params=params)
    assert r.status_code == 422 and RRN not in r.text


def test_every_change_is_recorded(world, app):
    """역할 표의 변경 API를 모두 불러 기록이 늘어나는지 본다. 새 API도 표에 들어가므로 빠뜨릴 수 없다."""
    a = world["admin"]
    for method, path, body, expected in MATRIX:
        if method == "GET" or expected[0] >= 400:
            continue
        query = "SELECT count(*) FROM admin_logs WHERE user_id = %s"
        before = app.execute(query, (a.me["id"],)).fetchone()[0]
        assert send(a, world, method, path, body).status_code == expected[0]
        assert app.execute(query, (a.me["id"],)).fetchone()[0] == before + 1, (method, path)


@pytest.mark.parametrize("path, logged", [
    (f"/api/logs/requests?model={RRN}", "/api/logs/requests"), ("/static/app.css", "/static/app.css"), ("/", "/"),
    (TEAM_PATH := f"/api/teams/{uuid.uuid4()}/keys/vk_{'0' * 32}/revoke", TEAM_PATH), ("/api/teams/x/policies/RRN", "/api/teams/*/policies/RRN"),
    (f"/teams/{RRN}", "/teams/*"), ("/hong@example.com", "/*"), ("/hong", "/*"), ("/static/%ED%99%8D", "/static/*"),
])
def test_access_log_hides_unknown_paths(api, path, logged):
    record = logging.LogRecord("uvicorn.access", 20, "", 0, '%s - "%s %s HTTP/%s" %d', ("1.1.1.1", "GET", path, "1.1", 422), None)
    assert logging.getLogger("uvicorn.access").filter(record) and record.getMessage() == f'1.1.1.1 - "GET {logged} HTTP/1.1" 422'


# ─── 보존 기간 ───

def run_retention(db, role="retention", *args, password=None):
    env = {**os.environ, "KRPII_RETENTION_DATABASE_URL": db.url(role) if password is None else db.url(role).replace(db.passwords[role], password)}
    return subprocess.run([sys.executable, "-m", "app.retention", *args], cwd=ROOT, env=env, capture_output=True, text=True, timeout=30)


def test_retention_setting_and_purge(world, internal, app, owner, db):
    a = world["admin"]
    old_days = a.get("/api/settings").json()["retention_days"]
    for bad in (29, 3651, 0, -1, None):
        assert a.patch("/api/settings", json={"retention_days": bad}).status_code == 422
    a.patch("/api/settings", json={"retention_days": 40})
    change = items(a, "changes", action="settings.update")[0]
    assert change["after"] == {"retention_days": 40} and change["user_email"] == a.me["email"]

    rows = [entry(world["my_key"]) for _ in range(3)]
    post(internal, *rows)
    for row, days in zip(rows, (41, 39, 0)):
        owner.execute("UPDATE request_logs SET recorded_at = now() - make_interval(days => %s) WHERE request_id = %s", (days, row["request_id"]))
    r = run_retention(db)
    assert r.returncode == 0 and "요청 1건, 변경 0건" in r.stdout
    assert {x["request_id"] for x in items(a, key_id=world["my_key"])} == {rows[1]["request_id"], rows[2]["request_id"]}
    purge = items(a, "changes", action="logs.purge")[0]
    assert purge["after"] == {"retention_days": 40, "request_logs": 1, "admin_logs": 0} and purge["user_id"] is None
    # 지운 것이 없으면 기록도 없다
    run_retention(db)
    assert items(a, "changes", action="logs.purge")[0]["id"] == purge["id"]
    a.patch("/api/settings", json={"retention_days": old_days})
    owner.execute("DELETE FROM request_logs WHERE virtual_key_id = %s", (world["my_key"],))  # 다른 보존 기간 테스트가 세지 않게


def test_retention_job_fails_loudly(db):
    for r in (run_retention(db, "app"), run_retention(db, password="wrong")):
        assert r.returncode != 0 and "삭제 실패" in r.stderr
    for bad in ("0", "169", "nan"):
        assert run_retention(db, "retention", "--every", bad).returncode == 2
