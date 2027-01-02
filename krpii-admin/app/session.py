"""로그인 세션 확인과 역할 검사. 모든 API는 require()로 허용할 역할을 적는다."""

import hmac
from dataclasses import dataclass
from typing import Annotated, Literal
from uuid import UUID

from fastapi import Depends, HTTPException, Request
from psycopg_pool import ConnectionPool

from .config import Settings
from .security import csrf_token, sha256

Role = Literal["admin", "team_manager", "auditor"]
SAFE_METHODS = ("GET", "HEAD", "OPTIONS")


@dataclass(frozen=True)
class User:
    id: UUID
    email: str
    role: Role
    team_id: UUID | None
    session_token: str

    @property
    def scope(self) -> UUID | None:
        """볼 수 있는 팀. None은 전체. DB 제약이 팀 관리자에게 팀이 있음을 보장하지만 여기서도 확인한다."""
        if self.role == "team_manager":
            if self.team_id is None:
                raise HTTPException(403, "소속 팀이 없습니다")
            return self.team_id
        return None


def get_pool(request: Request) -> ConnectionPool:
    return request.app.state.pool


def get_settings(request: Request) -> Settings:
    return request.app.state.settings


Pool = Annotated[ConnectionPool, Depends(get_pool)]
Config = Annotated[Settings, Depends(get_settings)]


def same_origin(request: Request) -> None:
    """다른 사이트가 보낸 요청을 막는다. 세션이 없는 로그인에도 쓴다. 브라우저가 아니면 헤더가 없다."""
    if request.headers.get("sec-fetch-site", "same-origin") not in ("same-origin", "none"):
        raise HTTPException(403, "다른 사이트에서 보낸 요청입니다")


def current_user(request: Request, pool: Pool, settings: Config) -> User:
    token = request.cookies.get(settings.cookie_name)
    row = None
    if token:
        # 역할과 팀을 매번 새로 읽는다. 바뀌거나 막힌 계정은 다음 요청부터 바로 적용된다
        with pool.connection() as conn:
            row = conn.execute(
                "SELECT u.id, u.email, u.role, u.team_id FROM sessions s JOIN users u ON u.id = s.user_id "
                "WHERE s.token_hash = %s AND s.expires_at > now() AND u.disabled_at IS NULL",
                (sha256(token),),
            ).fetchone()
    if not row:
        raise HTTPException(401, "로그인이 필요합니다")
    if request.method not in SAFE_METHODS:
        same_origin(request)
        sent = request.headers.get("x-csrf-token", "")
        if not hmac.compare_digest(sent.encode(), csrf_token(token).encode()):
            raise HTTPException(403, "CSRF 토큰이 맞지 않습니다")
    return User(**row, session_token=token)


def require(*roles: Role):
    def check(user: Annotated[User, Depends(current_user)]) -> User:
        if user.role not in roles:
            raise HTTPException(403, "권한이 없습니다")
        return user

    return Depends(check)


AnyUser = Annotated[User, require("admin", "team_manager", "auditor")]
Admin = Annotated[User, require("admin")]
# 팀 관리자는 자기 팀만. 팀은 routes/teams.py find_team이 확인한다
Manager = Annotated[User, require("admin", "team_manager")]
