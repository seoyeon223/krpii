"""DB 연결. `with pool.connection() as conn:` 블록이 트랜잭션 하나다 (예외가 나면 되돌린다)."""

from psycopg import Connection
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool

from .config import Settings


def create_pool(settings: Settings) -> ConnectionPool:
    kwargs: dict = {"row_factory": dict_row}
    if settings.database_password:
        kwargs["password"] = settings.database_password
    return ConnectionPool(settings.database_url, kwargs=kwargs, min_size=1, max_size=10, timeout=10, open=False)


def check_role(conn: Connection) -> None:
    """기록을 고칠 수 있는 계정(주인, 슈퍼유저)으로는 시작하지 않는다."""
    row = conn.execute(
        "SELECT current_user AS name, bool_or(has_table_privilege(t, 'UPDATE, DELETE, TRUNCATE')) AS can_change "
        "FROM unnest(ARRAY['request_logs', 'admin_logs']) t"
    ).fetchone()
    if row["can_change"]:
        raise RuntimeError(f"DB 계정 {row['name']}은 기록을 고칠 수 있습니다. krpii_app 계정을 쓰세요")


def write_admin_log(
    conn: Connection, *, user_id, action: str, target_type: str, target_id=None, team_id=None,
    before: dict | None = None, after: dict | None = None,
) -> None:
    """변경과 같은 트랜잭션에서 부른다. 기록에 실패하면 변경도 되돌아간다."""
    conn.execute(
        "INSERT INTO admin_logs (user_id, team_id, action, target_type, target_id, before, after) "
        "VALUES (%s, %s, %s, %s, %s, %s, %s)",
        (user_id, team_id, action, target_type, None if target_id is None else str(target_id),
         None if before is None else Jsonb(before), None if after is None else Jsonb(after)),
    )
