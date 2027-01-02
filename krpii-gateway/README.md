# krpii-gateway

OpenAI/Anthropic/Gemini API 앞단에서 한국 PII를 마스킹하는 프록시 (Hono). Cloudflare Workers나 [내 서버(Node)](../SETUP.md#내-서버에서-실행-node)에서 실행한다.
탐지는 [`krpii-detect`](../krpii-detect)(Rust)를 WASM으로 빌드해서 한다.

## 사용 (클라이언트 입장)

```python
from openai import OpenAI
client = OpenAI(
    api_key="kp_xxxxxxxxxxxxxx",                                     # 게이트웨이 가상키
    base_url="https://krpii-gateway.<your-subdomain>.workers.dev/v1", # ← 이것만 변경
)

from anthropic import Anthropic
client = Anthropic(
    api_key="kp_xxxxxxxxxxxxxx",
    base_url="https://krpii-gateway.<your-subdomain>.workers.dev",
)
```

| 경로 | 설명 |
|---|---|
| `POST /v1/chat/completions` | OpenAI 호환 (`openai`·`gemini` 가상키) |
| `GET /v1/models` | OpenAI 호환 (패스스루, `openai`·`gemini` 가상키) |
| `POST /v1/messages` | Anthropic 호환 |
| `POST /demo/detect` | LLM 호출 없이 마스킹 결과만 (`X-Demo-Key: krpii-demo-2026`) |
| `GET /health` | 헬스 체크 |

## 요청 처리

1. 가상키 인증 → SHA-256 해시로 `KEYS_KV`에서 메타데이터 조회 → 실제 키 봉투 복호화 (메모리에서만)
2. 요청 ID를 **서버에서** 생성 (`x-request-id` 응답 헤더로 반환, 클라이언트 값은 무시)
3. 요청 본문 **전체**를 순회해서(`src/lib/body.ts`) **하나의 `MaskingSession`**으로 마스킹
   - `messages`·`system` 아래(텍스트, `tool_result`, `tool_use.input`, `tool_calls` 인자 JSON, `document`) → Stage 1 + NER
   - 그 밖의 필드(`metadata`, `tools` 등)와 숫자 값 → Stage 1
   - NER 서버는 요청당 한 번 호출 (텍스트를 이어 붙여 보냄). 내장 모델은 텍스트마다 검사
   - 이미지·PDF·오디오·`thinking`은 검사하지 않고 `X-KrPII-Unscanned` 헤더로 알림
4. PII가 있고 `stream: true`면 비스트리밍으로 받아서 SSE 한 번에 반환 (`X-KrPII-Downgraded` 헤더). 토큰이 스트림 청크 경계에서 잘리면 복원이 안 되기 때문
5. 업스트림 응답에서 **이 세션이 발급한 토큰만** 복원 (텍스트와 도구 호출 인자. `thinking`은 제외)
6. D1에 감사 이벤트 기록 (타입·개수·평균 신뢰도·상태·지연·처리 데이터센터. PII 원본 없음)

토큰↔원본 매핑은 요청 처리 동안 메모리에만 있고 KV·D1·로그 어디에도 쓰지 않는다. 이유와 v0.1.0에서 있었던 격리 버그는 [SECURITY.md](../SECURITY.md#점검-1-토큰-복원-격리-수정-완료) 참고.

## 가상키 옵션

| 필드 | 값 | 설명 |
|---|---|---|
| `detection_mode` | `fast` | Stage 1(WASM)만. 탐지 중 텍스트가 Worker 밖으로 나가지 않음 |
| | `balanced` | + 이름·주소. Stage 1 영역을 `#`로 지운 텍스트를 NER 서버로 보내거나(`NER_SERVICE_URL`), 내장 모델로 Worker 안에서 검사 (`npm run deploy:ner`) |
| | `thorough` | `balanced`와 같음 (하위 호환) |
| `block_on_pii` | `false` | 마스킹 후 진행 |
| | `true` | PII가 있으면 403으로 차단 |

발급은 `scripts/create-vkey.mjs` → [SETUP.md](../SETUP.md#가상키-발급)

## 개발

```bash
npm ci
npm run build:wasm   # Rust + wasm-pack 필요 → src/wasm/
npm run build:ner    # 내장 이름·주소 모델 → src/ner-model/ (테스트와 타입 검사에 필요)
npm test             # vitest (격리 재현 테스트 포함)
npm run typecheck
npm run dev          # 로컬 workerd
node scripts/demo.mjs
```

| 파일 | 역할 |
|---|---|
| `src/index.ts` | Worker 진입점. `.wasm`을 import해서 Stage 1에 등록 |
| `src/index.builtin-ner.ts` | 이름·주소 모델을 내장한 진입점 (`dev:ner`, `deploy:ner`) |
| `src/index.node.ts` | Node 진입점 (`build:node`, `start:node`) |
| `src/platform/cloudflare.ts` | 저장소 인터페이스의 Cloudflare 구현 (KV, D1, Durable Object) |
| `src/platform/node.ts` | 저장소 인터페이스의 Node 구현 (파일, 메모리) |
| `src/platform/node-admin-client.ts` | 관리자 서비스에서 가상키와 팀 정책을 받아 옴 (Node) |
| `src/platform/node-audit-client.ts` | 요청 기록을 디스크에 둔 뒤 관리자 서비스로 전송 (Node) |
| `src/platform/node-ner-pool.ts`, `src/ner-worker.node.ts` | 이름·주소 모델을 워커 스레드에서 실행 (Node) |
| `src/types/index.ts` | `Env`: 앱이 쓰는 저장소 인터페이스 |
| `src/app.ts` | Hono 라우팅 (테스트가 직접 import) |
| `src/lib/stage1.ts` | WASM 호출. 미초기화 시 예외 (fail-closed) |
| `src/lib/detection.ts` | 모드별 파이프라인, NER 호출, 병합 |
| `src/lib/ner-local.ts` | 내장 모델 로드·호출, 길이 한도 |
| `src/lib/ner-cache.ts` | 이미 검사한 텍스트의 결과 재사용 (해시와 위치만, isolate 메모리) |
| `src/lib/name-filter.ts` | 이름으로 잘못 찾은 일반 단어 거르기 |
| `src/lib/domain-rules.ts` | 의료·금융 번호 규칙 (`krpii-ner/app/domain_rules.py`와 같은 규칙) |
| `src/lib/body.ts` | 요청 본문 전체 순회 · 마스킹, 응답 복원 |
| `src/lib/policy.ts` | 팀 정책: 유형별 허용·마스킹·차단 |
| `src/lib/masking.ts` | `MaskingSession`, `unmask` |
| `src/lib/crypto.ts` | 봉투 암호화 (AES-256-GCM) |
| `src/lib/budget.ts` | 일일 예산: 비용 추정, 하루(KST) 누적, 한도 확인 |
| `src/lib/sse.ts` | Anthropic 스트림 강등 SSE 재구성, 패스스루 스트림 usage 관찰 |
| `tests/isolation.test.ts` | 토큰 복원 격리 재현 테스트 |
| `tests/tool-scan.test.ts` | 도구 호출 경로(tool_result, 도구 인자) 검사 |
| `tests/properties.test.ts` | 속성 테스트 (fast-check) |
| `tests/gemini.test.ts` | Gemini 업스트림 (주소·키, 마스킹, 사고 토큰 비용) |
| `tests/policy.test.ts` | 정책: 유형 × 동작 × 요청 형식의 모든 조합 |
| `tests/node-audit-client.test.ts` | 요청 기록 전송: 끊김, 재시작, 거부, 원문 없음 |
| `tests/node-admin-client.test.ts` | 정책 반영, 5분 제한, 잘못된 응답 |
| `tests/node-platform.test.ts` | Node 구현, 끊긴 스트림의 감사 기록 |
| `tests/node-ner-pool.test.ts` | 모델 워커 풀 (분배, 스레드 종료, 대기열) |
| `scripts/smoke-node.mjs` | 빌드한 Node 서버를 띄워 끝까지 점검 (CI) |
| `tests/hardening.test.ts` | 데모 rate limit, Anthropic 스트림 형식, 일일 예산 |

## 라이선스
MIT
