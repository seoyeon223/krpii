"""Alembic 실행 환경. 접속 주소는 KRPII_MIGRATION_DATABASE_URL (krpii_owner 계정)로만 받는다.

주소에 비밀번호가 없으면 시크릿 파일 db_owner_password를 쓴다."""

import os
from logging.config import fileConfig
from pathlib import Path

from alembic import context
from sqlalchemy import create_engine, make_url, pool

fileConfig(context.config.config_file_name, disable_existing_loggers=False)

if context.is_offline_mode():
    raise SystemExit("offline mode는 지원하지 않습니다")

raw = os.environ.get("KRPII_MIGRATION_DATABASE_URL")
if not raw:
    raise SystemExit("KRPII_MIGRATION_DATABASE_URL이 필요합니다")
url = make_url(raw).set(drivername="postgresql+psycopg")
secret = Path(os.environ.get("KRPII_SECRETS_DIR", "/run/secrets")) / "db_owner_password"
if url.password is None and secret.is_file():
    url = url.set(password=secret.read_text().strip())
engine = create_engine(url, poolclass=pool.NullPool)

with engine.connect() as connection:
    context.configure(connection=connection, transaction_per_migration=True)
    with context.begin_transaction():
        context.run_migrations()
