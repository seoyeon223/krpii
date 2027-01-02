# Security

KrPII Gateway의 보안 모델, 위협 모델, 직접 점검한 결과를 정리한 문서입니다.
"이렇게 동작해야 한다"가 아니라 **코드가 실제로 하는 일**을 기준으로 썼고, 확인한 근거(테스트·파일 위치)를 함께 적었습니다.

- [데이터 흐름](#데이터-흐름)
- [무엇이 어디에 얼마나 남는가](#무엇이-어디에-얼마나-남는가)
- [점검 1: 토큰 복원 격리](#점검-1-토큰-복원-격리-수정-완료)
- [점검 2: 위협 모델 재검토](#점검-2-위협-모델-재검토)
- [위협 시나리오](#위협-시나리오)
- [취약점 보고](#취약점-보고)

---

## 데이터 흐름

```
[클라이언트]
    ↓ TLS
[Cloudflare Worker — 요청을 받은 데이터센터에서 실행]
    ├─ 가상키 인증 (Bearer kp_xxx) → SHA-256 해시로 KEYS_KV에서 메타데이터 조회
    ├─ 봉투 복호화 → 실제 LLM 키 (메모리에서만)
    ├─ Stage 1: Rust/WASM 정규식 + 체크섬 (Worker 안에서 처리)
    ├─ Stage 2 (balanced 모드만): Stage 1 영역을 ###로 지운 텍스트 → NER 서버,
    │          또는 내장 모델 (Worker 안에서 처리, 외부 전송 없음)
    ├─ 마스킹: 요청당 MaskingSession 1개, 토큰 ${TYPE_NNN}
    │          매핑(토큰→원본)은 Worker 메모리에만 존재
    ↓ TLS — 마스킹된 텍스트
[OpenAI / Anthropic]
    ↓ TLS
[Worker: 같은 요청 안에서]
    ├─ 이 요청의 세션이 발급한 토큰만 원본으로 복원
    ├─ 감사 로그 → D1 (메타데이터만)
    ↓ TLS
[클라이언트]
```

## 무엇이 어디에 얼마나 남는가

| 데이터 | 위치 | 형태 | 수명 / 삭제 |
|---|---|---|---|
| 프롬프트 원문 | Worker 메모리 | 평문 | 요청 처리 동안만. 저장하지 않음 |
| **토큰 ↔ 원본 매핑** | **Worker 메모리** | 평문 (프로세스 내부) | **요청 처리 동안만.** KV·D1·로그 어디에도 쓰지 않음. 응답 반환 후 GC 대상 |
| 내장 모델 검사 결과 (`deploy:ner`만) | Worker 메모리 | 텍스트의 HMAC-SHA256, 찾은 위치·유형. **텍스트와 찾은 값은 없음** | isolate가 사라질 때까지 (최대 2,000건). `KRPII_NER_CACHE=off`로 끔 |
| 실제 LLM API 키 | `KEYS_KV` | 봉투 암호화 (AES-256-GCM) | 만료 없음. 키 폐기 시 운영자가 삭제 |
| 가상키 원본 (`kp_...`) | 저장하지 않음 | KV 이름은 SHA-256 해시, 감사 로그에는 별도 ID(`vk_...`) | 발급할 때 한 번만 출력 |
| 가상키 메타데이터 | `KEYS_KV` | 평문 JSON (PII 없음) | 만료 없음 |
| 감사 로그 | D1 `audit_events` | 평문 (PII 없음: 타입·개수·신뢰도·상태·지연·데이터센터) | **자동 삭제 없음.** 보관 기간은 운영자가 정해야 함 (예: Cron Trigger로 90일 초과분 삭제) |
| 콘솔 로그 | Workers Logs (켠 경우) | 요청 메서드·경로, 에러 메시지 | 본문·PII는 로그에 쓰지 않음 |

설치형(Node)은 저장 위치가 다르다: 실제 LLM 키는 시크릿 파일(평문, 파일 권한으로 보호), 가상키 메타데이터는 `data/keys.json`(관리자 서비스를 쓰면 PostgreSQL), 감사 로그는 `data/audit.jsonl`. 감사 로그 파일은 서버 계정이 고칠 수 있다. 수정 방지가 필요하면 관리자 서비스를 쓴다.

관리자 서비스(`krpii-admin`)를 쓰는 설치형은 다음과 같다.

- 가상키 원본은 발급 응답에 한 번만 나오고 DB에는 SHA-256 해시만 저장한다. 게이트웨이가 받아 가는 것도 해시와 정책뿐이며, 실제 LLM 키는 관리자 서비스를 거치지 않는다.
- 내부 API(`app/internal.py`)는 별도 포트에서 32자 이상의 서비스 키로 인증한다. 암호화되지 않은 HTTP이므로 포트를 외부에 열지 말고 내부망에만 둔다.
- 게이트웨이는 받은 정책을 메모리에만 둔다. 마지막으로 받은 지 5분이 지나거나 재시작 뒤 한 번도 받지 못했으면 모든 요청을 503으로 막는다. 끊긴 동안 폐기한 키는 최대 5분까지 통할 수 있다.
- 요청 기록은 게이트웨이 디스크(`data/outbox/`)에 먼저 쓴 뒤 보낸다. 디스크에 쓰지 못하면 그 요청은 500이 된다. 저장이 확인되면 지운다. 보내기 전(보통 1초, 끊기면 그동안)에는 게이트웨이 서버 계정이 고칠 수 있다.
- 저장된 기록은 앱 계정이 고치거나 지울 수 없다. 보존 기간(기본 90일, 최소 30일)이 지난 기록만 별도 계정이 지우고, 몇 건을 지웠는지 변경 기록에 남긴다. DB 슈퍼유저와 `krpii_owner`는 막지 못한다.
- 기록에는 유형과 건수만 있고 원문은 없다. 연동 테스트가 번호류 13종을 동작·위치별로 보낸 뒤 모든 테이블과 프로세스 로그에서 원문을 검색한다 (`krpii-admin/integration/test_gateway.py`).
- 기록하지 않는 요청: 인증 실패(401), 분당 제한(429), JSON이 아닌 본문(400), 정책을 받지 못해 막은 요청(503). 모두 LLM에 보내기 전에 거부된다.
- PostgreSQL은 제약 위반이 나면 그 행의 값을 서버 로그에 쓴다. 요청 기록은 DB에 보내기 전에 형식을 확인해 이 경로를 피하지만, 같은 이메일로 사용자를 만들면 그 이메일이 DB 로그에 남을 수 있다. Docker Compose 설치는 DB 로그에서 행의 값과 SQL 문을 뺀다.
- Docker Compose 설치는 컨테이너마다 필요한 시크릿만 준다. 내부 API와 DB 포트는 열지 않고, 게이트웨이는 DB에 닿지 않는다. 앱 컨테이너는 root가 아니고 읽기 전용이다. `secrets/`의 파일은 평문이며 디렉터리 권한(700)으로 보호한다.
- 기본 설치는 `127.0.0.1`에만 열리고 HTTPS가 없다. 다른 컴퓨터에 열 때는 HTTPS 프록시와 `KRPII_COOKIE_SECURE=true`가 필요하다.
- 관리 화면은 CSP로 외부·인라인 스크립트를 막는다. 모든 변경은 CSRF 토큰을 확인한다.
- 팀 관리자는 자기 팀 정책을 약하게 바꿀 수 있다(주민번호 기본 차단 포함).
- `fast` 키는 이름·주소처럼 모델이 필요한 유형을 찾지 못하므로 그 유형의 차단 정책도 적용되지 않는다.

근거: [`krpii-gateway/src/lib/masking.ts`](./krpii-gateway/src/lib/masking.ts), [`tests/isolation.test.ts`](./krpii-gateway/tests/isolation.test.ts)의 "매핑 수명" 테스트 (요청 후 KV에 새 키가 생기지 않음을 확인).

### 봉투 암호화 (실제 LLM 키에만 사용)

```
KRPII_MASTER_KEY (KEK, 32바이트, Cloudflare Secret)
        │  AES-256-GCM으로 DEK 암호화
        ↓
DEK (암호화할 때마다 새로 생성하는 32바이트 랜덤 키)
        │  AES-256-GCM으로 평문 암호화
        ↓
[version | dek_iv | enc_dek_len | enc_dek | ct_iv | ciphertext] → base64 → KEYS_KV
```

- 키 유도(HKDF)는 쓰지 않는다. DEK는 매번 `crypto.getRandomValues`로 생성한다. ([`crypto.ts`](./krpii-gateway/src/lib/crypto.ts))
- Cloudflare는 마스터 키(Secret)와 Worker 메모리를 모두 다룬다. **봉투 암호화는 KV 저장소 유출에 대한 방어이지, Cloudflare 자체로부터 숨기는 장치가 아니다.**

### 키 회전

현재 코드는 마스터 키를 하나만 읽는다. 회전하려면 기존 가상키를 모두 새 키로 다시 암호화해야 한다.

1. 새 키 생성: `openssl rand -base64 32`
2. 기존 키로 복호화 → 새 키로 암호화해 `KEYS_KV` 값을 교체 (`scripts/create-vkey.mjs`의 `encryptEnvelope` 재사용)
3. `wrangler secret put KRPII_MASTER_KEY`로 새 키 등록 후 배포

토큰 매핑을 더 이상 저장하지 않으므로, 예전 문서의 "TTL 1시간 대기"는 필요 없다. 두 키를 동시에 받는 무중단 회전(`KEK_VERSION` 활용)은 미구현이다.

---

## 점검 1: 토큰 복원 격리 (수정 완료)

### 질문

게이트웨이는 LLM 응답 속 `${RRN_001}` 같은 토큰을 원본으로 되돌린다. 공격자가 프롬프트 인젝션으로 LLM이 `${RRN_001}`을 출력하게 만들면, **다른 요청이나 다른 테넌트의 매핑으로 복원돼 남의 주민번호가 나갈 수 있는가?**

### 결론: v0.1.0에서는 그랬다

실제 핸들러를 메모리 mock(KV·D1·업스트림)으로 돌리는 재현 테스트 [`tests/isolation.test.ts`](./krpii-gateway/tests/isolation.test.ts)를 먼저 작성했다. 수정 전 코드에서 결과는 **5개 중 5개 실패**였다.

| 시나리오 | 수정 전 결과 |
|---|---|
| 한 요청 안 두 메시지에 서로 다른 주민번호 | 둘 다 `${RRN_001}`로 마스킹됨. LLM이 두 사람을 구분 못 하고, 복원은 **마지막 메시지 값**으로 |
| 공격자가 피해자와 같은 `x-request-id`로 요청, 인젝션으로 `${RRN_001}` 출력 (기밀성) | 공격자 응답: `leak=800101-1234567` — **피해자 주민번호 유출** |
| 위와 반대 순서 (무결성) | 피해자 응답에 **공격자가 넣은 값**이 복원됨 (`확인된 번호: 750505-1111111`) |
| 클라이언트가 보낸 `x-request-id`를 내부 식별자로 사용 | 그대로 사용 |
| 매핑이 KV에 남음 | `MAPPINGS_KV`에 1시간 저장 |

### 원인

1. **매핑 키를 클라이언트가 정할 수 있었다.** `auth.ts`가 `x-request-id` 헤더를 그대로 요청 ID로 쓰고, 매핑을 `mapping:{request_id}` 키로 KV에 저장했다. 테넌트(가상키) 구분이 키에 없었다.
2. **메시지마다 토큰 번호를 1부터 다시 매기고 같은 키에 덮어썼다.** `mask()`를 메시지별로 새로 호출하고 매번 `storeMappingEncrypted()`로 덮어썼다. 그래서 한 요청 안에서도 `${RRN_001}`이 여러 사람을 가리켰다.
3. 두 요청이 같은 키를 쓰면, 저장과 조회 사이에 상대 요청이 끼어드는 순간 매핑이 뒤바뀐다. 테스트는 업스트림 호출을 기다리는 동안 다른 요청을 끝까지 처리하는 방식으로 이 끼어들기를 결정적으로 재현한다. KV는 최종 일관성 저장소라 실제 환경에서는 더 넓은 창이 생긴다.

### 수정

| 변경 | 파일 |
|---|---|
| 요청당 `MaskingSession` 하나를 system·모든 메시지가 공유. 같은 값은 같은 토큰, 다른 값은 항상 다른 토큰 | `src/lib/masking.ts`, `handlers/*.ts` |
| **매핑을 저장하지 않는다.** 복원은 같은 요청 안에서 1회만 일어나므로 메모리로 충분. `MAPPINGS_KV` 바인딩 삭제 | `masking.ts`, `types/index.ts`, `wrangler.toml` |
| 요청 ID는 항상 서버에서 `crypto.randomUUID()`로 생성 | `middleware/auth.ts` |
| 복원은 세션이 발급한 토큰만, 단일 패스로 (복원된 값 안의 토큰 모양 문자열은 다시 치환하지 않음) | `masking.ts` `unmask()` |

수정 후 같은 테스트 5개가 모두 통과한다. `npm test`로 CI에서 계속 검증한다.

### 남는 위험 (같은 요청 안)

매핑이 요청 범위로 격리되었으므로, 인젝션으로 복원할 수 있는 값은 **그 요청에 들어 있던 PII뿐**이고 결과는 그 요청을 보낸 클라이언트에게만 간다. 다만 앱이 신뢰할 수 없는 제3자 텍스트(예: 받은 이메일)를 사용자 PII와 **같은 요청에** 섞어 보내고, LLM 응답을 다시 제3자에게 보여준다면 앱 쪽에서 유출이 생길 수 있다. 이 경우는 `block_on_pii` 사용이나 요청 분리를 권장한다.

---

## 점검 2: 위협 모델 재검토

### Stage 3 (LLM 폴백) — 삭제

v0.1.0 문서는 "thorough 모드 = Stage 3 LLM 폴백, 최대 정확도"라고 설명했지만 코드는 빈 배열을 돌려주는 stub이었다. 그리고 **PII를 찾으려고 원문을 외부 LLM에 보내면, 게이트웨이가 막으려는 유출을 탐지 단계에서 일으킨다.**

- Stage 3을 코드와 문서에서 제거했다. `thorough`는 하위 호환을 위해 `balanced`와 같게 동작한다.
- 다시 넣는다면 **게이트웨이와 같은 신뢰 경계 안의 로컬 모델**이어야 한다(예: 같은 사내망의 자체 호스팅 모델). 외부 API로 보내는 구현은 받지 않는다.

### NER 서버 위치 — "데이터 한국 체류" 문구 삭제

| 확인 항목 | 사실 |
|---|---|
| 배포 리전 | `krpii-ner/fly.toml`의 `primary_region = "nrt"` — **도쿄**. Fly.io에는 한국 리전이 없다 |
| 보내는 데이터 | v0.1.0: **원문 전체**(주민번호·카드번호 포함). v0.2.0: Stage 1이 찾은 영역을 같은 길이 `#`로 지운 텍스트. 이름·주소·문맥은 여전히 전송된다 |
| 서버 로그 | uvicorn `--no-access-log`(Dockerfile), 애플리케이션은 본문·탐지 결과를 로그에 쓰지 않음, 예외는 스택만. Fly.io는 stdout만 수집 |
| 인증 | `X-API-Key`, 상수 시간 비교(`hmac.compare_digest`)로 변경 |
| 장애 시 | 처음에는 **부분 fail-open**이었다(NER이 실패하면 Stage 1 결과만으로 진행해 이름·주소가 그대로 나감). 지금은 기본이 **fail-closed**: 503 `ner_unavailable`, 업스트림 호출 없음. 키에 `ner_fail_open=true`를 둔 경우에만 예전처럼 진행 ([점검 7](#점검-7-남아-있던-두-가지-ner-장애--예산-한도)) |

Stage 1 영역을 지우고 보내도 정확도는 떨어지지 않았다. 오히려 인명 재현율이 62.5% → 69.1%로 올랐다(숫자열이 모델을 덜 헷갈리게 함, [benchmark](./benchmark/README.md)).

**한국 밖으로 텍스트가 나가면 안 되는 환경**에서는 `fast` 모드를 쓰거나, 내장 모델(아래)을 쓰거나, `krpii-ner` 이미지를 국내 리전(AWS 서울, NCP 등)에 직접 띄우고 `NER_SERVICE_URL`을 바꾼다.

### 내장 모델 — Stage 2를 Worker 안에서 처리

`npm run deploy:ner`로 배포하면 이름·주소 모델(newmean-ai/pii small)이 Worker 안에서 돈다. 탐지를 위해 텍스트를 다른 서버로 보내지 않는다. Worker 자체가 어느 나라에서 도는지는 별개 문제다(다음 절).

- **공급망**: SDK는 npm 정확한 버전과 lockfile 해시로, 모델·토크나이저는 SDK에 적힌 SHA-256으로 빌드 때 확인한다(`scripts/build-ner.mjs`). SDK는 WASM을 실행 중에 컴파일하는데 Workers가 이를 막으므로, 그 부분만 바꾼 사본을 빌드 때 만든다. 바꿀 자리를 정확히 한 번 찾지 못하면 빌드가 실패한다.
- **fail-closed**: 모델을 올리지 못하면 503. CPU 한도에 걸릴 만큼 긴 요청(기본 30,000자 초과)은 검사하지 않고 413으로 거절한다. `ner_fail_open` 키는 두 경우 모두 Stage 1만으로 진행한다.
- **결과 재사용**(`lib/ner-cache.ts`): 대화 기록을 매번 다시 검사하지 않도록 텍스트별 결과를 isolate 메모리에 둔다. HMAC 키는 isolate마다 새로 만드는 난수이고, 가상키마다 따로 쓰므로 응답 시간으로 다른 사용자의 글을 짐작할 수 없다. 같은 가상키를 여러 사람이 함께 쓰면 그들 사이에서는 짐작할 수 있다.
- **일반 단어 거르기**(`lib/name-filter.ts`)는 가리지 않는 쪽으로 움직이므로 좁게 잡았다. 실제 이름으로도 쓰이는 말은 목록에 넣지 않았고, KLUE 문장에서 이 필터 때문에 놓친 이름은 없었다.
- **남은 위험**: 실제 문장에서는 NER 서버보다 이름을 더 놓친다([측정](./benchmark/README.md#실제-문장으로-재기--klue)).

### Cloudflare 쪽 데이터 위치

- Worker는 **요청을 받은 데이터센터**에서 실행된다. 한국 사용자라도 요금제·통신사 라우팅에 따라 한국 밖 데이터센터(예: 도쿄, 홍콩)에서 처리될 수 있다. 감사 로그의 `region`은 이제 하드코딩된 `icn`이 아니라 실제 `request.cf.colo`를 기록하므로, 운영자가 실제 처리 위치를 확인할 수 있다.
- KV는 전 세계에 복제되는 저장소다. 지금 KV에는 암호화된 LLM 키와 가상키 메타데이터만 있고 PII는 없다.
- LLM 제공자(OpenAI·Anthropic)는 해외에 있다. 마스킹된 텍스트(인명·주소·간접 식별자 포함 가능)는 그쪽으로 간다.

그래서 README의 "데이터 한국 체류" 문구를 삭제했다. 정확한 표현은 이렇다: **fast 모드에서 Stage 1이 잡은 PII 원본은 Worker 메모리 밖으로 나가지 않는다.**

### 매핑 데이터의 수명

[위 표](#무엇이-어디에-얼마나-남는가) 참고. 요약하면 v0.1.0에서는 "봉투 암호화해서 KV에 1시간"이었고, v0.2.0에서는 **요청 메모리에서만 존재하고 어디에도 저장하지 않는다.** 저장하지 않으면 암호화·TTL·삭제 정책이 필요 없고, 점검 1의 격리 문제도 함께 사라진다.

### 간접 식별 (준식별자) — 해결하지 못한 한계

주민번호·전화번호 같은 **직접 식별자**만 가리면 문장에 남은 정보로 사람을 특정할 수 있다.

> "80년생 남성, 강남구 거주, 3월 15일 ○○병원 입원, 희귀질환 △△ 진단"

- 생년·성별·거주지 같은 준식별자는 조합되면 강력한 식별자가 된다. 미국 인구의 약 87%가 우편번호·생년월일·성별 세 가지만으로 특정된다는 연구가 있다(L. Sweeney, 2000).
- 이 게이트웨이는 날짜·나이·성별·질병명·직업·기관명을 **가리지 않는다.** 가리면 LLM이 할 일을 못 하기 때문이다(예: "80년생 환자의 처방 검토"에서 나이를 지우면 의미가 없다).
- 따라서 게이트웨이를 통과한 텍스트를 PIPA상 **가명정보로 간주하면 안 된다.** 가명정보는 재식별 가능성 검토와 적정성 평가가 별도로 필요하다.
- 실무에서 쓸 수 있는 완화책 (모두 미구현):
  - 일반화: `1980-03-15` → `1980년대`, `강남구 역삼동` → `서울`
  - 준식별자가 여러 개 겹친 요청에 경고 헤더 또는 차단
  - 희귀 질환·소규모 기관처럼 표본이 작은 값에 대한 별도 정책

### 의도적 우회

[benchmark/README.md의 우회 테스트셋](./benchmark/README.md#우회-테스트셋--evasionpy) 참고. 제로폭 문자·전각 숫자·구분자 변경·띄어쓰기 삽입은 정규화로 막았고(0% → 100%), 유사 문자·한글 숫자·base64·분할 전송은 막지 못한다(0%). **이 게이트웨이는 실수로 붙여넣은 PII를 막는 도구이지, 악의적인 사용자로부터 데이터를 지키는 DLP가 아니다.**

---

## 점검 3: 퍼징 · 속성 테스트로 찾은 결함

예시 테스트는 "내가 생각한 입력"만 검사한다. 탐지·마스킹·복원 코드에 **어떤 입력에서도 성립해야 하는 불변식**을 정하고, 무작위·커버리지 기반 입력으로 깨뜨려 봤다.

| 도구 | 위치 | 불변식 |
|---|---|---|
| proptest (Rust) | `krpii-detect/tests/properties.rs` | 오프셋 유효·겹침 없음, 마스킹→복원 = 원문, 마스킹 결과에 원본 값 없음, 복원은 단일 패스, 체크섬 유효 PII는 어떤 문장에 넣어도 탐지, 전각·제로폭 변형도 탐지, UTF-16 오프셋이 원문과 일치 |
| cargo-fuzz (libFuzzer) | `krpii-detect/fuzz/` | 위와 같은 불변식을 임의 바이트열로 (패닉 포함) |
| fast-check (TS) | `krpii-gateway/tests/properties.test.ts` | WASM 경계(짝 없는 서로게이트 포함) 오프셋, 여러 메시지에 걸친 `MaskingSession` 토큰 일관성, 다른 세션 토큰 미복원 |

찾은 결함 4건 (모두 수정, 최소 반례는 회귀 테스트와 퍼징 시드로 보존):

| # | 발견 | 결함 | 영향 | 수정 |
|---|---|---|---|---|
| 1 | proptest | Rust `unmask`가 토큰마다 `replace`를 반복 → 복원된 값 안의 토큰 모양 문자열이 다시 치환됨 (최소 반례: 매핑 3개 연쇄) | 복원 결과 변조 | 왼쪽→오른쪽 단일 스캔 |
| 2 | proptest | 제로폭 문자만 있는 구간에서 `normalize::to_original`이 start > end 반환 (`"\u{200b}"`) | 슬라이스 패닉 가능 | 빈 구간 처리 |
| 3 | cargo-fuzz | **같은 값이 한 곳에서는 탐지되고 다른 곳에서는 앞에 숫자가 붙어 탐지되지 않으면, 탐지되지 않은 쪽이 그대로 나감** (`6@8542574-534197 … 42574-534197`) | **PII 누출** | 한 번 PII로 판정된 값은 텍스트(게이트웨이에서는 요청 전체)의 모든 출현을 같은 토큰으로 가림 |
| 4 | cargo-fuzz | 3의 수정에서 겹치는 출현을 놓침 (`match_indices`는 겹치는 출현을 건너뜀) | PII 누출 | 한 글자씩 전진하며 검색 |

3번이 가장 중요하다. 탐지 규칙의 경계 검사(앞뒤가 숫자면 거부)는 오탐을 줄이려고 넣은 것인데, 그 때문에 **이미 알고 있는 값**까지 놓쳤다. 값 전파는 6자 이상인 값에만 적용한다(짧은 인명까지 전파하면 평범한 단어가 가려진다).

재현:

```bash
cd krpii-detect && PROPTEST_CASES=20000 cargo test --release --test properties
cd krpii-detect/fuzz && cargo +nightly fuzz run mask_roundtrip seeds -- -max_total_time=300
cd krpii-gateway && FC_NUM_RUNS=20000 npm test
```

---

## 점검 4: 도구 호출 경로 (tool_result · tool_use · 그 밖의 필드)

### 질문

에이전트형 사용에서 PII가 가장 많이 실리는 곳은 사용자가 친 문장이 아니라 **도구 실행 결과**다 (고객 DB 조회, CRM API 응답). 게이트웨이가 이 경로를 검사하는가?

### 결론: 일부만 검사했다

v0.2.0은 필드를 골라서 읽었다. Anthropic은 `system`과 `type: "text"` 블록, OpenAI는 메시지의 `content`(문자열과 text 파트)만 봤다.

| 경로 | v0.2.0 | 지금 |
|---|---|---|
| OpenAI `role: "tool"` 결과 (문자열) | 검사 | 검사 |
| OpenAI 이전 턴 `tool_calls[].function.arguments` (JSON 문자열) | **안 함** | 파싱해서 안쪽 값 검사, 다시 직렬화 |
| Anthropic `tool_result` (문자열·블록 배열) | **안 함** | 검사 |
| Anthropic 이전 턴 `tool_use.input` | **안 함** | 검사 (숫자 값 포함) |
| Anthropic `document` 텍스트 | **안 함** | 검사 |
| `metadata`, `tools[].description` 등 그 밖의 필드 | **안 함** | Stage 1으로 검사 |
| 응답의 `tool_use.input` / `tool_calls` 인자 속 토큰 | 복원 안 함 (도구가 `${PHONE_MOBILE_001}`로 실행됨) | 복원 |
| OpenAI 스트림 강등 시 `tool_calls` | **누락** (도구 호출이 사라짐) | 포함 |

### 수정

필드를 골라 읽는 대신 **본문 전체를 순회**한다 (`krpii-gateway/src/lib/body.ts`). API에 새 필드가 생겨도 기본으로 검사되게 하려는 것이다.

- `messages`·`system` 아래의 문자열은 Stage 1 + NER, 그 밖의 문자열과 모든 숫자는 Stage 1만.
- 숫자 값도 문자열로 보고 검사한다. `{"card": 4532015112830366}`은 `{"card": "${CREDIT_CARD_001}"}`이 된다.
- 프로토콜 식별자(`type`, `id`, `tool_use_id`, `model`, 도구 이름 등)는 API가 정한 자리에서만 건너뛴다. 이름을 사용자가 정하는 `tool_use.input`, `arguments`, `metadata` 안에서는 이름과 상관없이 모두 검사한다.
- **NER은 요청당 한 번만 호출한다.** 도구 인자 값마다 NER을 부르면 요청 하나가 수백 번의 네트워크 호출이 되므로, 텍스트를 이어 붙여 보내고 결과를 텍스트별 위치로 나눈다.
- 모든 텍스트를 먼저 탐지하고 값을 등록한 뒤 마스킹한다. 그래서 앞 메시지에 탐지되지 않는 모양으로 나온 값도, 뒤의 `tool_result`에서 탐지되면 함께 가려진다.

### 검사하지 않는 것

응답 헤더 `X-KrPII-Unscanned`(예: `image/png,thinking`)로 클라이언트에 알린다.

- **base64 이미지·PDF·오디오, base64 `data:` URL.** 이미지 속 글자(OCR)는 범위 밖이다. 정해진 필드에 있고 값 전체가 base64 모양일 때만 건너뛴다. `data:`로 시작하는 글은 검사한다.
- **`thinking` 블록.** 서명이 붙어 있어 고치면 API가 거절한다. 모델이 마스킹된 입력만 보고 만든 내용이고, 응답 복원에서도 thinking은 제외한다. 복원하면 클라이언트가 다음 턴에 원본이 든 thinking을 그대로 돌려보내고, 요청 쪽에서는 thinking을 검사하지 않으므로 원본이 업스트림으로 나간다.
- **JSON 키 이름.** 값만 검사한다.
- **2^53을 넘는 JSON 숫자.** `JSON.parse`가 반올림하므로 원래 숫자로 검사할 수 없다. 16자리 카드번호는 문자열로 보내야 한다.

### 함께 고친 것: NER 오프셋 단위

NER 서버(Python)는 위치를 코드 포인트 단위로, 게이트웨이(JS)는 UTF-16 단위로 센다. 이름 앞에 이모지가 있으면 마스킹 위치가 밀려서 **이름 일부가 그대로 나갔다**. 이제 단위를 변환하고, 변환한 위치의 글자가 NER이 돌려준 값과 다르면 버린다.

재현: `krpii-gateway/tests/tool-scan.test.ts`. 검사 범위를 v0.2.0처럼 되돌리면 12개 중 7개가 실패한다. `tests/properties.test.ts`에는 임의 깊이 JSON의 임의 위치에 PII를 넣고, 나가는 본문에 값이 없는지와 복원하면 원래 본문으로 돌아오는지를 확인하는 속성 테스트를 두었다.

---

## 점검 5: 의존성 · 공급망

CI 보안 스캔을 붙이기 전에 로컬에서 먼저 돌려 본 결과다 (2026-12-15).

| 스캔 | 결과 | 조치 |
|---|---|---|
| `npm audit` (krpii-gateway) | **17건** (critical 2, high 12, moderate 3) | 아래 |
| └ 런타임 의존성 `hono` 4.12.22 | high: 권고 16건 | 4.13.27로 올림 (메이저 변경 없음) |
| └ 개발 도구 `vitest` 2 (tinypool), `wrangler` 3 (ws, zod 등) | critical 2 포함 | vitest 5, wrangler 4로 올림. 테스트·타입체크·번들 빌드 재확인 |
| `cargo audit` (krpii-detect) | **3건** (`serde_json` 1.0.150 등) | `cargo update` → 0건. 탐지 결과(벤치마크 예측 파일)는 바이트 단위로 동일 |
| `pip-audit` (krpii-ner) | 검사 불가: 버전 범위(`>=`)만 있어 빌드마다 설치 버전이 달랐다 | `requirements.lock` 생성 (버전 + sha256 해시), Dockerfile에서 `--require-hashes`로 설치 → 0건 |
| NER 모델 | `main` 브랜치를 그대로 받음: 저장소가 바뀌면 다음 빌드에 그대로 들어온다. `pytorch_model.bin`(pickle)도 로드 가능 | 커밋 해시 고정, `use_safetensors=True`, 실행 이미지는 `HF_HUB_OFFLINE=1` |
| GitHub Actions | `actions/checkout@v4` 등 태그 참조, Node 20 런타임 | 최신 버전을 커밋 SHA로 고정. Node 20 액션은 2026-06부터 러너에서 실패하므로 기존 CI는 그대로 올리면 빨간불이었다 |
| 워크플로 권한 | 기본 토큰 권한, 체크아웃 자격증명 유지 | `permissions: contents: read`, `persist-credentials: false`. zizmor·actionlint 0건 |
| NER Dockerfile | lock으로 빌드해 실제로 띄워 보니 **컨테이너가 시작되지 않았다**. 실행 사용자 홈이 `/app`이라 `/home/krpii/.local`에 복사한 패키지를 Python이 찾지 못함 (`No module named 'uvicorn'`). lock과 무관한 기존 결함이었고, 이미지를 빌드·기동하는 검사가 없어 드러나지 않았다 | `PYTHONUSERBASE` 지정. CI에 이미지 빌드 → 기동 → 인증(401) → 추론 스모크 테스트 추가 |
| `wrangler.toml` | rate limit을 `[[unsafe.bindings]]`로 선언 | wrangler 4 정식 `[[ratelimits]]` 바인딩 |

`hono` 권고 16건 중 이 게이트웨이에 실제로 해당하는 것은 적다. AWS Lambda 어댑터, JSX, `serve-static`, SSG는 쓰지 않는다. 쓰는 것은 `cors`(credentials 없이 `origin: '*'`), `logger`, 라우팅이다. 그래도 해당 여부를 하나씩 따지기보다 패치 버전으로 올리는 편이 싸고, 판단이 틀릴 위험도 없다.

### CI에 붙인 것

| 워크플로 | 내용 | 실행 |
|---|---|---|
| `security.yml` | `cargo audit --deny warnings`, `npm audit --audit-level=moderate` + `npm audit signatures`, `pip-audit --strict`, gitleaks(커밋 이력 전체), zizmor(워크플로 보안) | 푸시, PR, 매주 월요일 |
| `codeql.yml` | CodeQL `security-extended`: JS/TS, Python, Rust, Actions | 푸시, PR, 매주 월요일 |
| `dependabot.yml` | cargo(2곳), npm, github-actions, docker. 마이너·패치는 생태계별로 묶음 | 매주 |

매주 다시 돌리는 이유: 코드가 그대로여도 새 취약점은 공개된다. 이번에 찾은 `serde_json` 권고는 열흘 전(2026-12-06)에 공개된 것이다.

## 점검 6: 남용 방지 · 스트림 형식 (남은 결함 3건)

점검 1~5를 마치고 남겨 둔 작은 결함 3건이다. 셋 다 "설정값이나 엔드포인트는 있는데 실제로는 동작하지 않는" 종류였다.

| 결함 | 영향 | 조치 | 테스트 |
|---|---|---|---|
| **공개 데모 키에 제한 없음.** `/demo/detect`의 `X-Demo-Key`는 README에 적힌 공개 값이라 인증 역할을 못 한다. 요청 횟수 제한이 가상키 단위(`RATE_LIMITER`)에만 있어서 데모 경로는 무제한이었고, 본문은 다 읽고 파싱한 뒤에야 50,000자 제한을 봤다 | 누구나 큰 본문을 계속 보내 Worker CPU 시간(비용)과 가용성을 소모. LLM 호출·실제 키는 없어서 키 유출·과금은 해당 없음 | 클라이언트 IP(`CF-Connecting-IP`) 단위 `DEMO_RATE_LIMITER` (10회/분). 본문은 파싱 전에 256KB로 자름 (`Content-Length`를 믿지 않고 실제 바이트도 확인) | IP별 카운트·429, 키가 틀리면 카운트도 안 씀, 413 2건 |
| **Anthropic 스트림 강등 형식 오류.** PII가 있으면 스트리밍을 끄고 받은 뒤 SSE로 다시 보내는데, 완성된 메시지를 `message_start` 하나에 넣고 `message_stop`으로 끝냈다 | Anthropic SDK는 `message_start`의 content를 버리고 `content_block_*` 이벤트만 누적한다. **PII가 든 요청일수록 클라이언트가 빈 응답을 받았다** (도구 호출도 사라짐) | 실제 스트림 순서로 재구성: `message_start`(빈 content) → 블록마다 `content_block_start`/`delta`/`stop` (`text_delta`, `input_json_delta`, `thinking_delta`·`signature_delta`) → `message_delta`(stop_reason, usage) → `message_stop` (`lib/sse.ts`) | SDK 누적 방식을 그대로 구현한 테스트로 원래 응답(text·tool_use·thinking)과 같은지 비교 |
| **일일 예산 미집행.** 가상키에 `daily_budget_microcents` 필드가 있었지만 읽는 코드가 없었고, 감사 로그의 비용도 늘 `null`이었다 | 가상키가 도용되면(T6) 비용 상한이 rate limit(60회/분)뿐 | 응답 usage로 비용을 추정해 KV에 하루(KST) 단위로 누적, 한도 이상이면 **업스트림 호출 전에** 429 `budget_exceeded`. 패스스루 스트림도 바이트는 그대로 넘기면서 usage만 읽어 반영(OpenAI는 예산이 있는 키에만 `stream_options.include_usage`를 켬). 감사 로그 `cost_microcents`도 채움 (`lib/budget.ts`) | 누적·한도 차단·업스트림 미호출, 키별 분리, 스트림 2종, 예산 없는 키는 기록·본문 변경 없음 |

**예산의 한계 (이 시점에 남은 것):**
- 소프트 한도였다. 진행 중인 요청은 끝까지 처리하므로 마지막 요청만큼 넘을 수 있었고, KV는 원자적 증가가 없어서 동시에 끝난 요청끼리 합산이 일부 빠질 수 있었다. → [점검 7](#점검-7-남아-있던-두-가지-ner-장애--예산-한도)에서 Durable Object 예약 방식으로 바꿨다.
- 비용은 **추정치**다. 가격표(`KRPII_PRICING`)를 넣지 않으면 모든 모델을 비싼 기본 단가(입력 $15, 출력 $75 / 100만 토큰)로 계산한다. 과대 추정이면 예산이 일찍 닫힐 뿐이라 안전한 쪽으로 틀리게 했다.
- 업스트림 오류 응답과 usage가 없는 스트림은 비용 0으로 봤다. (점검 7 이후: usage를 모르면 예약액 전체로 계산)

검증: 수정을 되돌리면(예산 확인·데모 rate limit 제거) 해당 테스트가 실패하는 것을 확인했다.

---

## 점검 7: 남아 있던 두 가지 (NER 장애 · 예산 한도)

점검 2와 점검 6에서 "남은 위험"으로 적어 두고 넘어간 두 가지를 고쳤다. 둘 다 '고쳤다'고 쓰기에는 부족했다.

### NER 장애 시 fail-closed

| | 이전 | 지금 |
|---|---|---|
| 게이트웨이 (`lib/detection.ts`) | NER 호출이 실패하면 로그만 남기고 빈 결과 → Stage 1 결과로 진행. 이름·주소가 그대로 업스트림에 감 | 기본은 `NerUnavailableError` → 503 `ner_unavailable`, **업스트림 호출 없음**, 감사 로그 `blocked_reason=ner_unavailable` (`lib/guards.ts`). 가상키에 `ner_fail_open=true`일 때만 예전 동작 (`create-vkey.mjs --ner-fail-open`) |
| NER 서버 (`krpii-ner/app/main.py`) | 모델이 예외를 던져도 도메인 룰 결과만 담아 **200**. 게이트웨이는 이것을 정상 결과로 받아서 위 처리조차 타지 않았다 | 503. `/detect/batch`도 같다 |
| `NER_SERVICE_URL` 미설정 | balanced 키도 조용히 Stage 1만 | 503 (설정 누락도 장애로 본다) |

`fast` 모드(새 키의 기본값)는 NER을 부르지 않으므로 영향이 없다. balanced 키는 NER이 내려가 있으면 요청이 실패하는 대신 이름이 새지 않는다. 가용성이 더 중요하면 키 단위로 fail-open을 고를 수 있게 남겼다.

테스트: `tests/ner-failure.test.ts` (연결 실패·500·URL 미설정 → 503·업스트림 0회, Anthropic 경로, fail-open 키, fast 키), `krpii-ner/tests/test_detect_failure.py` (모델 예외 → 503, batch 포함). 각각 수정을 되돌리면 실패하는 것을 확인했다.

### 예산: 소프트 한도 → 하드 한도 (Durable Object 예약·정산)

이전 방식은 요청 전에 "오늘 쓴 돈이 이미 한도 이상인가"만 봤다. 한도 바로 아래에서 비싼 요청 여러 개를 동시에 보내면 전부 통과했고, 합산도 KV read-add-write라 동시 요청끼리 덮어쓸 수 있었다.

지금은 가상키마다 Durable Object(`BudgetCounter`, `lib/budget-counter.ts`) 하나가 그날의 `spent`(확정 사용액)와 `reserved`(진행 중인 요청의 예약액)를 가진다.

1. **예약** (업스트림 호출 직전, `lib/guards.ts`): 이 요청이 쓸 수 있는 **최대 비용**을 계산해서 `spent + reserved + 최대 비용 ≤ 한도`일 때만 `reserved`에 더한다. 넘으면 429 `budget_exceeded`, 업스트림 호출 없음. 확인과 증가는 DO 안에서 `await` 없이 한 번에 실행되므로 동시 요청이 서로 끼어들 수 없다.
2. **정산** (응답 후, `lib/audit.ts`): 예약을 빼고 실제 비용을 `spent`에 더한다. 업스트림 오류는 0, usage를 알 수 없으면 예약액 전체.

최대 비용 = (보낼 본문의 UTF-8 바이트 수 + 2000) × 입력 단가 + 최대 출력 토큰 × 출력 단가.
- 토큰 하나는 1바이트 이상이므로 바이트 수는 입력 토큰의 상한으로 쓸 수 있다. 2000은 시스템 프롬프트·도구 정의 같은 공급자 쪽 오버헤드 여유분이다.
- 최대 출력 토큰은 Anthropic `max_tokens`(필수), OpenAI `max_completion_tokens`/`max_tokens` × `n`. OpenAI 요청에 상한이 없으면 **예산이 있는 키에만** `max_completion_tokens`를 넣는다(기본 4096, `KRPII_DEFAULT_MAX_OUTPUT_TOKENS`). 상한 없이는 최대 비용을 정할 수 없기 때문이다.
- `BUDGET` 바인딩이 없거나 DO 호출이 실패하면 예산이 있는 키는 503 `budget_unavailable`(fail-closed). 예산이 없는 키는 DO를 전혀 쓰지 않는다.

테스트(`tests/hardening.test.ts`): 예약·정산, 남은 한도가 최대 비용보다 작으면 429, **동시 6건 중 한도 안의 3건만 업스트림 호출**, usage 없음·오류 정산, 출력 상한 주입(예산 키만)과 `n`, 바인딩 없음 503, 예산 없는 키는 DO 미사용, 스트림 2종, `BudgetCounter` 단위(날짜 변경 포함). 예약 대신 이전처럼 "이미 넘었는가"만 보게 바꾸면 한도·동시성 테스트가 실패한다.

**여전히 남는 것:**
- 비용은 가격표(`KRPII_PRICING`) 기반 **추정치**다. 공급자 청구서와 다를 수 있다. 가격표가 없으면 비싼 기본 단가라 일찍 닫히는 쪽으로 틀린다.
- 한도는 이 게이트웨이를 거친 요청에만 걸린다. 실제 LLM 키를 직접 쓰는 호출은 막지 못한다.
- 입력 상한은 "토큰 하나 ≥ 1바이트"와 오버헤드 2000토큰 가정에 기댄다. 공급자가 요청에 그보다 많은 토큰을 덧붙이면 예약이 실제보다 작을 수 있다(정산은 실제 usage로 하므로 사용액 기록은 맞다).

---

## 점검 8: 가상키 원본 저장 · `model` 필드 · 기록

| 문제 | 이전 | 수정 |
|---|---|---|
| 가상키 원본 저장 | KV 이름이 `vkey:<원본 키>`이고 키 ID도 원본과 같아, KV나 감사 로그를 읽을 수 있으면 그 키로 요청할 수 있었다 | KV는 SHA-256 해시로 조회, ID는 무관한 무작위 값 `vk_...` (`lib/vkey.ts`). 예전 형식의 키는 401 |
| `model` 필드 | 마스킹에서 제외되는데 형식 확인이 없어, 여기에 넣은 PII가 업스트림과 감사 로그에 그대로 갔다 | 모델 이름 형식이 아니거나 Stage 1이 PII를 찾으면 400 `invalid_model`. 업스트림 호출 없음, 값은 응답과 감사 로그에 남기지 않음 (`lib/guards.ts`) |

| 끊긴 스트림의 감사 기록 | 클라이언트가 끊거나 업스트림이 도중에 실패하면 감사 로그가 남지 않고 예산도 정산되지 않았다 | 어떤 식으로 끝나도 한 번 기록한다. 토큰 수를 모르므로 예산은 예약액 전체로 정산 (`lib/sse.ts`) |
| 쿼리 문자열 로그 | 요청 로그에 URL의 쿼리까지 출력됐다 | 경로만 출력 (`app.ts`) |

재현 테스트: `tests/create-vkey.test.ts`, `tests/model-field.test.ts`, `tests/node-platform.test.ts`.

**남는 위험:** 영문 이름처럼 모델 이름과 모양이 같은 값(`hong-gildong`)은 `model`에서 구분하지 못한다. 허용할 모델 목록을 두어야 막을 수 있다.

## 위협 시나리오

#### T1: 의존성 공급망 공격
- **영향**: Worker 코드가 원문을 외부로 전송할 수 있음
- **대응** (자세한 내용은 아래 "점검 5"):
  - Worker 런타임 의존성은 1개(`hono`)
  - 모든 생태계 lockfile 고정. NER 서버는 sha256 해시까지 고정하고 `--require-hashes`로 설치
  - NER 모델은 커밋 해시로 고정하고 safetensors만 로드
  - CI에서 `cargo audit`, `npm audit` + 레지스트리 서명 검증, `pip-audit`, CodeQL, gitleaks, zizmor (매주 재실행)
  - GitHub Actions는 커밋 SHA로 고정, Dependabot으로 갱신
- **잔여 위험**: 중간. 고정은 "검증한 버전만 쓴다"는 보장이지, 그 버전이 안전하다는 보장은 아니다. 권고 DB에 아직 없는 악성 버전은 잡지 못한다

#### T2: Cloudflare 인프라 침해 또는 내부자
- **영향**: Worker 메모리의 원문·매핑, Secret(마스터 키) 노출
- **대응**: 매핑을 저장하지 않아 저장소 유출 시 노출되는 PII는 없음. KV의 LLM 키는 암호화돼 있지만 마스터 키도 Cloudflare에 있음
- **잔여 위험**: Cloudflare를 신뢰해야 함 (신뢰 경계 안)

#### T3: 마스터 키 유출
- **영향**: `KEYS_KV`의 실제 LLM 키 전부 복호화 가능 (PII 매핑은 저장하지 않으므로 해당 없음)
- **대응**: Cloudflare Secret으로만 관리, `.gitignore`에 키 파일 패턴, 키 회전 절차(위)
- **잔여 위험**: 중간

#### T4: 탐지 누락 (false negative)
- **영향**: PII가 마스킹 없이 LLM으로 전달
- **실측**: Stage 1+NER 재현율 81.9%, 주소 0%, 인명 69.1% ([benchmark](./benchmark/README.md))
- **대응**: 번호류는 체크섬·키워드·정규화, 인명은 NER. 민감 환경은 `block_on_pii=true`
- **잔여 위험**: 높음 (특히 인명·주소·의도적 우회)

#### T5: 프롬프트 인젝션을 통한 토큰 복원 악용
- **영향**: 다른 요청/테넌트의 PII가 응답으로 복원
- **대응**: 점검 1의 수정 (요청 범위 세션, 매핑 미저장, 서버 생성 요청 ID)
- **잔여 위험**: 낮음 (같은 요청 안의 값만 복원 가능)

#### T6: 가상키 도용
- **영향**: 도용자가 피해자 비용으로 LLM 호출
- **대응**: 가상키 단위 rate limit (`RATE_LIMITER`, 60회/분), 일일 예산 `daily_budget_microcents` (점검 6·7, Durable Object 예약으로 하드 한도, 비용은 추정치). IP 허용 목록 없음
- **잔여 위험**: 중간 (예산을 설정한 키는 낮음)

#### T7: 감사 로그 변조·삭제
- **영향**: 사고 시 증빙 불가
- **대응**: D1 접근 권한 최소화, Cloudflare 계정 감사 로그
- **잔여 위험**: 중간 (append-only 보장 없음)

### 보호하지 않는 것 (범위 밖)
- LLM 제공자의 데이터 보관·학습 정책
- 간접 식별자에 의한 재식별 (위 참고)
- 의도적 우회 (위 참고)
- 클라이언트 쪽에 저장되는 원문
- 이미지·PDF 등 텍스트가 아닌 입력 (텍스트 파트만 검사)

---

## 취약점 보고

**공개 이슈로 등록하지 말고** GitHub Security Advisories(저장소의 Security 탭 → Report a vulnerability)로 비공개 보고해 주세요.

- 영향 범위, 재현 방법, 가능하면 제안 패치를 포함해 주세요
- 개인 프로젝트라 응답은 best-effort입니다 (목표: 확인 7일, 패치 30일)
- 패치 후 협의해서 공개하며, 원하면 보고자를 CHANGELOG에 기재합니다
- Bug bounty는 없습니다

## 배포 체크리스트

- [ ] `KRPII_MASTER_KEY`는 `wrangler secret`으로만 등록 (코드·Git에 넣지 않음)
- [ ] `wrangler.toml`의 KV/D1 ID가 본인 계정 것인지 확인
- [ ] 텍스트가 해외로 나가면 안 되면 `fast` 모드만 사용, 또는 NER을 국내 리전에 자체 호스팅
- [ ] 감사 로그 보관 기간을 정하고 삭제 작업을 설정
- [ ] 가상키마다 일일 예산 설정 (`create-vkey.mjs --daily-budget-usd`), `KRPII_PRICING`에 쓰는 모델 가격 입력
- [ ] 의료·금융 데이터라면 `block_on_pii=true`부터 시작해 자체 데이터로 정확도 검증
- [ ] 저장소 Settings → Code security에서 Dependabot alerts·security updates, secret scanning, push protection 활성화
- [ ] Security 워크플로(매주)가 실패하면 그 주 안에 처리

## 참고 자료

- [개인정보 보호법 제29조 (안전조치의무)](https://www.law.go.kr/법령/개인정보보호법/제29조)
- [가명정보 처리 가이드라인 (개인정보보호위원회)](https://www.pipc.go.kr)
- [OWASP Top 10 for LLM Applications](https://owasp.org/www-project-top-10-for-large-language-model-applications/)
- L. Sweeney, *Simple Demographics Often Identify People Uniquely*, Carnegie Mellon University, 2000
