# 관리자 서비스 이미지. 화면(app.main), 내부 API(app.internal), 마이그레이션, 삭제 작업이 명령만 바꿔 함께 쓴다.
FROM ghcr.io/astral-sh/uv:0.13.15 AS uv

FROM python:3.13-slim AS builder
COPY --from=uv /uv /usr/local/bin/uv
WORKDIR /app
COPY pyproject.toml uv.lock ./
# uv.lock의 버전과 해시로만 설치한다
RUN UV_PYTHON_DOWNLOADS=never UV_COMPILE_BYTECODE=1 uv sync --locked --no-default-groups --no-cache

FROM python:3.13-slim
RUN useradd --uid 1000 --no-create-home krpii
WORKDIR /app
COPY --from=builder /app/.venv ./.venv
COPY alembic.ini ./
COPY scripts ./scripts
COPY migrations ./migrations
COPY app ./app
ENV PATH=/app/.venv/bin:$PATH PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
USER krpii
EXPOSE 8000
CMD ["uvicorn", "--factory", "app.main:create_app", "--host", "0.0.0.0", "--port", "8000"]
