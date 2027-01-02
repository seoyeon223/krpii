from typing import Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException
from psycopg import Connection
from psycopg.errors import UniqueViolation

from ..db import write_admin_log
from ..schemas import Body, Name
from ..session import Admin, AnyUser, Pool, User

router = APIRouter(prefix="/api/teams")
COLUMNS = "id, name, status, created_at"


class TeamCreate(Body):
    name: Name


class TeamUpdate(Body):
    name: Name | None = None
    status: Literal["active", "archived"] | None = None


@router.get("")
def list_teams(user: AnyUser, pool: Pool) -> list[dict]:
    with pool.connection() as conn:
        return conn.execute(
            f"SELECT {COLUMNS} FROM teams WHERE %(s)s::uuid IS NULL OR id = %(s)s ORDER BY lower(name)", {"s": user.scope}
        ).fetchall()


def find_team(conn: Connection, user: User, team_id: UUID, *, lock: bool = False) -> dict:
    """볼 수 있는 팀이 아니면 404. 다른 팀이어도 같은 답이라 있는지 없는지 알 수 없다."""
    team = conn.execute(
        f"SELECT {COLUMNS} FROM teams WHERE id = %(id)s AND (%(s)s::uuid IS NULL OR id = %(s)s)" + (" FOR UPDATE" if lock else ""),
        {"id": team_id, "s": user.scope},
    ).fetchone()
    if not team:
        raise HTTPException(404, "팀이 없습니다")
    return team


@router.get("/{team_id}")
def get_team(team_id: UUID, user: AnyUser, pool: Pool) -> dict:
    with pool.connection() as conn:
        return find_team(conn, user, team_id)


@router.post("", status_code=201)
def create_team(body: TeamCreate, user: Admin, pool: Pool) -> dict:
    try:
        with pool.connection() as conn:
            team = conn.execute(f"INSERT INTO teams (name) VALUES (%s) RETURNING {COLUMNS}", (body.name,)).fetchone()
            write_admin_log(conn, user_id=user.id, action="team.create", target_type="team", target_id=team["id"],
                            team_id=team["id"], after={"name": team["name"]})
            return team
    except UniqueViolation:
        raise HTTPException(409, "같은 이름의 팀이 있습니다") from None


@router.patch("/{team_id}")
def update_team(team_id: UUID, body: TeamUpdate, user: Admin, pool: Pool) -> dict:
    changes = body.model_dump(exclude_none=True)
    try:
        with pool.connection() as conn:
            old = find_team(conn, user, team_id, lock=True)
            changes = {k: v for k, v in changes.items() if old[k] != v}
            if not changes:
                return old
            new = {**old, **changes}
            team = conn.execute(f"UPDATE teams SET name = %s, status = %s WHERE id = %s RETURNING {COLUMNS}",
                                (new["name"], new["status"], team_id)).fetchone()
            write_admin_log(conn, user_id=user.id, action="team.update", target_type="team", target_id=team_id,
                            team_id=team_id, before={k: old[k] for k in changes}, after=changes)
            return team
    except UniqueViolation:
        raise HTTPException(409, "같은 이름의 팀이 있습니다") from None
