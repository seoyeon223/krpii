# krpii-detect

한국 PII(개인식별정보) 탐지 및 마스킹 라이브러리. Rust로 작성, Cloudflare Workers(WASM)에서 동작.

## 지원하는 PII 타입

| 타입 | 검증 | 컨텍스트 키워드 |
|---|---|---|
| 주민등록번호 (RRN, 성별 자리 1~4) | 체크섬 (실패해도 보고, fail-safe) | 신뢰도 상향 |
| 외국인등록번호 (ARN, 5~8) | 체크섬 (실패해도 보고) | 신뢰도 상향 |
| 사업자등록번호 (BRN) | 체크섬 필수 | 신뢰도 상향 |
| 법인등록번호 (CRN) | 체크섬 필수 | **필수** |
| 운전면허번호 | - | **필수** |
| 여권번호 (구형 M12345678, 차세대 M123A4567) | - | 신뢰도 상향 |
| 신용카드 (4-4-4-4, 15~16자리, AMEX) | Luhn 필수 | - |
| 휴대전화 / 일반전화 (02, 031~064, 070) | - | - |
| 이메일, IPv4 | - | - |
| 은행 계좌 (2~4개 그룹, 총 10~14자리) | - | **필수** |
| 건강보험증 (11자리) | - | **필수** |

## 탐지 전 정규화 (`normalize.rs`)

값싼 우회를 막으려고 탐지 전에 텍스트를 정규화하고, 결과 위치는 **원본 텍스트 기준**으로 돌려준다.

- 제로폭 문자(U+200B 등) 제거, 전각 숫자·하이픈 → 반각, 대시 변형(`–`, `—`, `−`) → `-`
- 숫자 사이의 `/ ~ · ・` → `-`
- 한 글자씩 띄운 숫자열(9글자 이상, `0 1 0 - 1 2 3 4 …`) → 공백 제거

[우회 테스트셋](../benchmark/README.md#우회-테스트셋--evasionpy)에서 이 기법들의 탐지율이 0% → 100%가 됐다.

## ⚠️ 중요: 2020년 10월 이후 RRN

2020년 10월부터 한국 주민등록번호 발급 체계가 변경되어, 새로 발급/변경된 번호는
**기존 체크섬 알고리즘이 통과하지 않음**. 

따라서 이 라이브러리는 기본 옵션 `include_checksum_failed = true`를 사용해
체크섬 실패 케이스도 PII로 보고함 (fail-safe). 데이터 유출 방지가 검증 통과보다 우선.

## 사용 예

```rust
use krpii_detect::{mask, unmask};

let text = "환자: 홍길동, 010-1234-5678, hong@hospital.kr, 주민번호 800101-1234567";
let result = mask(text);
// 인명(홍길동)은 Stage 1 대상이 아님 — krpii-ner(Stage 2)가 담당

println!("마스킹: {}", result.text);
// 마스킹: 환자: 홍길동, ${PHONE_MOBILE_001}, ${EMAIL_001}, 주민번호 ${RRN_001}

println!("매핑: {:?}", result.mapping);
// 매핑: {"${PHONE_MOBILE_001}": "010-1234-5678", ...}

// LLM 응답에서 토큰이 살아 돌아왔다면 복원
let restored = unmask(&llm_response, &result.mapping);
```

## 빌드

### 일반 Rust
```bash
cargo build --release
cargo test
```

### Cloudflare Workers (WASM)
```bash
cargo install wasm-pack
wasm-pack build --target web --features wasm
# pkg/krpii_detect.js, pkg/krpii_detect_bg.wasm 생성
```

### Worker에서 사용

게이트웨이는 `npm run build:wasm`으로 `krpii-gateway/src/wasm/`에 빌드하고 `detect_text`를 쓴다 ([`stage1.ts`](../krpii-gateway/src/lib/stage1.ts)).

```javascript
import { initSync, detect_text } from './wasm/krpii_detect.js';
import wasmModule from './wasm/krpii_detect_bg.wasm';   // wrangler: WebAssembly.Module
initSync({ module: wasmModule });

JSON.parse(detect_text("환자 010-1234-5678"));
// [{ entity_type: "PHONE_MOBILE", start: 3, end: 16, matched_text: "010-1234-5678",
//    confidence: 0.7, checksum_valid: null }]
```

Rust 내부 오프셋은 UTF-8 바이트지만 `detect_text`는 **UTF-16 코드 유닛**(JS 문자열 인덱스)으로 변환해서 돌려준다.

## 아키텍처

```
입력 텍스트
   ↓
[정규화] (제로폭 제거, 전각→반각 …, 원본 오프셋 매핑 유지)
   ↓
[정규식 매칭 + 숫자 경계 검사] (각 PII 패턴별)
   ↓
[체크섬 검증] (RRN, ARN, BRN, CRN, Luhn)
   ↓
[컨텍스트 키워드 확인] (주변 ±30바이트 ≈ 한글 10자)
   ↓
[중복 영역 해소] (우선순위 기반)
   ↓
[마스킹 + 매핑 생성]
   ↓
출력: 마스킹된 텍스트 + 매핑 + 감사 로그
```

## 성능 (실측)

[benchmark](../benchmark/README.md) 기준, Node 24 WASM, 평균 61자 문서, 워밍업 후:
p50 0.026 ms · p95 0.067 ms · p99 0.185 ms. WASM 크기 약 740KB (gzip 약 300KB).

## 라이선스

MIT
