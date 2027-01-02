# SETUP — 배포 가이드

| 단계 | 내용 | 시간 |
|---|---|---|
| [1. 로컬 실행](#1-로컬-실행) | WASM 빌드, 테스트, 로컬 Workers 런타임 | 15분 |
| [2. Cloudflare 배포 + 실제 LLM 호출](#2-cloudflare-배포--실제-llm-호출) | KV/D1, 시크릿, 가상키 발급 | 30분 |
| [Docker Compose로 설치](#docker-compose로-설치) | 관리 화면까지 한 번에. Cloudflare 불필요 | 10분 |
| [내 서버에서 실행 (Node)](#내-서버에서-실행-node) | Cloudflare 없이 실행. 2번 대신 | 10분 |
| [3. 이름·주소 탐지 (선택)](#3-이름주소-탐지-선택) | 인명·주소 마스킹 (`balanced` 모드) | 5분 (내장 모델) / 30분+ (NER 서버) |

---

## 1. 로컬 실행

### 필요한 것
- Node.js 22+ (vitest 5 · vite 8 요구사항)
- Rust ([rustup](https://rustup.rs)) + WASM 타깃, [wasm-pack](https://rustwasm.github.io/wasm-pack/installer/)

```bash
rustup target add wasm32-unknown-unknown
curl -sSfL https://rustwasm.github.io/wasm-pack/installer/init.sh | sh   # 또는 cargo install wasm-pack
```

### 빌드와 테스트

```bash
git clone https://github.com/seoyeon223/krpii.git
cd krpii/krpii-gateway
npm ci
npm run build:wasm     # ../krpii-detect → src/wasm/krpii_detect{.js,_bg.wasm}
npm test
node scripts/demo.mjs  # 마스킹 → mock LLM → 복원
```

> Rust를 설치하기 어렵다면 Docker로 빌드할 수 있습니다:
> ```bash
> docker run --rm -v "$PWD/..:/work" -w /work/krpii-gateway rust:1-slim sh -c \
>   "apt-get update -qq && apt-get install -y -qq curl && \
>    curl -sSfL https://rustwasm.github.io/wasm-pack/installer/init.sh | sh && \
>    rustup target add wasm32-unknown-unknown && \
>    wasm-pack build ../krpii-detect --release --target web --out-dir ../krpii-gateway/src/wasm --out-name krpii_detect --no-pack -- --features wasm"
> ```

### 로컬 Workers 런타임

```bash
npm run dev    # http://localhost:8787 (wrangler가 build:wasm을 먼저 실행)

curl -X POST http://localhost:8787/demo/detect \
  -H "Content-Type: application/json" -H "X-Demo-Key: krpii-demo-2026" \
  -d '{"text":"환자 800101-1000008님이 010-1234-5678로 연락, 사업자번호 220-81-83676"}'
```

기대 응답:
```json
{
  "masked_text": "환자 ${RRN_001}님이 ${PHONE_MOBILE_001}로 연락, 사업자번호 ${BRN_001}",
  "detected_pii": [
    {"type": "RRN", "count": 1, "checksum_valid": true},
    {"type": "PHONE_MOBILE", "count": 1},
    {"type": "BRN", "count": 1, "checksum_valid": true}
  ],
  "total_pii_count": 3
}
```

> Windows Git Bash의 curl은 한글을 CP949로 보낼 수 있습니다. 결과가 깨지면 본문을 UTF-8 파일로 저장해 `--data-binary @req.json`으로 보내세요.

---

## 2. Cloudflare 배포 + 실제 LLM 호출

```bash
npx wrangler login

# 가상키 저장소 (실제 LLM 키는 봉투 암호화되어 들어감)
npx wrangler kv namespace create "KEYS_KV"       # 출력된 id → wrangler.toml

# 감사 로그
npx wrangler d1 create krpii-audit                # 출력된 database_id → wrangler.toml
npx wrangler d1 execute krpii-audit --remote --file=./schema.sql

# 마스터 키 (32바이트). 이 값은 가상키 발급에도 필요하니 안전한 곳에 보관
openssl rand -base64 32
npx wrangler secret put KRPII_MASTER_KEY

npx wrangler deploy
# → https://krpii-gateway.<your-subdomain>.workers.dev
```

> 토큰 매핑은 요청 메모리에서만 쓰므로 v0.1.0의 `MAPPINGS_KV`는 더 이상 만들 필요가 없습니다.

### 가상키 발급

실제 LLM 키를 마스터 키로 봉투 암호화한 JSON을 만들어 KV에 넣습니다.

```bash
KRPII_MASTER_KEY='<위에서 만든 값>' REAL_KEY='sk-...' \
  node scripts/create-vkey.mjs --upstream openai --user me --mode fast --daily-budget-usd 5 > vkey.json
# --daily-budget-usd: 하루(KST) 추정 사용액 한도. 넘으면 429. 빼면 무제한.
# 비용은 wrangler.toml의 KRPII_PRICING 가격표로 계산 (없으면 비싼 기본 단가)

npx wrangler kv key put --binding=KEYS_KV --remote \
  "$(node -p "require('./vkey.json').kv_name")" \
  "$(node -p "JSON.stringify(require('./vkey.json').record)")"

node -p "require('./vkey.json').key"   # kp_... ← 클라이언트에 줄 가상키. 다시 볼 수 없으니 지금 보관
rm vkey.json
```

KV에는 가상키의 SHA-256 해시(`kv_name`)와 메타데이터(`record`)만 들어갑니다. 감사 로그에는 가상키 대신 `record.id`(`vk_...`)가 남습니다.

> **이전 버전에서 발급한 키는 401이 됩니다.** 새로 발급해 클라이언트에 배포한 뒤, 원본 키가 이름에 들어 있는 예전 항목을 지우세요: `npx wrangler kv key delete --binding=KEYS_KV --remote "vkey:kp_..."`. 예전 감사 로그의 `virtual_key_id`에는 원본 키가 남아 있지만, 항목을 지우면 그 키로는 인증되지 않습니다.

- `--upstream`: `openai`, `anthropic`, `gemini`. `REAL_KEY`에는 그 제공자의 키를 넣습니다
- `--mode`: `fast`(Stage 1만) 또는 `balanced`(NER 포함, 3단계 필요)
- 차단 모드를 쓰려면 JSON의 `record.block_on_pii`를 `true`로 바꾸세요

### 호출

```bash
curl https://krpii-gateway.<your-subdomain>.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer kp_..." -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"환자 800101-1000008 진료 요약 양식 만들어줘"}]}'
```

Gemini 가상키도 주소와 형식이 같고 `model`만 Gemini 모델 이름(예: `gemini-3.8-flash`)으로 바꿉니다. 게이트웨이가 Google의 [OpenAI 호환 API](https://ai.google.dev/gemini-api/docs/openai)로 보냅니다.

- 무료 등급 키로 보낸 내용은 Google의 제품 개선에 쓰입니다([가격표](https://ai.google.dev/gemini-api/docs/pricing)). 실제 개인정보를 다룬다면 결제가 켜진 프로젝트의 키를 쓰세요.
- 예산이 있는 키는 최대 출력 토큰이 없는 요청에 4096을 넣습니다. Gemini 모델은 사고(thinking)에도 이 토큰을 쓰므로 답변이 잘리면 요청의 `max_completion_tokens`나 `KRPII_DEFAULT_MAX_OUTPUT_TOKENS`를 올리세요.

Anthropic 가상키는 `base_url=https://krpii-gateway.<your-subdomain>.workers.dev`, `POST /v1/messages`로 호출합니다.

---

## Docker Compose로 설치

기본 순서는 [README.md](./README.md#내-서버에-설치-docker)에 있습니다. 여기서는 운영에 필요한 것을 다룹니다.

| 서비스 | 하는 일 | 호스트 포트 |
|---|---|---|
| `gateway` | LLM 프록시 | 8787 |
| `admin` | 관리 화면과 API | 8000 |
| `internal` | 게이트웨이에 정책을 주고 기록을 받음 | 없음 |
| `db` | PostgreSQL 18 | 없음 |
| `migrate` | DB 계정과 테이블을 맞추고 끝남 | 없음 |
| `retention` | 보존 기간이 지난 기록을 하루 한 번 삭제 | 없음 |

설정은 저장소 루트의 `.env` 파일에 씁니다.

| 변수 | 기본값 | 설명 |
|---|---|---|
| `KRPII_BIND` | `127.0.0.1` | 포트를 여는 주소. 기본값은 이 컴퓨터에서만 접속됩니다 |
| `KRPII_ADMIN_PORT`, `KRPII_GATEWAY_PORT` | `8000`, `8787` | 호스트 포트 |
| `KRPII_COOKIE_SECURE` | `false` | HTTPS로 접속하면 **반드시** `true` |
| `KRPII_TRUSTED_PROXY` | `127.0.0.1` | 앞단 프록시의 주소. 로그인 시도 제한이 실제 IP를 보게 합니다 |
| `KRPII_RATE_LIMIT_PER_MINUTE` | `60` | 키당 분당 요청 수 |

- **다른 컴퓨터에서 접속**: 비밀번호와 가상 키가 평문으로 오가지 않도록 앞에 HTTPS 프록시(Caddy, nginx 등)를 두고 `KRPII_COOKIE_SECURE=true`로 바꾸세요. 프록시가 같은 서버에 있으면 `KRPII_BIND`는 그대로 둡니다.
- **로그인 시도 제한**: Docker를 거치면 모든 접속이 같은 IP로 보여 여러 사람이 제한을 함께 씁니다. 프록시를 두고 `KRPII_TRUSTED_PROXY`에 컨테이너가 보는 프록시 주소를 적으면 나뉩니다.
- **LLM 키 바꾸기**: `secrets/openai_api_key` 등을 고친 뒤 `docker compose up -d --force-recreate gateway`.
- **업데이트**: `git pull && docker compose up -d --build --wait`. 테이블 변경은 `migrate`가 합니다.
- **백업**: `docker compose exec -T db pg_dump -U postgres -Fc krpii > krpii.dump`. `secrets/`도 따로 보관하세요. DB 비밀번호는 처음 만들 때 정해지므로 `secrets/`를 잃으면 접속할 수 없습니다.
- **지우기**: `docker compose down`은 데이터를 남기고, `docker compose down -v`는 **기록까지 모두** 지웁니다.

---

## 내 서버에서 실행 (Node)

Cloudflare 계정 없이 Node 22.12 이상에서 실행합니다. 1번의 `npm ci`와 `npm run build:wasm`까지 마친 뒤:

```bash
cd krpii-gateway
npm run build:ner      # 선택: 이름·주소 탐지(balanced). 없으면 fast만 됩니다
npm run build:node     # → dist/server.js

# 실제 LLM 키: 제공자마다 파일 하나 (openai_api_key, anthropic_api_key, gemini_api_key)
mkdir -p secrets && chmod 700 secrets
(umask 077; read -rs KEY; printf '%s' "$KEY" > secrets/openai_api_key)   # 키를 붙여넣고 Enter

# 가상키 발급: data/keys.json에 등록하고 kp_... 를 한 번만 출력
node scripts/create-vkey.mjs --keys-file data/keys.json --upstream openai --user me --mode fast

KRPII_SECRETS_DIR=secrets npm run start:node    # http://127.0.0.1:8787
```

| 환경 변수 | 기본값 | 설명 |
|---|---|---|
| `HOST`, `PORT` | `127.0.0.1`, `8787` | 다른 컴퓨터에서 접속하려면 `HOST=0.0.0.0`. TLS는 앞단 프록시에서 처리하세요 |
| `KRPII_DATA_DIR` | `data` | `keys.json`(가상키 해시), `audit.jsonl`(감사 로그). 관리자 서비스를 쓰면 `outbox/`(보내기 전 기록) |
| `KRPII_SECRETS_DIR` | `/run/secrets` | 실제 LLM 키 파일. 바꾸면 다시 시작해야 합니다. NER 서버를 쓰면 `ner_api_key`도 여기에 |
| `KRPII_RATE_LIMIT_PER_MINUTE` | `60` | 가상키당 분당 요청 수 (프로세스마다 따로 셈) |
| `KRPII_NER_THREADS` | 코어 수 − 1 (최대 4) | 이름·주소 모델을 돌릴 스레드 수. 스레드마다 모델을 하나씩 올립니다 |

### 관리자 서비스와 연결

[krpii-admin](./krpii-admin/README.md)을 띄웠다면 가상키와 팀 정책을 파일 대신 거기서 받습니다. 시크릿 디렉터리에 `internal_service_key`(관리자 서비스와 같은 값)를 두고 `KRPII_ADMIN_URL`을 지정하세요.

| 환경 변수 | 기본값 | 설명 |
|---|---|---|
| `KRPII_ADMIN_URL` | 없음 | 내부 API 주소 (예: `http://127.0.0.1:8001`). 있으면 `keys.json`은 쓰지 않습니다 |
| `KRPII_POLICY_POLL_SECONDS` | `10` (최대 20) | 키와 정책을 새로 받는 주기 |
| `KRPII_POLICY_MAX_STALE_SECONDS` | `300` (최대 300) | 관리자 서비스와 끊긴 채 저장한 정책을 쓰는 시간. 지나면 모든 요청이 503 `policy_unavailable` |

`NER_SERVICE_URL`, `KRPII_NER_MAX_CHARS`, `KRPII_NER_CACHE`도 Cloudflare와 같은 뜻으로 씁니다.

- **요청 기록**: 관리자 서비스를 쓰면 `data/outbox/`에 먼저 쓰고 1초마다 보냅니다. 끊긴 동안의 기록도 여기 남으므로 이 디렉터리는 재시작해도 유지되는 곳에 두고, 게이트웨이마다 따로 쓰세요. `outbox/rejected.jsonl`이 생기면 관리자 서비스가 거부한 기록이 있다는 뜻이니 확인이 필요합니다.
- **폐기**: `data/keys.json`에서 해당 키의 `status`를 `revoked`로 바꾸면 다음 요청부터 거부됩니다.
- **긴 글**: 이름·주소 검사는 별도 스레드에서 돌아 다른 요청을 막지 않습니다. 다만 스레드가 모두 바쁘면 `balanced` 요청은 차례를 기다리고, 100건 넘게 밀리면 503 `ner_unavailable`을 받습니다.
- **지원하지 않는 것**: 일일 예산(예산이 있는 키는 503), 데모 경로(`/demo`는 404).
- **점검**: `node scripts/smoke-node.mjs`는 실제 LLM 없이 마스킹부터 감사 로그까지 확인합니다.

---

## 3. 이름·주소 탐지 (선택)

인명·주소까지 가려야 할 때만 필요합니다. 두 방법 중 하나를 고르세요.

| | 내장 모델 (krpii-ner-ko) | NER 서버 (KoELECTRA) |
|---|---|---|
| 텍스트가 가는 곳 | Worker 밖으로 나가지 않음 | 직접 띄운 서버 |
| 인명 재현율: 합성 업무 문서 / 실제 문장 | 93% / 94% | 69% / 81% |
| 이름 없는 실제 문장을 잘못 가린 비율 | 4.3% | 1.8% |
| 도로명·동호수까지 주소 | 가림 (합성 데이터) | 못 가림 |
| 필요한 것 | Workers 유료 요금제 (무료는 요청당 CPU 10ms) | 서버 운영 |
| 한계 | 1,000자당 약 0.9초, 요청당 24,000자 | 요청 시간 5초 |

측정 방법은 [benchmark/README.md](./benchmark/README.md#실제-문장으로-재기--klue)에 있습니다. 쓰려는 문서로 직접 비교해 보고 고르는 것을 권합니다.

### 방법 A: 내장 모델

```bash
cd krpii-gateway
npm run dev:ner       # 로컬 확인
npm run deploy:ner    # 배포
```

- `NER_SERVICE_URL`이 설정돼 있으면 서버가 우선합니다. 내장 모델을 쓰려면 지우세요.
- 다시 `npm run deploy`로 배포하면 모델이 빠지고, `balanced` 키는 503을 받습니다.
- 모델은 저장소에 들어 있고, 토크나이저는 빌드할 때 Hugging Face에서 고정 버전을 받습니다. 둘 다 SHA-256을 확인합니다. 접속할 수 없는 환경에서는 토크나이저(`tokenizer.web.json`)를 미리 받아 `NER_MODEL_DIR`로 지정하세요. 프록시를 거쳐야 하면 `NODE_USE_ENV_PROXY=1`을 붙이세요(Node 22.21+).
- 이미 검사한 메시지는 결과를 Worker 메모리에서 재사용합니다(원문은 남기지 않음). 끄려면 `[vars]`에 `KRPII_NER_CACHE = "off"`를 넣으세요.
- 요청당 길이 한도는 `[vars]`의 `KRPII_NER_MAX_CHARS`로 바꿉니다. 늘리려면 `[limits] cpu_ms`(기본 30초)도 함께 늘리세요.

### 방법 B: NER 서버

**NER 서버로 텍스트(Stage 1 번호는 지운 상태)가 전송된다**는 점을 먼저 확인하세요 → [SECURITY.md](./SECURITY.md#ner-서버-위치--데이터-한국-체류-문구-삭제)

#### Fly.io (도쿄 리전)

```bash
cd krpii-ner
fly launch --no-deploy
fly secrets set NER_API_KEY=$(openssl rand -hex 32)
fly deploy     # 첫 빌드 때 모델 다운로드
```

#### 국내 리전에 직접 호스팅

`krpii-ner/Dockerfile`은 일반 컨테이너 이미지이므로 AWS 서울, NCP 등 어디서든 실행할 수 있습니다. 메모리는 512MB 이상을 권장합니다.

```bash
docker build -t krpii-ner krpii-ner
docker run -p 8080:8080 -e NER_API_KEY=... krpii-ner
```

#### 게이트웨이에 연결

`wrangler.toml`의 `[vars]`에 `NER_SERVICE_URL = "https://..."`을 추가하고:

```bash
npx wrangler secret put NER_API_KEY   # NER 서버와 같은 값
npx wrangler deploy
```

---

## 트러블슈팅

| 증상 | 원인 / 해결 |
|---|---|
| `Stage 1 WASM module is not registered` | `npm run build:wasm`을 하지 않음 |
| `wasm-pack: command not found` | wasm-pack 설치 또는 Docker 빌드 사용 |
| `wasm-opt` 검증 실패 | `krpii-detect/Cargo.toml`의 `wasm-opt` 플래그 확인 (bulk-memory 활성화) |
| KV/D1 접근 에러 | `wrangler.toml`에 placeholder ID가 남아 있음 |
| 인증된 요청이 500 | `KRPII_MASTER_KEY`가 가상키를 만들 때와 다름 |
| `policy_unavailable` (503) | 관리자 서비스와 5분 넘게 끊겼거나 아직 한 번도 연결되지 않음. 주소와 `internal_service_key` 확인 |
| `ner_unavailable` (503) | `balanced` 키인데 `NER_SERVICE_URL`도 없고 `deploy:ner`로 배포하지도 않음, 또는 NER 서버 장애 |
| `ner_input_too_long` (413) | 내장 모델의 요청당 길이 한도 초과. 대화를 줄이거나 `KRPII_NER_MAX_CHARS` 조정 |
| NER 서버 OOM | 메모리 512MB 이상 |

막히면 [Issues](https://github.com/seoyeon223/krpii/issues)에 에러 메시지와 환경을 남겨 주세요. 응답은 best-effort입니다.
