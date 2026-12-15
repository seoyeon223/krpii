# ────────────────────────────────────────────────────
# Stage 1: 의존성 빌드 (CPU-only torch 사용 — 이미지 크기 절약)
# ────────────────────────────────────────────────────
FROM python:3.15-slim AS builder

WORKDIR /build

# 의존성은 requirements.lock(버전 + sha256 해시 고정)으로만 설치한다.
#   - 빌드마다 다른 버전이 들어오지 않고, 받은 파일이 lock과 다르면 설치가 실패한다 (--require-hashes)
#   - lock 갱신: requirements.lock 맨 위 주석 참고
COPY requirements.lock ./
RUN pip install --no-cache-dir --user --require-hashes --no-deps \
    --index-url https://pypi.org/simple \
    --extra-index-url https://download.pytorch.org/whl/cpu \
    -r requirements.lock

# 모델을 빌드 시 다운로드 — 콜드 스타트 가속
# 모델도 커밋 해시로 고정, safetensors만 받는다 (app/ner.py DEFAULT_REVISION과 같아야 함)
ARG NER_MODEL=Leo97/KoELECTRA-small-v3-modu-ner
ARG NER_MODEL_REVISION=bb9d562674e260712d9779f140ff5564a9e44d36
ENV HF_HOME=/build/.hf_cache
RUN python -c "from transformers import AutoTokenizer, AutoModelForTokenClassification; \
    AutoTokenizer.from_pretrained('${NER_MODEL}', revision='${NER_MODEL_REVISION}'); \
    AutoModelForTokenClassification.from_pretrained('${NER_MODEL}', revision='${NER_MODEL_REVISION}', use_safetensors=True)"

# ────────────────────────────────────────────────────
# Stage 2: 실행 이미지 (최소화)
# ────────────────────────────────────────────────────
FROM python:3.15-slim AS runtime

# 런타임 의존성만 — 빌드 도구 제외
RUN apt-get update && apt-get install -y --no-install-recommends \
    libgomp1 \
    && rm -rf /var/lib/apt/lists/*

# 비루트 사용자
RUN useradd -r -u 1000 -m -d /app krpii
USER krpii
WORKDIR /app

# 빌더에서 파이썬 패키지 + 모델 캐시 복사
COPY --from=builder /root/.local /home/krpii/.local
COPY --from=builder /build/.hf_cache /home/krpii/.cache/huggingface

# 실행 사용자의 홈은 /app 이라 기본 user site(~/.local)가 /app/.local 이 된다.
# 패키지를 복사한 위치를 명시하지 않으면 uvicorn import가 실패한다 (이전 이미지는 기동 불가였다).
ENV PATH=/home/krpii/.local/bin:$PATH \
    PYTHONUSERBASE=/home/krpii/.local \
    PYTHONUNBUFFERED=1 \
    HF_HOME=/home/krpii/.cache/huggingface \
    HF_HUB_OFFLINE=1 \
    TORCH_THREADS=2 \
    ENV=production \
    PORT=8080

COPY --chown=krpii:krpii app ./app

EXPOSE 8080

# uvicorn으로 직접 실행 — gunicorn은 메모리 제한 환경에서 오버헤드
# workers=1: shared-cpu-1x 256MB에 1개만 가능 (모델 + 토크나이저 ~150MB)
CMD ["uvicorn", "app.main:app", \
     "--host", "0.0.0.0", \
     "--port", "8080", \
     "--workers", "1", \
     "--timeout-keep-alive", "30", \
     "--no-access-log"]
