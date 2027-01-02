from typing import Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException

from ..db import write_admin_log
from ..pii_types import ALL_TYPES, DEFAULT_ACTION, FAST_TYPES, PiiType
from ..schemas import Body
from ..session import AnyUser, Manager, Pool
from .teams import find_team

router = APIRouter(prefix="/api/teams/{team_id}/policies")


class PolicyUpdate(Body):
    action: Literal["allow", "mask", "block"]
    # 화면에서 본 버전. 그사이 다른 사람이 바꿨으면 409
    version: int | None = None


def view(pii_type: str, row: dict | None) -> dict:
    return {
        "pii_type": pii_type,
        "action": row["action"] if row else DEFAULT_ACTION,
        "version": row["version"] if row else 0,  # 0: 정한 적 없음 (기본값)
        "updated_at": row["updated_at"] if row else None,
        "needs_balanced": pii_type not in FAST_TYPES,
    }


@router.get("")
def list_policies(team_id: UUID, user: AnyUser, pool: Pool) -> list[dict]:
    with pool.connection() as conn:
        find_team(conn, user, team_id)
        rows = {r["pii_type"]: r for r in conn.execute("SELECT * FROM policies WHERE team_id = %s", (team_id,))}
    return [view(t, rows.get(t)) for t in ALL_TYPES]


@router.put("/{pii_type}")
def set_policy(team_id: UUID, pii_type: PiiType, body: PolicyUpdate, user: Manager, pool: Pool) -> dict:
    with pool.connection() as conn:
        find_team(conn, user, team_id, lock=True)  # 같은 팀의 정책 변경은 하나씩
        old = conn.execute("SELECT * FROM policies WHERE team_id = %s AND pii_type = %s", (team_id, pii_type)).fetchone()
        before = view(pii_type, old)
        if body.version is not None and body.version != before["version"]:
            raise HTTPException(409, "다른 사람이 먼저 바꿨습니다. 새로 고친 뒤 다시 시도하세요")
        if old and old["action"] == body.action:
            return before
        new = conn.execute(
            "INSERT INTO policies (team_id, pii_type, action, updated_by) VALUES (%s, %s, %s, %s) "
            "ON CONFLICT (team_id, pii_type) DO UPDATE SET action = excluded.action, updated_by = excluded.updated_by "
            "RETURNING *",
            (team_id, pii_type, body.action, user.id),
        ).fetchone()
        write_admin_log(conn, user_id=user.id, action="policy.update", target_type="policy", target_id=pii_type,
                        team_id=team_id, before={"action": before["action"]}, after={"action": body.action})
    return view(pii_type, new)
