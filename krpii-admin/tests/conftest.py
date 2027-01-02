"""실제 PostgreSQL에서 돈다. KRPII_TEST_DATABASE_URL은 버려도 되는 서버의 슈퍼유저 주소여야 한다
(krpii_* 계정을 만들고 비밀번호를 바꾼다). 데이터베이스는 실행마다 새로 만들고 지운다."""

import os
import secrets
import subprocess
import sys
import uuid
from pathlib import Path

import psycopg
import pytest
from psycopg import sql
from psycopg.conninfo import make_conninfo

from scripts.setup_db import ROLES, setup

ROOT = Path(__file__).parent.parent


def migrate(url: str, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, "-m", "alembic", *args],
        cwd=ROOT, env={**os.environ, "KRPII_MIGRATION_DATABASE_URL": url}, capture_output=True, text=True,
    )


class Database:
    def __init__(self, superuser_url: str):
        self.superuser_url = superuser_url
        self.name = f"krpii_test_{secrets.token_hex(4)}"
        self.passwords = {r: secrets.token_urlsafe(24) for r in ROLES}

    def conninfo(self, role: str) -> str:
        return make_conninfo(self.superuser_url, dbname=self.name, user=f"krpii_{role}", password=self.passwords[role])

    def url(self, role: str) -> str:
        info = psycopg.conninfo.conninfo_to_dict(self.conninfo(role))
        return f"postgresql://{info['user']}:{info['password']}@{info['host']}:{info.get('port', 5432)}/{info['dbname']}"


@pytest.fixture(scope="session")
def db():
    url = os.environ.get("KRPII_TEST_DATABASE_URL")
    if not url:
        pytest.exit("KRPII_TEST_DATABASE_URL이 필요합니다 (README.md)", returncode=2)
    d = Database(url)
    setup(url, d.passwords, d.name)
    try:
        r = migrate(d.url("owner"), "upgrade", "head")
        assert r.returncode == 0, r.stderr
        yield d
    finally:
        with psycopg.connect(url, autocommit=True) as conn:
            conn.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(d.name)))


def _connection(role):
    @pytest.fixture
    def fixture(db):
        with psycopg.connect(db.conninfo(role), autocommit=True) as conn:
            yield conn
    return fixture


owner = _connection("owner")
app = _connection("app")
retention = _connection("retention")


@pytest.fixture
def team(app):
    return app.execute("INSERT INTO teams (name) VALUES (%s) RETURNING id", (f"팀 {uuid.uuid4()}",)).fetchone()[0]


@pytest.fixture
def vkey(app, team):
    return app.execute(
        "INSERT INTO virtual_keys (id, key_hash, team_id, name, upstream) VALUES (%s, %s, %s, '키', 'openai') RETURNING id",
        (f"vk_{uuid.uuid4().hex}", secrets.token_hex(32), team),
    ).fetchone()[0]
