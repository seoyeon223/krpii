"""관리자 서비스.

  KRPII_DATABASE_URL=... uv run uvicorn --factory app.main:create_app
"""

import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError

from .config import Settings, load_settings
from .db import check_role, create_pool
from .routes import auth, keys, logs, policies, teams, users
from .routes import settings as settings_routes
from .schemas import hide_query, invalid_request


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

    app.add_exception_handler(RequestValidationError, invalid_request)
    logging.getLogger("uvicorn.access").addFilter(hide_query)

    @app.get("/health")
    def health() -> dict:
        return {"ok": True}

    for module in (auth, teams, policies, keys, users, logs, settings_routes):
        app.include_router(module.router)
    return app
