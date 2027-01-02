from uuid import UUID

from fastapi import APIRouter, HTTPException
from psycopg import Connection
from psycopg.errors import ForeignKeyViolation, UniqueViolation

from ..db import write_admin_log
from ..schemas import Body, Email, NewPassword
from ..security import hash_password
from ..session import Admin, AnyUser, Pool, Role

router = APIRouter(prefix="/api/users")
COLUMNS = "id, email, role, team_id, created_at, disabled_at"


class UserCreate(Body):
    email: Email
    password: NewPassword
    role: Role
    team_id: UUID | None = None


class UserUpdate(Body):
    role: Role | None = None
    team_id: UUID | None = None
    disabled: bool | None = None
    password: NewPassword | None = None


def check_team(role: str, team_id: UUID | None) -> None:
    if (role == "team_manager") != (team_id is not None):
        raise HTTPException(422, "팀 관리자는 팀이 필요하고, 다른 역할은 팀을 가질 수 없습니다")


def public(user: dict) -> dict:
    """기록에 남길 값. 비밀번호 해시는 넣지 않는다."""
    return {"email": user["email"], "role": user["role"], "team_id": user["team_id"] and str(user["team_id"]),
            "disabled": user["disabled_at"] is not None}


def insert_user(conn: Connection, *, actor: UUID | None, email: str, password_hash: str, role: str, team_id: UUID | None) -> dict:
    user = conn.execute(
        f"INSERT INTO users (email, password_hash, role, team_id) VALUES (%s, %s, %s, %s) RETURNING {COLUMNS}",
        (email, password_hash, role, team_id),
    ).fetchone()
    write_admin_log(conn, user_id=actor, action="user.create", target_type="user", target_id=user["id"],
                    team_id=team_id, after=public(user))
    return user


@router.get("")
def list_users(user: AnyUser, pool: Pool) -> list[dict]:
    with pool.connection() as conn:
        return conn.execute(
            f"SELECT {COLUMNS} FROM users WHERE %(s)s::uuid IS NULL OR team_id = %(s)s ORDER BY lower(email)", {"s": user.scope}
        ).fetchall()


@router.post("", status_code=201)
def create_user(body: UserCreate, user: Admin, pool: Pool) -> dict:
    check_team(body.role, body.team_id)
    password_hash = hash_password(body.password)
    try:
        with pool.connection() as conn:
            return insert_user(conn, actor=user.id, email=body.email, password_hash=password_hash,
                               role=body.role, team_id=body.team_id)
    except UniqueViolation:
        raise HTTPException(409, "같은 이메일의 사용자가 있습니다") from None
    except ForeignKeyViolation:
        raise HTTPException(422, "팀이 없습니다") from None


@router.patch("/{user_id}")
def update_user(user_id: UUID, body: UserUpdate, user: Admin, pool: Pool) -> dict:
    if body.password is not None and user_id == user.id:
        # 세션만 훔친 사람이 비밀번호까지 바꾸지 못하게 한다
        raise HTTPException(400, "자기 비밀번호는 /api/auth/password에서 현재 비밀번호와 함께 바꾸세요")
    password_hash = hash_password(body.password) if body.password is not None else None
    try:
        with pool.connection() as conn:
            # 활성 관리자를 같은 순서로 잠근다. 두 관리자가 동시에 서로를 막아 아무도 남지 않는 일을 피한다
            admins = conn.execute(
                "SELECT id FROM users WHERE role = 'admin' AND disabled_at IS NULL ORDER BY id FOR UPDATE").fetchall()
            if user.id not in [a["id"] for a in admins]:
                raise HTTPException(403, "권한이 없습니다")
            old = conn.execute(f"SELECT {COLUMNS} FROM users WHERE id = %s FOR UPDATE", (user_id,)).fetchone()
            if not old:
                raise HTTPException(404, "사용자가 없습니다")
            role = body.role or old["role"]
            # team_id를 보내지 않으면 그대로 둔다. 팀 관리자가 아니게 되면 팀을 뺀다
            team_id = body.team_id if "team_id" in body.model_fields_set else old["team_id"] if role == "team_manager" else None
            check_team(role, team_id)
            disabled = old["disabled_at"] is not None if body.disabled is None else body.disabled
            if (role != "admin" or disabled) and [a["id"] for a in admins] == [user_id]:
                raise HTTPException(409, "마지막 관리자는 막거나 역할을 바꿀 수 없습니다")
            new = conn.execute(
                "UPDATE users SET role = %s, team_id = %s, password_hash = coalesce(%s, password_hash), "
                f"disabled_at = CASE WHEN %s THEN coalesce(disabled_at, now()) END WHERE id = %s RETURNING {COLUMNS}",
                (role, team_id, password_hash, disabled, user_id),
            ).fetchone()
            if disabled or password_hash:
                conn.execute("DELETE FROM sessions WHERE user_id = %s", (user_id,))
            before, after = public(old), public(new)
            # 팀을 옮기면 떠난 팀과 새 팀 모두의 기록에 남긴다
            for team in dict.fromkeys([old["team_id"], new["team_id"]]):
                if before != after:
                    write_admin_log(conn, user_id=user.id, action="user.update", target_type="user", target_id=user_id,
                                    team_id=team, before=before, after=after)
            if password_hash:
                write_admin_log(conn, user_id=user.id, action="user.password_reset", target_type="user",
                                target_id=user_id, team_id=new["team_id"])
            return new
    except ForeignKeyViolation:
        raise HTTPException(422, "팀이 없습니다") from None
