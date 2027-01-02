"""보존 기간이 지난 기록을 지운다. 관리자 서비스와 다른 DB 계정(krpii_retention)을 쓴다.

  uv run python -m app.retention              한 번 실행 (cron 등)
  uv run python -m app.retention --every 24   24시간마다 계속

기간은 DB 설정(settings.retention_days)을 따른다. 이 작업은 기간을 정하거나 기록을 읽을 수 없다.
"""

import argparse
import os
import time
from pathlib import Path

import psycopg

RETRY_SECONDS = 300


def purge(url: str, password: str | None) -> tuple[int, int]:
    with psycopg.connect(url, connect_timeout=10, **({"password": password} if password else {})) as conn:
        return conn.execute("SELECT request_logs_deleted, admin_logs_deleted FROM purge_expired_logs()").fetchone()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--every", type=float, metavar="HOURS")
    every = parser.parse_args().every
    if every is not None and not 0 < every <= 168:
        parser.error("--every는 0보다 크고 168 이하")
    url = os.environ.get("KRPII_RETENTION_DATABASE_URL", "postgresql://krpii_retention@127.0.0.1/krpii")
    secret = Path(os.environ.get("KRPII_SECRETS_DIR", "/run/secrets")) / "db_retention_password"
    password = secret.read_text().strip() if secret.is_file() else None
    while True:
        try:
            requests, changes = purge(url, password)
            print(f"보존 기간이 지난 기록 삭제: 요청 {requests}건, 변경 {changes}건", flush=True)
            wait = None if every is None else every * 3600
        except psycopg.Error as e:
            # 한 번 실행일 때는 실패를 알려야 하고, 계속 돌 때는 DB가 돌아오면 이어간다
            if every is None:
                raise SystemExit(f"삭제 실패: {type(e).__name__}") from e
            print(f"삭제 실패, {RETRY_SECONDS}초 뒤 다시 시도: {type(e).__name__}", flush=True)
            wait = RETRY_SECONDS
        if wait is None:
            return
        time.sleep(wait)


if __name__ == "__main__":
    main()
