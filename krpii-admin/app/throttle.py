"""비밀번호 시도 제한. DB에 세므로 재시작하거나 프로세스를 여러 개 띄워도 유지된다."""

from fastapi import HTTPException
from psycopg_pool import ConnectionPool

from .security import sha256

WINDOW_MINUTES = 15
PER_EMAIL_AND_IP = 5
# 한 곳에서 여러 계정을 훑는 경우
PER_IP = 30
# 여러 곳에서 한 계정을 노리는 경우. 남의 계정을 쉽게 잠글 수 없도록 넉넉히 둔다
PER_EMAIL = 50


def begin_attempt(pool: ConnectionPool, email: str, ip: str) -> None:
    """비밀번호를 확인하기 **전에** 시도를 기록하고 센다. 확인한 뒤에 세면 동시에 보낸 요청이 모두 통과한다."""
    email_hash = sha256(email.lower())
    with pool.connection() as conn:
        conn.execute("DELETE FROM login_attempts WHERE attempted_at < now() - make_interval(mins => %s)", (WINDOW_MINUTES,))
        attempt = conn.execute(
            "INSERT INTO login_attempts (email_hash, ip) VALUES (%s, %s) RETURNING id", (email_hash, ip)
        ).fetchone()["id"]
    with pool.connection() as conn:  # 먼저 커밋해야 동시에 온 요청이 서로를 센다
        n = conn.execute(
            "SELECT count(*) FILTER (WHERE email_hash = %(e)s AND ip = %(ip)s) AS both, "
            "count(*) FILTER (WHERE ip = %(ip)s) AS ip, count(*) FILTER (WHERE email_hash = %(e)s) AS email "
            "FROM login_attempts WHERE (email_hash = %(e)s OR ip = %(ip)s) "
            "AND attempted_at >= now() - make_interval(mins => %(w)s)",
            {"e": email_hash, "ip": ip, "w": WINDOW_MINUTES},
        ).fetchone()
        blocked = n["both"] > PER_EMAIL_AND_IP or n["ip"] > PER_IP or n["email"] > PER_EMAIL
        if blocked:
            # 막힌 시도는 세지 않는다. 세면 계속 시도하는 동안 영원히 풀리지 않는다
            conn.execute("DELETE FROM login_attempts WHERE id = %s", (attempt,))
    if blocked:
        raise HTTPException(429, "시도가 너무 많습니다. 잠시 후 다시 시도하세요", {"Retry-After": str(WINDOW_MINUTES * 60)})


def clear_attempts(conn, email: str, ip: str) -> None:
    conn.execute("DELETE FROM login_attempts WHERE email_hash = %s AND ip = %s", (sha256(email.lower()), ip))
