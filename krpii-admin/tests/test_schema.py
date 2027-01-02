import re
import secrets
import uuid
from pathlib import Path

import psycopg
import pytest
from psycopg import errors
from psycopg.types.json import Jsonb

from scripts.setup_db import setup
from tests.conftest import migrate

REPO = Path(__file__).parent.parent.parent
ARGON = "$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA"


def add_log(conn, team, vkey, **over):
    row = {"request_id": uuid.uuid4(), "occurred_at": "now", "team_id": team, "virtual_key_id": vkey,
           "upstream": "openai", "model": "gpt-4o", "pii_counts": Jsonb({"RRN": 1}), "status": 200, "latency_ms": 5, **over}
    cols = ", ".join(row)
    return conn.execute(
        f"INSERT INTO request_logs ({cols}) VALUES ({', '.join(['%s'] * len(row))}) RETURNING id", list(row.values())
    ).fetchone()[0]


def add_admin_log(conn, **over):
    row = {"action": "policy.update", "target_type": "policy", **over}
    return conn.execute(
        f"INSERT INTO admin_logs ({', '.join(row)}) VALUES ({', '.join(['%s'] * len(row))}) RETURNING id", list(row.values())
    ).fetchone()[0]


# ─── 기록 수정 방지 ───

@pytest.mark.parametrize("table", ["request_logs", "admin_logs"])
@pytest.mark.parametrize("stmt", [
    "UPDATE {t} SET team_id = NULL", "DELETE FROM {t}", "TRUNCATE {t}", "TRUNCATE teams CASCADE", "DROP TABLE {t}",
    "ALTER TABLE {t} ADD COLUMN x int", "ALTER TABLE {t} DISABLE TRIGGER ALL", "SELECT purge_expired_logs()",
    "INSERT INTO {t} (recorded_at) VALUES ('2000-01-01')", "INSERT INTO {t} (id) OVERRIDING SYSTEM VALUE VALUES (1)",
    "CREATE TABLE x (id int)", "SET ROLE krpii_owner", "DELETE FROM teams", "DELETE FROM users", "DELETE FROM virtual_keys",
])
def test_app_cannot_change_logs(app, team, vkey, table, stmt):
    add_log(app, team, vkey)
    add_admin_log(app, team_id=team)
    with pytest.raises(errors.InsufficientPrivilege):
        app.execute(stmt.format(t=table))


def test_log_table_privileges_are_exactly_select_and_insert(owner):
    """새 마이그레이션이 권한을 실수로 넓히면 실패한다."""
    rows = owner.execute("""
        SELECT grantee, table_name, privilege_type FROM information_schema.column_privileges
        WHERE table_name IN ('request_logs', 'admin_logs') AND grantee <> 'krpii_owner'
        UNION SELECT grantee, table_name, privilege_type FROM information_schema.table_privileges
        WHERE table_name IN ('request_logs', 'admin_logs') AND grantee <> 'krpii_owner'""").fetchall()
    assert set(rows) == {("krpii_app", t, p) for t in ("request_logs", "admin_logs") for p in ("SELECT", "INSERT")}


def test_no_cascade_into_logs(owner):
    """CASCADE·SET NULL은 테이블 주인 권한으로 돌아서 앱의 권한 제한을 우회한다. (a = NO ACTION)"""
    rows = owner.execute("""SELECT conname, confdeltype::text, confupdtype::text FROM pg_constraint
        WHERE contype = 'f' AND conrelid IN ('request_logs'::regclass, 'admin_logs'::regclass)""").fetchall()
    assert len(rows) == 3
    assert all(d == "a" and u == "a" for _, d, u in rows)


# ─── 보존 기간 ───

def test_purge_deletes_only_expired(owner, app, retention, team, vkey):
    app.execute("UPDATE settings SET retention_days = 90")  # 다른 테스트가 바꿨을 수 있다
    old, new = add_log(app, team, vkey), add_log(app, team, vkey, occurred_at="2000-01-01")
    old_admin, new_admin = add_admin_log(app), add_admin_log(app)
    owner.execute("UPDATE request_logs SET recorded_at = now() - interval '91 days' WHERE id = %s", (old,))
    owner.execute("UPDATE request_logs SET recorded_at = now() - interval '89 days' WHERE id = %s", (new,))
    owner.execute("UPDATE admin_logs SET recorded_at = now() - interval '91 days' WHERE id = %s", (old_admin,))
    assert retention.execute("SELECT * FROM purge_expired_logs()").fetchone() == (1, 1)
    ids = {r[0] for r in app.execute("SELECT id FROM request_logs")}
    assert old not in ids and new in ids
    ids = {r[0] for r in app.execute("SELECT id FROM admin_logs")}
    assert old_admin not in ids and new_admin in ids

    # 설정한 기간을 따른다
    try:
        app.execute("UPDATE settings SET retention_days = 30")
        assert retention.execute("SELECT * FROM purge_expired_logs()").fetchone() == (1, 0)
    finally:
        app.execute("UPDATE settings SET retention_days = 90")


@pytest.mark.parametrize("stmt", [
    "SELECT * FROM request_logs", "DELETE FROM request_logs", "SELECT * FROM users", "UPDATE settings SET retention_days = 30",
])
def test_retention_role_can_only_purge(retention, stmt):
    with pytest.raises(errors.InsufficientPrivilege):
        retention.execute(stmt)


def test_retention_has_floor(app):
    for days in (0, -1, 29):
        with pytest.raises(errors.CheckViolation):
            app.execute("UPDATE settings SET retention_days = %s", (days,))


# ─── 원문이 들어갈 수 없는 기록 ───

@pytest.mark.parametrize("bad", [
    {"model": "홍길동 800101-1000008"},
    {"pii_counts": Jsonb({"RRN": "800101-1000008"})},
    {"pii_counts": Jsonb({"RRN": 8001011000008})},
    {"pii_counts": Jsonb({"RRN": ["800101-1000008"]})},
    {"pii_counts": Jsonb({"RRN": [1]})},
    {"pii_counts": Jsonb({"RRN": None})},
    {"pii_counts": Jsonb({"홍길동": 1})},
    {"pii_counts": Jsonb(["홍길동"])},
    {"pii_counts": Jsonb("홍길동")},
    {"blocked_reason": "홍길동"},
    {"upstream": "other"},
])
def test_request_log_rejects_free_text(app, team, vkey, bad):
    with pytest.raises(errors.CheckViolation):
        add_log(app, team, vkey, **bad)


def test_request_log_accepts_normal_rows(app, team, vkey):
    add_log(app, team, vkey, pii_counts=Jsonb({}), model=None)
    add_log(app, team, vkey, pii_counts=Jsonb({"RRN": 2, "PHONE_MOBILE": 1, "IPV4": 1}), status=403, blocked_reason="ner_unavailable")
    add_log(app, team, vkey, model="ft:gpt-4o-mini-2024-07-18:my-org:suffix:9AbCdEf1", tokens_in=1, tokens_out=2)


def test_same_request_is_logged_once(app, team, vkey):
    rid = uuid.uuid4()
    add_log(app, team, vkey, request_id=rid)
    with pytest.raises(errors.UniqueViolation):
        add_log(app, team, vkey, request_id=rid)


def test_log_team_must_be_the_keys_team(app, vkey):
    other = app.execute("INSERT INTO teams (name) VALUES (%s) RETURNING id", (str(uuid.uuid4()),)).fetchone()[0]
    with pytest.raises(errors.ForeignKeyViolation):
        add_log(app, other, vkey)


@pytest.mark.parametrize("col", ["before", "after"])
def test_admin_log_rejects_secret_hashes(app, col):
    with pytest.raises(errors.CheckViolation):
        add_admin_log(app, **{col: Jsonb({"email": "a@b.c", "password_hash": ARGON})})


# ─── 정책 ───

def test_new_team_blocks_high_risk_types_by_default(app, team):
    rows = app.execute("SELECT pii_type, action FROM policies WHERE team_id = %s", (team,)).fetchall()
    assert dict(rows) == {"RRN": "block", "ARN": "block", "CREDIT_CARD": "block"}


def test_policy_version_increases(app, team):
    q = "UPDATE policies SET action = 'mask' WHERE team_id = %s AND pii_type = 'RRN' RETURNING version"
    assert [app.execute(q, (team,)).fetchone()[0] for _ in range(2)] == [2, 3]
    with pytest.raises(errors.InsufficientPrivilege):
        app.execute("UPDATE policies SET version = 1")
    with pytest.raises(errors.InsufficientPrivilege):  # 지우면 차단이 마스킹으로 약해진다
        app.execute("DELETE FROM policies")


def test_policy_types_match_detectors(app, team, owner):
    """탐지 코드에 유형이 늘면 마이그레이션도 늘려야 한다."""
    rust = (REPO / "krpii-detect/src/types.rs").read_text()
    types = set(re.findall(r'EntityType::\w+ => "([A-Z0-9_]+)"', rust))
    rules = (REPO / "krpii-gateway/src/lib/domain-rules.ts").read_text()
    types |= set(re.findall(r"'([A-Z]+(?:_[A-Z]+)+)'", rules))
    labels = (REPO / "krpii-ner/app/labels.py").read_text()
    types |= set(re.findall(r'"[A-Z]{2}": "([A-Z]+)"', labels))
    definition = owner.execute(
        "SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'policies_pii_type_check'").fetchone()[0]
    assert set(re.findall(r"'([A-Z0-9_]+)'", definition)) == types
    assert len(types) == 24
    with pytest.raises(errors.CheckViolation):
        app.execute("INSERT INTO policies (team_id, pii_type, action) VALUES (%s, 'PHONE', 'allow')", (team,))


# ─── 사용자 · 키 · 세션 ───

def add_user(app, role, team_id=None, email=None, password_hash=ARGON):
    return app.execute("INSERT INTO users (email, password_hash, role, team_id) VALUES (%s, %s, %s, %s) RETURNING id",
                       (email or f"{uuid.uuid4()}@example.com", password_hash, role, team_id)).fetchone()[0]


def test_users(app, team):
    add_user(app, "admin")
    add_user(app, "auditor")
    add_user(app, "team_manager", team, email="Kim@example.com")
    for args, err in [
        (("team_manager",), errors.CheckViolation),
        (("admin", team), errors.CheckViolation),
        (("root",), errors.CheckViolation),
        (("admin", None, "kim@EXAMPLE.com"), errors.UniqueViolation),
        (("admin", None, None, "plain-password"), errors.CheckViolation),
    ]:
        with pytest.raises(err):
            add_user(app, *args)


def test_raw_virtual_key_cannot_be_stored(app, team):
    raw = f"kp_{uuid.uuid4().hex}"
    for id_, key_hash in [(raw, secrets.token_hex(32)), (f"vk_{uuid.uuid4().hex}", raw)]:
        with pytest.raises(errors.CheckViolation):
            app.execute("INSERT INTO virtual_keys (id, key_hash, team_id, name, upstream) VALUES (%s, %s, %s, 'k', 'openai')",
                        (id_, key_hash, team))


@pytest.mark.parametrize("col", ["id", "key_hash", "team_id", "upstream"])
def test_virtual_key_identity_is_immutable(app, vkey, col):
    with pytest.raises(errors.InsufficientPrivilege):
        app.execute(f"UPDATE virtual_keys SET {col} = {col}")
    app.execute("UPDATE virtual_keys SET last_used_at = now(), revoked_at = now() WHERE id = %s", (vkey,))


def test_sessions_can_be_deleted(app):
    user = add_user(app, "admin")
    app.execute("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (%s, %s, now() + interval '1 hour')",
                (secrets.token_hex(32), user))
    assert app.execute("DELETE FROM sessions WHERE user_id = %s", (user,)).rowcount == 1


# ─── 설치 · 마이그레이션 ───

def test_setup_and_migration_can_run_again(db, app, team):
    setup(db.superuser_url, db.passwords, db.name)
    r = migrate(db.url("owner"), "upgrade", "head")
    assert r.returncode == 0, r.stderr
    assert app.execute("SELECT 1 FROM teams WHERE id = %s", (team,)).fetchone()


def test_downgrade_is_refused(db, app):
    assert migrate(db.url("owner"), "downgrade", "base").returncode != 0
    assert app.execute("SELECT count(*) FROM settings").fetchone() == (1,)


def test_migration_requires_owner(db):
    assert migrate(db.url("app"), "stamp", "--purge", "head").returncode != 0


def test_wrong_password_is_rejected(db):
    with pytest.raises(psycopg.OperationalError):
        psycopg.connect(db.conninfo("app"), password="wrong")
