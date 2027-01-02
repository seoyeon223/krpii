from typing import Annotated

from fastapi import APIRouter
from pydantic import Field

from ..db import write_admin_log
from ..schemas import Body
from ..session import Admin, AnyUser, Pool

router = APIRouter(prefix="/api/settings")


class SettingsUpdate(Body):
    # DB 제약과 같다. 하한은 기간을 줄여 기록을 바로 지우는 일을 막는다
    retention_days: Annotated[int, Field(ge=30, le=3650)]


@router.get("")
def get_settings(_: AnyUser, pool: Pool) -> dict:
    with pool.connection() as conn:
        return conn.execute("SELECT retention_days FROM settings").fetchone()


@router.patch("")
def update_settings(body: SettingsUpdate, user: Admin, pool: Pool) -> dict:
    """줄이면 다음 삭제 작업(app/retention.py) 때 그만큼 지워진다."""
    with pool.connection() as conn:
        old = conn.execute("SELECT retention_days FROM settings FOR UPDATE").fetchone()
        new = body.model_dump()
        if old != new:
            conn.execute("UPDATE settings SET retention_days = %s", (body.retention_days,))
            write_admin_log(conn, user_id=user.id, action="settings.update", target_type="settings", before=old, after=new)
        return new
