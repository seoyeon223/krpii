# Changelog

본 프로젝트의 모든 주요 변경사항은 이 파일에 기록됩니다.

형식은 [Keep a Changelog](https://keepachangelog.com/ko/1.1.0/)를 따르며,
버전은 [Semantic Versioning](https://semver.org/lang/ko/)을 따릅니다.

## [Unreleased]

### Added
- **Node에서 실행 (설치형).** `npm run build:node`, `npm run start:node`. 저장소 접근을 인터페이스(`KeyStore`, `UpstreamKeys`, `AuditSink`, `BudgetStore`, `RateLimiter`)로 분리하고 Cloudflare와 Node 구현을 `src/platform/`에 둔다. 실제 LLM 키는 시크릿 파일로 받는다. 이름·주소 모델은 워커 스레드에서 돌아 긴 글을 검사하는 동안 다른 요청이 멈추지 않는다 (`KRPII_NER_THREADS`). 일일 예산과 데모 경로는 지원하지 않는다 ([SETUP.md](./SETUP.md#내-서버에서-실행-node))
- **팀 정책과 가상키 관리 (설치형).** 팀과 개인정보 유형별로 허용·마스킹·차단을 정하고 가상키를 발급·폐기한다. 게이트웨이는 10초마다 내부 API에서 받아 적용하고, 5분 넘게 끊기면 모든 요청을 막는다 (`lib/policy.ts`, `platform/node-admin-client.ts`, `krpii-admin/app/internal.py`)
- **관리 화면과 Docker Compose 설치.** 정책, 키, 사용자, 기록 검색, 팀별 요약을 화면에서 다룬다 (`krpii-admin/app/pages.py`). `./init-secrets.sh && docker compose up -d`로 전체를 띄운다. CI가 설치본을 새로 띄워 Chrome으로 핵심 작업을 끝낸다 (`docker/check-install.sh`)
- **요청 기록, 변경 기록, 보존 기간 (설치형).** 게이트웨이가 요청 기록을 디스크에 먼저 쓴 뒤 관리자 서비스로 보낸다. 끊기거나 강제 종료돼도 남고 한 번만 저장된다 (`platform/node-audit-client.ts`, `krpii-admin/app/ingest.py`). 기록 조회 API(`app/routes/logs.py`), 보존 기간 설정, 별도 DB 계정으로 도는 삭제 작업(`app/retention.py`)
- **관리자 서비스 로그인과 역할.** FastAPI로 로그인, 팀·사용자 API와 관리자·팀 관리자·감사자 역할 (`krpii-admin/app/`). 역할과 API의 모든 조합을 테스트하고, 표에 없는 API가 생기면 CI가 실패한다
- **관리자 서비스 DB 스키마.** PostgreSQL 마이그레이션(`krpii-admin/`). 계정을 셋으로 나눠 앱은 기록을 추가·조회만 할 수 있고, 지우는 일은 보존 기간이 지난 기록만 별도 계정이 한다.
- **파일 가리기 웹페이지** (`krpii-web/`). 엑셀·CSV·텍스트 파일의 개인정보를 브라우저 안에서 가린다. 게이트웨이의 탐지 코드를 그대로 쓰고, 엑셀은 서식을 둔 채 메모·공유 문자열·필터·수식 속 값까지 처리한다. GitHub Pages 배포 워크플로 포함 (Settings → Pages를 켜야 동작)
- **Gemini 업스트림.** `create-vkey.mjs --upstream gemini`로 만든 가상키는 `/v1/chat/completions`·`/v1/models`를 Google의 OpenAI 호환 API로 보낸다. `total_tokens`에만 잡히는 사고 토큰도 출력 비용으로 계산하고, `extra_content.google.thought_signature`는 바꾸지 않는다
- **내장 이름·주소 모델 (선택).** `npm run deploy:ner`로 배포하면 이름·주소 모델이 Worker 안에서 돌아 NER 서버 없이 `balanced` 모드를 쓴다 (`src/index.builtin-ner.ts`, `lib/ner-local.ts`, `scripts/build-ner.mjs`). `NER_SERVICE_URL`이 있으면 지금처럼 서버를 쓰고, 기본 배포(`npm run deploy`)는 바뀌지 않는다
- 내장 모델이 이미 검사한 텍스트의 결과를 재사용 (`lib/ner-cache.ts`). 해시와 위치만 isolate 메모리에 두고 가상키끼리 나누지 않는다. `KRPII_NER_CACHE=off`로 끌 수 있다
- **내장 모델을 krpii-ner-ko로 교체.** newmean-ai/pii large를 한국어 문장으로 추가 학습했다. KLUE 실제 문장의 일반인 이름 재현율 69.3% → 93.6%, 이름 없는 문장을 잘못 가린 비율 8.8% → 4.3%. 글자당 CPU 시간이 약 0.65ms → 0.85ms로 늘어 요청당 기본 길이 한도를 30,000자에서 24,000자로 줄였다. 모델 파일은 CC BY-SA 4.0 (`krpii-gateway/models/krpii-ner-ko/`, 학습 방법은 `krpii-gateway/ner-train/`)
- **대화 속 계좌번호·운전면허번호.** 띄어 쓴 계좌(`국민 379 903261 23923`), 줄여 쓴 은행 이름, 한두 문장 앞에서 계좌를 물은 경우, "면허"라는 말이 없는 12자리 면허번호와 지역 이름으로 시작하는 면허번호를 찾는다. KDPII test 대화에서 계좌 40% → 99%, 면허 9% → 94% (`krpii-detect`)
- 이름으로 잘못 찾은 일반 단어 거르기 (`lib/name-filter.ts`), 의료·금융 도메인 규칙의 TypeScript판 (`lib/domain-rules.ts`)
- 지연 측정(`scripts/bench-latency.mjs`), 실제 LLM 확인(`scripts/check-real-llm.mjs`), 공격 시도 테스트(`krpii-admin/integration/test_attack.py`), 영어 README
- 413 `ner_input_too_long`: 내장 모델이 한 요청에서 검사할 수 있는 길이를 넘은 경우
- KLUE-NER 실제 문장으로 인명 탐지를 재는 스크립트 (`benchmark/klue/`)
- 외부 데이터(K-PII-Bench, KDPII, KLUE)로 ko-pii, Presidio와 비교하는 스크립트와 결과 (`benchmark/compare/`, `benchmark/run_kopii.py`). Presidio는 영어 모델 대신 한국어 모델로 다시 쟀다. 영어 모델로 잰 이전 수치(이름 3.1%, 휴대전화 1.0%)는 Presidio의 한국어 성능으로 볼 수 없다

### Removed
- `krpii-landing/`: 상업화 시도 당시의 랜딩 페이지 시안. 요금제와 다른 도구 비교 문구가 현재 프로젝트와 맞지 않는다

### Security
- **LLM으로 전달하는 헤더 검사.** `anthropic-beta`, `anthropic-version`, `OpenAI-Organization`, `OpenAI-Project`가 검사 없이 전달되어 차단 정책을 우회하던 문제. 형식이 다르거나 PII가 있으면 400 `invalid_header` (`lib/guards.ts`, [점검 9](./SECURITY.md#점검-9-설치본-직접-공격))
- **로그에 모르는 경로를 남기지 않음.** 주소 경로에 든 개인정보가 게이트웨이와 관리자 서비스의 접속 로그에 남던 문제 (`app.ts`, `krpii-admin/app/schemas.py`). 게이트웨이의 404 응답도 경로를 되돌려주지 않는다
- **가상키 원본을 저장하지 않음 (호환되지 않는 변경).** KV는 SHA-256 해시로 조회하고, 감사 로그·예산·rate limit은 별도 ID(`vk_...`)를 쓴다. 이전에 발급한 가상키는 401이 되므로 다시 발급해야 한다 (`lib/vkey.ts`, `create-vkey.mjs` 출력 형식 변경, [SETUP.md](./SETUP.md#가상키-발급))
- 클라이언트가 끊거나 업스트림이 도중에 실패한 스트림도 감사 로그와 예산에 반영 (`lib/sse.ts`)
- 요청 로그에 쿼리 문자열을 남기지 않음 (`app.ts`)
- **번호만 든 `model` 거부.** 면허·여권·계좌·보험증번호는 앞말이 있어야 탐지되므로, `model`에 번호만 넣으면 업스트림과 감사 로그에 그대로 남았다. 거의 숫자로 된 값은 400 `invalid_model` (`lib/guards.ts`)
- 업스트림 연결 실패나 깨진 응답으로 500이 된 요청도 감사 로그에 남긴다. 이때 콘솔에 오류 메시지를 쓰지 않는다 (JSON 파싱 오류에는 본문 일부가 들어 있다) (`app.ts`)
- **`model` 필드 검사.** 모델 이름 형식이 아니거나 PII가 들어 있으면 400 `invalid_model`. 이전에는 업스트림과 감사 로그에 그대로 갔다 (`lib/guards.ts`)
- **제로폭 문자가 낀 이름·주소를 놓치던 문제.** 제로폭 문자 제거가 Stage 1(Rust)에만 있어서, 이름·주소 모델과 NER 서버는 원문을 그대로 받았다. 모델 앞에서 빼고 찾은 위치를 원문으로 되돌린다 (`lib/zero-width.ts`). 파일 가리기 웹페이지에도 적용된다
- **NER 장애 시 fail-closed.** balanced 모드에서 NER이 실패하면 Stage 1 결과만으로 진행해 이름·주소가 그대로 나가던 문제. 기본은 503 `ner_unavailable`(업스트림 호출 없음), 키별 `ner_fail_open`으로 예전 동작 선택 (`lib/detection.ts`, `lib/guards.ts`, `create-vkey.mjs --ner-fail-open`). NER 서버도 모델 오류를 200 대신 503으로 알림 (`krpii-ner/app/main.py`)
- **일일 예산 하드 한도.** 사용액이 이미 한도를 넘었는지만 보던 소프트 한도(동시 요청이 함께 통과, KV 합산 누락)를 Durable Object `BudgetCounter`의 예약·정산으로 교체. 업스트림 호출 전에 최대 비용을 예약하고, 응답 후 실제 비용으로 정산. OpenAI 요청에 출력 상한이 없으면 예산 키에만 `max_completion_tokens` 주입. `BUDGET` 바인딩이 없으면 예산 키는 503 (`lib/budget.ts`, `lib/budget-counter.ts`, `wrangler.toml`)
- **도구 호출 경로 검사.** Anthropic `tool_result`·`tool_use.input`·`document`, OpenAI `tool_calls` 인자(JSON 문자열), `metadata` 등 그 밖의 필드를 검사하지 않던 문제. 필드를 골라 읽는 대신 본문 전체를 순회 (`lib/body.ts`). 응답의 도구 호출 인자 속 토큰도 복원. 검사할 수 없는 부분(이미지·PDF·thinking)은 `X-KrPII-Unscanned` 헤더로 알림
- **NER 오프셋 단위 불일치.** Python(코드 포인트)과 JS(UTF-16) 차이로 이모지 뒤 인명이 일부 가려지지 않던 문제. 변환 후 글자가 일치하지 않으면 버림
- **같은 PII 값의 탐지되지 않은 다른 출현이 그대로 나가던 문제** (cargo-fuzz 발견). 예: `6@8542574-534197 … 42574-534197`에서 뒤쪽만 계좌로 탐지되고 앞쪽은 숫자가 붙어 그대로 전송. 이제 한 번 PII로 판정된 값(6자 이상)은 요청 전체에서 모든 출현을 같은 토큰으로 가림 (Rust `propagate_known_values`, TS `MaskingSession`)

- **의존성 취약점 정리.** `hono` 4.12 → 4.13.27 (런타임, 권고 16건), `vitest` 2 → 5·`wrangler` 3 → 4 (개발 도구, critical 2건), Rust `cargo update` (`serde_json` 등 3건). `npm audit`·`cargo audit` 0건
- **일일 예산 집행.** `daily_budget_microcents`가 저장만 되고 쓰이지 않던 문제. 응답 usage로 비용을 추정해 하루(KST) 단위로 누적하고, 한도 이상이면 업스트림 호출 전에 429 `budget_exceeded` (`lib/budget.ts`). 패스스루 스트림도 usage를 읽어 반영. 감사 로그 `cost_microcents` 기록
- **공개 데모 엔드포인트 남용 방지.** `/demo/detect`에 클라이언트 IP 단위 rate limit(`DEMO_RATE_LIMITER`, 10회/분)과 파싱 전 본문 크기 제한(256KB)
- **NER 서버 공급망 고정.** `requirements.lock`(sha256 해시) + `--require-hashes`, 모델 커밋 해시 고정 + safetensors만 로드, 실행 시 Hugging Face 오프라인

### Changed
- GitHub Actions를 최신 버전 커밋 SHA로 고정 (Node 20 액션은 2026-06부터 러너에서 실패), 워크플로 토큰 읽기 전용
- CI Node 20 → 22 (vitest 5 요구), wasm-pack·cargo-fuzz는 체크섬 검증 설치 액션으로
- `wrangler.toml` rate limit: `[[unsafe.bindings]]` → `[[ratelimits]]`
- NER 서버를 요청당 한 번만 호출 (본문의 텍스트를 이어 붙여 보내고 위치를 나눔)
- 요청 본문의 모든 텍스트를 먼저 탐지·등록한 뒤 마스킹 — 뒤 메시지에서 탐지된 값이 앞 메시지에서도 가려짐

### Fixed
- NER Docker 이미지가 시작되지 않던 문제 (실행 사용자 홈과 패키지 경로 불일치로 `uvicorn` import 실패). CI에 이미지 기동·추론 스모크 테스트 추가
- Anthropic 가상키로 `/v1/models`를 부르면 실제 Anthropic 키가 OpenAI로 전송되던 문제. 이제 400
- OpenAI 스트림 강등 시 `tool_calls`가 빠지던 문제
- Anthropic 스트림 강등 응답이 SDK에서 빈 메시지가 되던 문제. 실제 Messages 스트림 이벤트 순서(`content_block_*`, `message_delta`)로 재구성 (`lib/sse.ts`)
- Rust `unmask`가 다중 패스여서 복원된 값 안의 토큰 모양 문자열이 다시 치환되던 문제 (proptest 발견)
- 제로폭 문자만 있는 구간에서 `normalize::to_original`이 start > end를 돌려주던 문제 (proptest 발견)

### Added
- 속성 기반 테스트: `krpii-detect/tests/properties.rs` (proptest), `krpii-gateway/tests/properties.test.ts` (fast-check)
- 커버리지 기반 퍼징: `krpii-detect/fuzz/` (cargo-fuzz, `detect`·`mask_roundtrip` 타깃, 발견 입력을 시드로 보존)
- CI: 퍼징 job (타깃당 60초)
- CI 보안 스캔: `security.yml` (cargo audit, npm audit + signatures, pip-audit, gitleaks, zizmor, 매주), `codeql.yml` (JS/TS·Python·Rust·Actions), `dependabot.yml`
- `tests/tool-scan.test.ts`: 도구 호출 경로 12건, 본문 순회 속성 테스트
- `tests/hardening.test.ts`: 데모 rate limit, Anthropic 스트림 형식, 일일 예산 15건
- `tests/hardening.test.ts`: 예산 예약·정산·동시 요청·`BudgetCounter` 단위 테스트, `tests/ner-failure.test.ts`: NER 장애 7건, `krpii-ner/tests/test_detect_failure.py`: 모델 오류 503
- `scripts/create-vkey.mjs --daily-budget-usd`, `KRPII_PRICING` 가격표 설정

## [0.2.0] - 2026-12-15

### Security
- **토큰 복원 테넌트 격리 수정.** 매핑을 클라이언트가 정할 수 있는 `x-request-id` 키로 KV에 저장하고, 메시지마다 토큰 번호를 다시 매겨 덮어쓰던 문제. 프롬프트 인젝션으로 다른 테넌트의 주민번호가 복원되는 것을 재현(`tests/isolation.test.ts`)하고 수정. 자세한 내용은 SECURITY.md
  - 요청당 `MaskingSession` 하나를 모든 메시지가 공유
  - 매핑을 KV에 저장하지 않음 (`MAPPINGS_KV` 바인딩 삭제)
  - 요청 ID는 서버에서 생성
- Stage 3(LLM 폴백) stub 삭제. 원문을 외부 LLM에 보내는 탐지 단계는 두지 않음
- NER 서버에는 Stage 1이 찾은 영역을 `#`로 지운 텍스트만 전송 (인명 재현율도 62.5% → 69.1%)
- NER 서버 API 키 상수 시간 비교
- 감사 로그 `region`에 하드코딩된 `icn` 대신 실제 처리 데이터센터(`request.cf.colo`) 기록

### Fixed
- **krpii-detect가 모든 탐지 호출에서 panic 하던 문제.** `regex`를 `default-features = false`로 쓰면서 유니코드 `\d`·`\s`를 사용해 정규식 컴파일이 실패. CI의 `continue-on-error`가 이를 가리고 있었음
- 붙어 있는 두 PII 중 두 번째를 놓치던 문제 (`010-1234-5678,010-2222-3333`)
- 한글 조사가 바로 붙은 이메일을 놓치던 문제 (`hong@hospital.kr로`)
- 외국인등록번호가 주민등록번호로 분류되던 문제
- 계좌번호: 국민 6-2-6, 우리 4-3-6, 카카오뱅크 4-2-7 형식 미탐지 (재현율 40.6% → 100%)
- 신용카드: 날짜형 주문번호를 카드로 오인 (예측 정밀도 76.7% → 96.6%)
- 은행 약칭 키워드("우리", "하나" 등)가 일반 단어와 겹치던 문제
- `wrangler.toml`이 셸 heredoc으로 감싸져 있어 TOML로 읽히지 않던 문제, `RATE_LIMITER` 바인딩 누락
- Rust → JS 오프셋 단위 불일치 (UTF-8 바이트 → UTF-16)

### Added
- **Rust WASM 게이트웨이 통합.** TypeScript 폴백 제거, WASM 미초기화 시 fail-closed
- 탐지 전 정규화: 제로폭 문자, 전각 숫자, 대시 변형, 숫자 사이 `/ ~ ·`, 한 글자씩 띄운 숫자열 (우회 탐지율 0% → 100%)
- 차세대 여권번호(M123A4567), 070 인터넷전화
- `benchmark/`: 합성 데이터셋 생성기, Presidio 비교, 우회 테스트셋, 채점 스크립트, 결과
- `scripts/create-vkey.mjs`: 가상키 발급, `scripts/demo.mjs`: 터미널 데모
- CI: WASM 빌드, 타입체크, 벤치마크 재현성 검사. `continue-on-error` 제거

### Removed
- 문서의 과장된 문구 ("위반 위험 없이", "데이터 한국 체류", "글로벌 도구가 못 잡는", "< 1ms" 등)
- 저장소에 없는 `krpii-dashboard`, `ARCHITECTURE.md`, `FILE_INDEX.md` 참조, Gemini·결제 등 사업용 로드맵 항목

## [0.1.0] - 2026-05-24

### Added

#### krpii-detect (Rust 라이브러리)
- 한국 PII 정규식 패턴 15종
- 체크섬 알고리즘 (RRN, ARN, BRN, CRN, Luhn)
- 2020.10 이후 RRN fail-safe 처리
- WASM 빌드 설정

#### krpii-gateway (Cloudflare Workers)
- Hono 기반 메인 프록시
- OpenAI 호환 핸들러 (`/v1/chat/completions`, `/v1/models`)
- Anthropic 호환 핸들러 (`/v1/messages`)
- 데모 엔드포인트 (`/demo/detect`)
- 가상키 인증 미들웨어
- 봉투 암호화 (AES-256-GCM)
- D1 감사 로그
- TypeScript 정규식 폴백 (WASM 통합 전)
- 단위 테스트 10/10 통과

#### krpii-ner (Fly.io NER 서버)
- FastAPI 기반
- KoELECTRA-small-v3-modu-ner 모델 통합
- 의료/금융 도메인 룰 11종 (환자ID, 처방, 진단코드 등)
- Modu NER → KrPII 라벨 매핑
- 청크 분할 (긴 텍스트 처리)
- 단위 테스트 13/13 통과

#### krpii-dashboard (Next.js UI) — 이 저장소에는 포함되지 않음
- 5개 페이지: 개요, 가상키, 감사 로그, 요금, 설정
- 한국어 PII 라벨 (PiiBadge 컴포넌트)
- 디자인 시스템: Pretendard + Fraunces + JetBrains Mono
- Supabase 스키마 (RLS 포함)
- 정적 미리보기 (preview.html)

#### krpii-landing (HTML 랜딩)
- 단일 파일, 외부 JS 없음
- Before/After 코드 비교
- 동작 원리 SVG 다이어그램
- 비교표 (vs Lakera/AWS/Presidio)
- 컴플라이언스 매트릭스

### Tested
- ✅ Cloudflare Workers 실제 배포 작동
- ✅ `/demo/detect` 4종 PII 마스킹 (RRN/BRN/PHONE/EMAIL)
- ✅ BRN 체크섬 검증 (220-81-83676 실제 유효 사업자번호)
- ✅ Stage 1 처리 시간 < 1ms

### Not Tested
- ❌ 실제 LLM API 호출 (OpenAI/Anthropic/Gemini)
- ❌ 봉투 암호화/복호화 end-to-end
- ❌ 가상키 발급 흐름
- ❌ NER 서버 + Gateway 통합
- ❌ Supabase 인증
- ❌ 의료 데이터셋 정확도

---

## 기여자

이 프로젝트는 [seoyeon223](https://github.com/seoyeon223)가 시작했습니다.

기여자 목록은 [GitHub Contributors](https://github.com/seoyeon223/krpii/graphs/contributors) 페이지를 참조하세요.
