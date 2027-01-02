"""관리자 서비스.

  KRPII_DATABASE_URL=... uv run uvicorn --factory app.main:create_app
"""

import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.exception_handlers import http_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.routing import iter_route_contexts
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException

from . import pages
from .config import Settings, load_settings
from .db import check_role, create_pool
from .routes import auth, keys, logs, policies, summary, teams, users
from .routes import settings as settings_routes
from .pii_types import ALL_TYPES
from .schemas import invalid_request, safe_path

STATIC = Path(__file__).parent / "static"
# 스크립트와 스타일은 이 서버의 파일만. 팀 이름 등에 태그가 섞여 들어가도 실행되지 않는다
CSP = ("default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; "
       "form-action 'self'; base-uri 'none'; frame-ancestors 'none'")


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
        response.headers["Cache-Control"] = "no-cache" if request.url.path.startswith("/static/") else "no-store"
        response.headers["Content-Security-Policy"] = CSP
        response.headers["Referrer-Policy"] = "same-origin"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    # API는 JSON으로, 화면은 HTML로 답한다
    @app.exception_handler(HTTPException)
    async def http_error(request: Request, exc: HTTPException):
        return await http_exception_handler(request, exc) if is_api(request) else pages.http_error(request, exc)

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, exc: RequestValidationError):
        return await invalid_request(request, exc) if is_api(request) else pages.validation_error(request, exc)

    @app.get("/health")
    def health() -> dict:
        return {"ok": True}

    for module in (auth, teams, policies, keys, users, logs, settings_routes, summary, pages):
        app.include_router(module.router)
    app.mount("/static", StaticFiles(directory=STATIC))
    hide_paths(app)
    return app


def hide_paths(app: FastAPI) -> None:
    """uvicorn 접속 로그의 경로를 safe_path로 바꾼다."""
    words = {p for r in iter_route_contexts(app.routes) for p in r.path.split("/")}
    known = frozenset(words | {f.name for f in STATIC.iterdir()} | set(ALL_TYPES))

    def clean(record: logging.LogRecord) -> bool:
        if isinstance(record.args, tuple) and len(record.args) == 5:
            client, method, path, *rest = record.args
            record.args = (client, method, safe_path(str(path), known), *rest)
        return True

    logging.getLogger("uvicorn.access").addFilter(clean)


def is_api(request: Request) -> bool:
    return request.url.path.startswith(("/api/", "/internal/"))
