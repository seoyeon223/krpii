from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from ..db import write_admin_log
from ..schemas import AnyPassword, Body, Email, NewPassword
from ..security import csrf_token, hash_password, new_session_token, sha256, verify_password
from ..session import AnyUser, Config, Pool, same_origin
from ..throttle import begin_attempt, clear_attempts

router = APIRouter(prefix="/api/auth")


class Login(Body):
    email: Email
    password: AnyPassword


class PasswordChange(Body):
    current_password: AnyPassword
    new_password: NewPassword


def client_ip(request: Request) -> str:
    return (request.client.host if request.client else "unknown")[:64]


def profile(id: UUID, email: str, role: str, team_id: UUID | None, token: str) -> dict:
    return {"id": id, "email": email, "role": role, "team_id": team_id, "csrf_token": csrf_token(token)}


@router.post("/login", dependencies=[Depends(same_origin)])
def login(body: Login, request: Request, response: Response, pool: Pool, settings: Config) -> dict:
    ip = client_ip(request)
    begin_attempt(pool, body.email, ip)
    with pool.connection() as conn:
        user = conn.execute(
            "SELECT id, email, role, team_id, password_hash, disabled_at FROM users WHERE lower(email) = lower(%s)",
            (body.email,),
        ).fetchone()
    # 해시 계산 중에는 DB 연결을 잡고 있지 않는다
    ok = verify_password(user["password_hash"] if user else None, body.password)
    if not ok or user["disabled_at"]:
        if user:
            with pool.connection() as conn:
                write_admin_log(conn, user_id=None, action="auth.login_failed", target_type="user",
                                target_id=user["id"], team_id=user["team_id"])
        # 없는 계정, 틀린 비밀번호, 막힌 계정을 구분해 주지 않는다
        raise HTTPException(401, "이메일 또는 비밀번호가 맞지 않습니다")

    token = new_session_token()
    with pool.connection() as conn:
        clear_attempts(conn, body.email, ip)
        conn.execute("DELETE FROM sessions WHERE user_id = %s AND expires_at <= now()", (user["id"],))
        conn.execute(
            "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (%s, %s, now() + make_interval(hours => %s))",
            (sha256(token), user["id"], settings.session_hours),
        )
        write_admin_log(conn, user_id=user["id"], action="auth.login", target_type="user",
                        target_id=user["id"], team_id=user["team_id"])
    response.set_cookie(settings.cookie_name, token, max_age=settings.session_hours * 3600, path="/",
                        secure=settings.cookie_secure, httponly=True, samesite="strict")
    return profile(user["id"], user["email"], user["role"], user["team_id"], token)


@router.post("/logout", status_code=204)
def logout(user: AnyUser, response: Response, pool: Pool, settings: Config) -> None:
    with pool.connection() as conn:
        conn.execute("DELETE FROM sessions WHERE token_hash = %s", (sha256(user.session_token),))
        write_admin_log(conn, user_id=user.id, action="auth.logout", target_type="user", target_id=user.id, team_id=user.team_id)
    response.delete_cookie(settings.cookie_name, path="/", secure=settings.cookie_secure, httponly=True, samesite="strict")


@router.get("/me")
def me(user: AnyUser) -> dict:
    return profile(user.id, user.email, user.role, user.team_id, user.session_token)


@router.post("/password", status_code=204)
def change_password(body: PasswordChange, user: AnyUser, request: Request, pool: Pool) -> None:
    # 훔친 세션으로 현재 비밀번호를 알아내지 못하게 로그인과 같은 제한을 쓴다
    ip = client_ip(request)
    begin_attempt(pool, user.email, ip)
    with pool.connection() as conn:
        stored = conn.execute("SELECT password_hash FROM users WHERE id = %s", (user.id,)).fetchone()["password_hash"]
    if not verify_password(stored, body.current_password):
        raise HTTPException(400, "현재 비밀번호가 맞지 않습니다")
    new_hash = hash_password(body.new_password)
    with pool.connection() as conn:
        clear_attempts(conn, user.email, ip)
        conn.execute("UPDATE users SET password_hash = %s WHERE id = %s", (new_hash, user.id))
        # 지금 쓰는 세션만 남긴다
        conn.execute("DELETE FROM sessions WHERE user_id = %s AND token_hash <> %s", (user.id, sha256(user.session_token)))
        write_admin_log(conn, user_id=user.id, action="user.password_change", target_type="user",
                        target_id=user.id, team_id=user.team_id)
