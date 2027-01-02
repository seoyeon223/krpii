"""Alembic 실행 환경. 접속 주소는 KRPII_MIGRATION_DATABASE_URL (krpii_owner 계정)로만 받는다."""

import os
from logging.config import fileConfig

from alembic import context
from sqlalchemy import create_engine, make_url, pool

fileConfig(context.config.config_file_name, disable_existing_loggers=False)

if context.is_offline_mode():
    raise SystemExit("offline mode는 지원하지 않습니다")

raw = os.environ.get("KRPII_MIGRATION_DATABASE_URL")
if not raw:
    raise SystemExit("KRPII_MIGRATION_DATABASE_URL이 필요합니다")
engine = create_engine(make_url(raw).set(drivername="postgresql+psycopg"), poolclass=pool.NullPool)

with engine.connect() as connection:
    context.configure(connection=connection, transaction_per_migration=True)
    with context.begin_transaction():
        context.run_migrations()
