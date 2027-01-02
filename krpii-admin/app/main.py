"""관리자 서비스.

  KRPII_DATABASE_URL=... uv run uvicorn --factory app.main:create_app
"""

from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from .config import Settings, load_settings
from .db import check_role, create_pool
from .routes import auth, keys, policies, teams, users


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or load_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        with create_pool(settings) as pool:
            pool.wait(timeout=30)
            with pool.connection() as conn:
                check_role(conn)
            app.state.pool = pool
            yield

    # API 목록을 로그인 없이 보여주지 않는다
    app = FastAPI(title="KrPII Admin", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.settings = settings

    @app.middleware("http")
    async def headers(request: Request, call_next):
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    @app.exception_handler(RequestValidationError)
    async def invalid(_: Request, exc: RequestValidationError):
        # 기본 응답은 입력값을 그대로 돌려준다 (비밀번호 포함). 위치와 이유만 남긴다
        return JSONResponse({"detail": [{"loc": e["loc"], "msg": e["msg"]} for e in exc.errors()]}, 422)

    @app.get("/health")
    def health() -> dict:
        return {"ok": True}

    for module in (auth, teams, policies, keys, users):
        app.include_router(module.router)
    return app
