"""게이트웨이만 쓰는 내부 API. 관리자 화면과 다른 프로세스, 다른 포트로 띄우고 외부에 열지 않는다.

  uv run uvicorn --factory app.internal:create_app --port 8001
"""

import hashlib
import hmac
import json
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any

from fastapi import Body, Depends, FastAPI, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError

from .config import Settings, load_settings
from .db import check_role, create_pool
from .ingest import store
from .schemas import invalid_request
from .session import Pool

# 문장 하나로 읽어야 키와 정책이 같은 시점의 것이다. 나눠 읽으면 방금 만든 팀의 키가 차단 정책 없이 나갈 수 있다
CONFIG_SQL = """
SELECT json_build_object(
  'keys', (SELECT coalesce(json_agg(json_build_object(
             'id', k.id, 'key_hash', k.key_hash, 'team_id', k.team_id, 'upstream', k.upstream,
             'detection_mode', k.detection_mode, 'ner_fail_open', k.ner_fail_open) ORDER BY k.id), '[]')
           FROM virtual_keys k JOIN teams t ON t.id = k.team_id
           WHERE k.revoked_at IS NULL AND t.status = 'active'),
  'policies', (SELECT coalesce(json_object_agg(t.id, (
                 SELECT coalesce(json_object_agg(p.pii_type, p.action ORDER BY p.pii_type), '{}')
                 FROM policies p WHERE p.team_id = t.id) ORDER BY t.id), '{}')
               FROM teams t WHERE t.status = 'active')) AS config
"""


def load_service_key() -> str:
    path = Path(os.environ.get("KRPII_SECRETS_DIR", "/run/secrets")) / "internal_service_key"
    key = path.read_text().strip() if path.is_file() else ""
    if len(key) < 32:
        raise SystemExit(f"{path}가 없거나 32자보다 짧습니다")
    return key


def create_app(settings: Settings | None = None, service_key: str | None = None) -> FastAPI:
    settings = settings or load_settings()
    expected = f"Bearer {service_key or load_service_key()}".encode()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        with create_pool(settings) as pool:
            pool.wait(timeout=30)
            with pool.connection() as conn:
                check_role(conn)
            app.state.pool = pool
            yield

    def service_only(request: Request) -> None:
        if not hmac.compare_digest(request.headers.get("authorization", "").encode(), expected):
            raise HTTPException(401, "서비스 키가 필요합니다")

    app = FastAPI(title="KrPII Admin (internal)", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.add_exception_handler(RequestValidationError, invalid_request)

    @app.get("/health")
    def health() -> dict:
        return {"ok": True}

    @app.get("/internal/config", dependencies=[Depends(service_only)])
    def config(request: Request, pool: Pool) -> Response:
        """유효한 키와 팀 정책 전부. 폐기한 키와 보관된 팀은 빠진다."""
        with pool.connection() as conn:
            body = json.dumps(conn.execute(CONFIG_SQL).fetchone()["config"], sort_keys=True).encode()
        headers = {"ETag": f'"{hashlib.sha256(body).hexdigest()}"', "Cache-Control": "no-store"}
        if request.headers.get("if-none-match") == headers["ETag"]:
            return Response(status_code=304, headers=headers)
        return Response(body, media_type="application/json", headers=headers)

    @app.post("/internal/request-logs", dependencies=[Depends(service_only)])
    def request_logs(rows: Annotated[list[Any], Body(max_length=1000)], pool: Pool) -> dict:
        """요청 기록 묶음. 이 응답을 받은 뒤에 게이트웨이가 자기 사본을 지운다. rejected는 거부한 위치."""
        with pool.connection() as conn:
            rejected = store(conn, rows)
        return {"rejected": rejected}

    return app
