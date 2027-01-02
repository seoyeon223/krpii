"""DB 계정 세 개와 데이터베이스를 만든다. 여러 번 실행해도 된다 (비밀번호는 매번 파일 값으로 맞춘다).

  KRPII_SUPERUSER_DATABASE_URL=postgresql://postgres:...@localhost/postgres \
  KRPII_SECRETS_DIR=secrets uv run python -m scripts.setup_db

비밀번호 파일: db_superuser_password (주소에 비밀번호가 없을 때), db_owner_password, db_app_password, db_retention_password
"""

import os
import sys
from pathlib import Path

import psycopg
from psycopg import sql

ROLES = ("owner", "app", "retention")


def setup(superuser_url: str, passwords: dict[str, str], database: str = "krpii", superuser_password: str | None = None) -> None:
    extra = {"password": superuser_password} if superuser_password else {}
    with psycopg.connect(superuser_url, autocommit=True, **extra) as conn:
        for role in ROLES:
            name = f"krpii_{role}"
            if not conn.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (name,)).fetchone():
                conn.execute(sql.SQL("CREATE ROLE {}").format(sql.Identifier(name)))
            # 비밀번호 원문이 서버 로그에 남지 않도록 여기서 SCRAM 값으로 바꿔 보낸다
            verifier = conn.pgconn.encrypt_password(passwords[role].encode(), name.encode(), b"scram-sha-256")
            conn.execute(
                sql.SQL("ALTER ROLE {} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD {}").format(
                    sql.Identifier(name), sql.Literal(verifier.decode())
                )
            )
        db = sql.Identifier(database)
        if not conn.execute("SELECT 1 FROM pg_database WHERE datname = %s", (database,)).fetchone():
            conn.execute(sql.SQL("CREATE DATABASE {} OWNER krpii_owner").format(db))
        conn.execute(sql.SQL("REVOKE ALL ON DATABASE {} FROM PUBLIC").format(db))
        conn.execute(sql.SQL("GRANT CONNECT ON DATABASE {} TO krpii_app, krpii_retention").format(db))


def main() -> None:
    url = os.environ.get("KRPII_SUPERUSER_DATABASE_URL")
    if not url:
        sys.exit("KRPII_SUPERUSER_DATABASE_URL이 필요합니다")
    secrets = Path(os.environ.get("KRPII_SECRETS_DIR", "/run/secrets"))
    passwords = {}
    for role in ROLES:
        path = secrets / f"db_{role}_password"
        passwords[role] = path.read_text().strip() if path.is_file() else ""
        if not passwords[role]:
            sys.exit(f"{path}가 없거나 비어 있습니다")
    superuser = secrets / "db_superuser_password"
    setup(url, passwords, superuser_password=superuser.read_text().strip() if superuser.is_file() else None)
    print("krpii 데이터베이스와 계정 준비 완료")


if __name__ == "__main__":
    main()
