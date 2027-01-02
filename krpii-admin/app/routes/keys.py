import secrets
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException

from ..db import write_admin_log
from ..schemas import Body, Name
from ..security import sha256
from ..session import AnyUser, Manager, Pool
from .teams import find_team

router = APIRouter(prefix="/api/teams/{team_id}/keys")
# key_hash는 내보내지 않는다
COLUMNS = "id, name, upstream, detection_mode, created_at, last_used_at, revoked_at"


class KeyCreate(Body):
    name: Name
    upstream: Literal["openai", "anthropic", "gemini"]
    detection_mode: Literal["fast", "balanced"] = "fast"


@router.get("")
def list_keys(team_id: UUID, user: AnyUser, pool: Pool) -> list[dict]:
    with pool.connection() as conn:
        find_team(conn, user, team_id)
        return conn.execute(
            f"SELECT {COLUMNS} FROM virtual_keys WHERE team_id = %s ORDER BY created_at DESC, id", (team_id,)).fetchall()


@router.post("", status_code=201)
def create_key(team_id: UUID, body: KeyCreate, user: Manager, pool: Pool) -> dict:
    """원본 키(key)는 이 응답에만 있다. 게이트웨이에는 다음 동기화(기본 10초) 때 반영된다."""
    key = f"kp_{secrets.token_hex(16)}"
    with pool.connection() as conn:
        if find_team(conn, user, team_id, lock=True)["status"] != "active":
            raise HTTPException(409, "보관된 팀에는 키를 발급할 수 없습니다")
        row = conn.execute(
            "INSERT INTO virtual_keys (id, key_hash, team_id, name, upstream, detection_mode, created_by) "
            f"VALUES (%s, %s, %s, %s, %s, %s, %s) RETURNING {COLUMNS}",
            (f"vk_{secrets.token_hex(16)}", sha256(key), team_id, body.name, body.upstream, body.detection_mode, user.id),
        ).fetchone()
        write_admin_log(conn, user_id=user.id, action="key.create", target_type="virtual_key", target_id=row["id"],
                        team_id=team_id, after=body.model_dump())
    return {**row, "key": key}


@router.post("/{key_id}/revoke")
def revoke_key(team_id: UUID, key_id: str, user: Manager, pool: Pool) -> dict:
    """되돌릴 수 없다. 다시 쓰려면 새로 발급한다."""
    with pool.connection() as conn:
        find_team(conn, user, team_id)
        row = conn.execute(
            f"UPDATE virtual_keys SET revoked_at = now() WHERE id = %s AND team_id = %s AND revoked_at IS NULL RETURNING {COLUMNS}",
            (key_id, team_id),
        ).fetchone()
        if row:
            write_admin_log(conn, user_id=user.id, action="key.revoke", target_type="virtual_key", target_id=key_id,
                            team_id=team_id, before={"revoked": False}, after={"revoked": True})
            return row
        row = conn.execute(f"SELECT {COLUMNS} FROM virtual_keys WHERE id = %s AND team_id = %s", (key_id, team_id)).fetchone()
    if not row:
        raise HTTPException(404, "키가 없습니다")
    return row
