# 설치형 게이트웨이 이미지. 저장소 루트에서 빌드한다: docker build -f krpii-gateway/Dockerfile .
# Cloudflare 배포에는 쓰지 않는다.

# ─── 탐지 엔진 (Rust → WASM) ───
FROM rust:1-slim AS wasm
ARG WASM_PACK=0.15.2
# 릴리스 파일을 SHA-256으로 확인한다
RUN set -eu; \
    apt-get update -qq; apt-get install -y -qq --no-install-recommends curl ca-certificates >/dev/null; \
    case "$(uname -m)" in \
      x86_64)  sha=2de6f571dc0dcaa5e141930310b2ac63be16d93712f74897c110399a16203adf ;; \
      aarch64) sha=67add01f837e0f1596606dd03aa7ff923dbc66abc2504ae2b480c31d6702307a ;; \
      *) echo "지원하지 않는 CPU: $(uname -m)" >&2; exit 1 ;; \
    esac; \
    name="wasm-pack-v$WASM_PACK-$(uname -m)-unknown-linux-musl"; \
    curl -sSfL -o /tmp/wp.tgz "https://github.com/wasm-bindgen/wasm-pack/releases/download/v$WASM_PACK/$name.tar.gz"; \
    echo "$sha  /tmp/wp.tgz" | sha256sum -c -; \
    tar xzf /tmp/wp.tgz -C /usr/local/bin --strip-components=1 "$name/wasm-pack"; \
    rustup target add wasm32-unknown-unknown
WORKDIR /src/krpii-detect
COPY krpii-detect/Cargo.toml krpii-detect/Cargo.lock ./
COPY krpii-detect/src ./src
# package.json의 build:wasm과 같은 옵션
RUN wasm-pack build . --release --target web --out-dir /out --out-name krpii_detect --no-pack -- --features wasm --locked

# ─── 서버 번들 + 이름·주소 모델 ───
FROM node:22-slim AS build
WORKDIR /src/krpii-gateway
COPY krpii-gateway/package.json krpii-gateway/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY krpii-gateway/scripts/build-ner.mjs ./scripts/
COPY krpii-gateway/models ./models
# 모델은 저장소의 파일, 토크나이저는 받은 파일. 둘 다 SHA-256을 확인한다
RUN npm run build:ner
COPY krpii-gateway/vite.node.config.ts krpii-gateway/tsconfig.json ./
COPY krpii-gateway/src ./src
COPY --from=wasm /out ./src/wasm
RUN npm run build:node

# ─── 실행 이미지: 번들, WASM, 모델만. node_modules는 없다 ───
FROM node:22-slim
WORKDIR /app
COPY --from=build /src/krpii-gateway/package.json ./
COPY --from=build /src/krpii-gateway/dist ./dist
COPY --from=build /src/krpii-gateway/src/wasm ./src/wasm
COPY --from=build /src/krpii-gateway/src/ner-model ./src/ner-model
RUN mkdir /data && chown node:node /data
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 KRPII_DATA_DIR=/data
USER node
EXPOSE 8787
CMD ["node", "dist/server.js"]
