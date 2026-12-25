"""
KrPII NER Service — FastAPI.

엔드포인트:
  GET  /health         헬스 체크 (모델 로드 상태)
  POST /detect         단일 텍스트 NER
  POST /detect/batch   배치 (최대 32건, 1인 운영에선 사용 빈도 낮음)

인증:
  X-API-Key 헤더 — Gateway 환경변수 NER_API_KEY와 일치해야 함.
  Gateway만 호출 — 외부 노출 금지.

로그 정책:
  - 요청 본문(원문 텍스트)과 탐지 결과(matched_text)는 어떤 로그에도 남기지 않는다.
  - uvicorn 접근 로그는 Dockerfile에서 --no-access-log 로 끈다.
  - 예외 로그는 스택 트레이스만 남기며, 원문을 메시지에 넣지 않는다.

성능 (benchmark/ 실측, 로컬 CPU 프로세스 내 추론, 평균 61자 문서):
  - p50 ~10ms, p95 ~20ms (네트워크 왕복 제외)
  - 동시 처리: uvicorn workers 1~2개 (메모리 제약)
"""

import hmac
import logging
import os
import time
from contextlib import asynccontextmanager
from typing import Annotated

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from .domain_rules import detect_domain_patterns
from .ner import NerModel

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s - %(message)s",
)
logger = logging.getLogger(__name__)


# ─────────────────────────────────────────────────
# 요청/응답 스키마
# ─────────────────────────────────────────────────

class DetectRequest(BaseModel):
    text: str = Field(..., max_length=100_000)
    include_domain: bool = Field(default=True, description="의료/금융 도메인 룰 포함 여부")


class MatchOut(BaseModel):
    entity_type: str
    start: int
    end: int
    matched_text: str
    confidence: float
    source: str  # "ner" | "domain"


class DetectResponse(BaseModel):
    matches: list[MatchOut]
    elapsed_ms: int


# ─────────────────────────────────────────────────
# Lifespan — 모델은 시작 시 1회만 로드
# ─────────────────────────────────────────────────

@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("Warming up NER model...")
    t0 = time.perf_counter()
    NerModel.get()  # 첫 호출에서 로드
    # 워밍업 추론 (첫 실제 요청 지연 방지)
    NerModel.get().detect("홍길동님은 서울특별시 강남구 거주합니다.")
    logger.info("Model ready in %.2fs", time.perf_counter() - t0)
    yield


app = FastAPI(
    title="KrPII NER Service",
    version="0.2.0",
    lifespan=lifespan,
    # API 문서 비공개 (운영시 None으로 설정 권장)
    docs_url=None if os.environ.get("ENV") == "production" else "/docs",
    redoc_url=None,
)


# ─────────────────────────────────────────────────
# 미들웨어: API 키 인증
# ─────────────────────────────────────────────────

API_KEY = os.environ.get("NER_API_KEY", "")
if not API_KEY:
    logger.warning("NER_API_KEY not set — service is OPEN. Set this in production!")


@app.middleware("http")
async def auth_middleware(request: Request, call_next):
    # health 와 docs 는 인증 면제
    if request.url.path in ("/health", "/docs", "/openapi.json"):
        return await call_next(request)
    if API_KEY:
        provided = request.headers.get("x-api-key", "")
        # 상수 시간 비교 (타이밍으로 키를 한 글자씩 추측하는 공격 방지)
        if not hmac.compare_digest(provided.encode(), API_KEY.encode()):
            return JSONResponse(
                status_code=401,
                content={"error": "invalid api key"},
            )
    return await call_next(request)


# ─────────────────────────────────────────────────
# 엔드포인트
# ─────────────────────────────────────────────────

@app.get("/health")
async def health() -> dict:
    try:
        # 모델이 로드됐는지만 확인 (실제 추론은 안 함)
        _ = NerModel.get().pipe
        return {"ok": True, "model_loaded": True}
    except Exception as e:
        return JSONResponse(status_code=503, content={"ok": False, "error": str(e)})


@app.post("/detect", response_model=DetectResponse)
async def detect(req: DetectRequest) -> DetectResponse:
    t0 = time.perf_counter()

    matches: list[MatchOut] = []

    # ─ Stage 2a: NER 모델 ─
    try:
        ner_results = NerModel.get().detect(req.text)
        for e in ner_results:
            matches.append(
                MatchOut(
                    entity_type=e.entity_type,
                    start=e.start,
                    end=e.end,
                    matched_text=e.text,
                    confidence=round(e.confidence, 4),
                    source="ner",
                )
            )
    except Exception:
        # 모델이 실패했는데 도메인 룰 결과만 200으로 돌려주면, 게이트웨이는 이름·주소가 없는 정상 결과로
        # 받아들이고 마스킹 없이 업스트림에 보낸다. 실패를 503으로 알려서 게이트웨이가 요청을 막게 한다
        # (게이트웨이 기본 동작: fail-closed, krpii-gateway/src/lib/detection.ts).
        logger.exception("NER detection failed")
        raise HTTPException(status_code=503, detail="NER model unavailable")

    # ─ Stage 2b: 도메인 룰 (의료/금융) ─
    if req.include_domain:
        try:
            domain_results = detect_domain_patterns(req.text)
            for d in domain_results:
                matches.append(
                    MatchOut(
                        entity_type=d.entity_type,
                        start=d.start,
                        end=d.end,
                        matched_text=d.text,
                        confidence=d.confidence,
                        source="domain",
                    )
                )
        except Exception:
            logger.exception("Domain rules failed")

    # 중복 영역 해소 (NER + 도메인 룰 충돌 시 신뢰도 높은 것 우선)
    matches = _resolve_overlaps(matches)

    elapsed_ms = int((time.perf_counter() - t0) * 1000)
    return DetectResponse(matches=matches, elapsed_ms=elapsed_ms)


@app.post("/detect/batch")
async def detect_batch(
    items: list[DetectRequest],
    x_api_key: Annotated[str | None, Header()] = None,
) -> list[DetectResponse]:
    if len(items) > 32:
        raise HTTPException(status_code=400, detail="Batch size exceeds 32")
    results = []
    for item in items:
        results.append(await detect(item))
    return results


# ─────────────────────────────────────────────────
# 헬퍼
# ─────────────────────────────────────────────────

def _resolve_overlaps(matches: list[MatchOut]) -> list[MatchOut]:
    """겹치는 영역 — 신뢰도 높은 것만 남김. 시작 위치순 반환."""
    if len(matches) < 2:
        return sorted(matches, key=lambda m: m.start)
    sorted_m = sorted(matches, key=lambda m: (m.start, -m.confidence))
    kept: list[MatchOut] = []
    for m in sorted_m:
        if kept and m.start < kept[-1].end:
            # 겹침: 신뢰도 비교
            if m.confidence > kept[-1].confidence:
                kept[-1] = m
        else:
            kept.append(m)
    return kept
