# KrPII

**하나의 탐지 엔진, 두 가지 사용법.** 한국어 개인정보를 파일에서도, LLM에 보내는 프롬프트에서도 가립니다. 이름·주소 모델이 15.5MB로 작아 브라우저 안에서 돌고, 파일을 어디로도 보내지 않습니다.

**[파일 가리기 바로 써 보기](https://seoyeon223.github.io/krpii/)**

[![CI](https://github.com/seoyeon223/krpii/actions/workflows/ci.yml/badge.svg)](https://github.com/seoyeon223/krpii/actions/workflows/ci.yml)
[![Security](https://github.com/seoyeon223/krpii/actions/workflows/security.yml/badge.svg)](https://github.com/seoyeon223/krpii/actions/workflows/security.yml)
[![CodeQL](https://github.com/seoyeon223/krpii/actions/workflows/codeql.yml/badge.svg)](https://github.com/seoyeon223/krpii/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
![Status: learning project](https://img.shields.io/badge/status-learning%20project-lightgrey.svg)

> **English summary** — KrPII is one detection engine for **Korean PII** (resident registration numbers, phone numbers, bank accounts, cards, names, addresses, …) with two uses: a [web page](https://seoyeon223.github.io/krpii/) that masks Excel, CSV and text files entirely in the browser, and an OpenAI/Anthropic-compatible gateway on Cloudflare Workers that masks prompts and restores the tokens in responses. Numbers are found by a **Rust library compiled to WASM** (regex + checksum validation + evasion-resistant normalization), names and addresses by a **15.5 MB model**, about one ninth the size of ko-pii's optional 143 MB model. On the most neutral [benchmark](./benchmark/README.md) (K-PII-Bench business documents) KrPII reaches **84.6% recall / 98.0% precision**, but fully masks only **50% of addresses** and 77% of names. ko-pii with its optional model is more accurate (97.1% / 99.3%); ko-pii's default reaches 78.0% / 89.0% and Microsoft Presidio configured for Korean 53.8% / 89.0%. A [security review](./SECURITY.md) found and fixed a cross-tenant token-restoration leak reachable through prompt injection. This is a learning/portfolio project, not a compliance product.

---

| 사용법 | 하는 일 | 엔진이 도는 곳 |
|---|---|---|
| **파일 가리기** ([krpii-web](./krpii-web/README.md)) | 엑셀, CSV, 카카오톡 대화에서 개인정보를 가린 파일을 만듦 | 내 브라우저 |
| **LLM 게이트웨이** ([krpii-gateway](./krpii-gateway/README.md)) | 프롬프트의 개인정보를 토큰으로 바꿔 보내고 응답에서 되돌림 | Cloudflare Worker |

> ⚠️ **학습·참고용 프로젝트입니다.** 탐지는 완벽하지 않고(가장 중립적인 업무 문서 시험에서 전체 84.6%, 이름 77%, **주소는 50%**만 끝까지 가림 — [정확도](#정확도-실측)), 마스킹을 거친 텍스트도 간접 식별자로 사람을 특정할 수 있습니다([SECURITY.md](./SECURITY.md#간접-식별-준식별자--해결하지-못한-한계)). 법적 컴플라이언스를 보장하지 않으며, 실제 환경에서는 자체 데이터로 검증해야 합니다.

## 사용법 1: 파일 가리기 웹페이지

엑셀, CSV, 카카오톡 대화 파일을 끌어다 놓으면 이름, 주소, 전화번호, 주민번호를 가린 파일을 돌려줍니다. 게이트웨이와 같은 탐지 엔진이 브라우저 안에서 돌기 때문에 파일이 내 컴퓨터를 떠나지 않습니다. 설치 없이 [바로 써 볼 수 있습니다](https://seoyeon223.github.io/krpii/). → [krpii-web](./krpii-web/README.md)

## 사용법 2: LLM 게이트웨이

LLM API 앞에 두는 프록시입니다. 기존 OpenAI/Anthropic SDK에서 `base_url`만 바꾸면 됩니다. Gemini는 OpenAI SDK로 호출합니다([SETUP.md](./SETUP.md#호출)).

<p align="center">
  <img src="docs/demo/demo.svg" alt="프롬프트의 주민번호·전화번호·카드번호가 토큰으로 마스킹되어 LLM에 전달되고, 응답에서 원본으로 복원되는 터미널 데모" width="900">
</p>

<sub>`node krpii-gateway/scripts/demo.mjs`의 실제 출력. LLM 응답만 mock이고 마스킹·복원은 게이트웨이와 같은 WASM이 한다.</sub>

```python
client = OpenAI(
    api_key="kp_xxx",                                   # 게이트웨이 가상키
    base_url="https://krpii-gateway.<your-subdomain>.workers.dev/v1",
)
client.chat.completions.create(
    model="gpt-4o-mini",
    messages=[{"role": "user", "content": "환자 800101-1000008, 010-2345-6789 진료 요약해줘"}],
)
# 1. "환자 ${RRN_001}, ${PHONE_MOBILE_001} 진료 요약해줘" 로 마스킹해서 LLM에 전송
# 2. 응답 속 ${RRN_001} 등을 원본으로 복원해서 반환
# 3. 토큰↔원본 매핑은 이 요청의 메모리에만 있고 어디에도 저장하지 않음
```

## 정확도 (실측)

값은 재현율(개인정보를 끝까지 가린 비율) / 정밀도(가린 것 중 실제 개인정보 비율)이고, 하나만 있으면 재현율입니다. 대표 수치는 가장 중립적인 시험인 업무 문서의 **84.6%**입니다. 불리한 결과와 채점 코드까지 모두 공개합니다 → [benchmark/README.md](./benchmark/README.md)

| 도구와 구성 | 이름·주소 모델 | **업무 문서 (대표)** | 업무 문서의 이름 | 업무 문서의 주소 | 대화 | 뉴스·리뷰 속 이름 | 자체 합성 문서 |
|---|---|---|---|---|---|---|---|
| **KrPII 내장 모델** (웹페이지, 게이트웨이) | 15.5MB | **84.6% / 98.0%** | 77% | 50% | 89.3% / 94.6% | 93.6% / 98.5% | 97.4% / 99.2% |
| KrPII NER 서버 (게이트웨이) | 별도 서버 | 67.2% / 97.9% | 46% | 1% | 88.9% / 95.9% | 81.0% / 97.9% | 81.9% / 97.7% |
| KrPII 규칙만 (게이트웨이 `fast`) | 없음 | 45.2% / 100% | 찾지 않음 | 찾지 않음 | 54.1% / 100% | 찾지 않음 | 57.8% / 98.6% |
| ko-pii 기본 | 없음 (규칙) | 78.0% / 89.0% | 61% | 68% | 61.4% / 87.6% | 33.7% / 73.3% | 89.9% / 93.1% |
| ko-pii + Veil 모델 | 143MB | 97.1% / 99.3% | 98% | 92% | 94.4% / 98.2% | 95.1% / 99.3% | 99.5% / 99.6% |
| Presidio + 한국어 모델 | – | 53.8% / 89.0% | 47% | 13% | 67.4% / 81.4% | 79.9% / 96.2% | 70.2% / 96.3% |

- **정확도만 보면 Veil 모델을 켠 ko-pii가 가장 높습니다.** KrPII의 장점은 모델이 약 9분의 1 크기라 브라우저와 Cloudflare Worker 안에서 돈다는 것입니다.
- **주소가 가장 약합니다.** 업무 문서의 주소는 50%만 끝까지 가려서 ko-pii 기본값(68%)보다도 낮습니다.
- 업무 문서는 K-PII-Bench(합성), 대화는 KDPII, 뉴스·리뷰는 이름을 일반인 이름으로 바꾼 KLUE입니다. KDPII와 KLUE는 내장 모델이 같은 데이터의 다른 문장으로 학습해서 유리합니다.
- **자체 합성 문서는 KrPII에 유리합니다.** 직접 만든 600건(PII 1,315개, PII처럼 생긴 숫자 538개)이고 규칙을 이 자료로 조정했습니다. 97.4%를 대표 수치로 쓰지 않는 이유입니다. 숫자 538개 중 잘못 가린 비율은 세 구성 모두 2.0%입니다.
- 이름이 없는 뉴스·리뷰 문장을 잘못 가린 비율은 내장 모델 4.3%, NER 서버 1.8%입니다. → [실제 문장으로 재기](./benchmark/README.md#실제-문장으로-재기--klue)
- Stage 1만으로는 인명을 못 잡고, Stage 2를 붙여야 잡습니다. 단계를 나눈 이유입니다.
- 주소는 NER 서버가 시·구만 잡고 도로명·동호수를 남겨서 거의 모두 실패로 쳤습니다.
- Stage 1 지연: p50 0.026 ms, p99 0.185 ms (평균 61자, Node WASM)

**우회 내성** ([우회 테스트셋](./benchmark/README.md#우회-테스트셋--evasionpy)): 제로폭 문자·전각 숫자·구분자 변경·띄어쓰기 삽입은 탐지 전 정규화로 0% → 100%(번호류 기준. 이름·주소는 제로폭 문자만 막습니다). 유사 문자·한글 숫자·base64·메시지 분할은 0%입니다. **실수로 붙여넣은 PII를 막는 도구이지, 의도적인 우회를 막는 DLP가 아닙니다.**

## 보안 점검 결과

[SECURITY.md](./SECURITY.md)에 근거와 함께 정리했습니다. 요약하면:

- **토큰 복원 격리 버그를 찾아 수정했습니다.** v0.1.0은 매핑을 클라이언트가 정할 수 있는 `x-request-id` 키로 KV에 저장했고, 메시지마다 토큰 번호를 다시 매겨 덮어썼습니다. 프롬프트 인젝션으로 `${RRN_001}`을 출력시키면 **다른 테넌트의 주민번호가 복원**되는 것을 재현 테스트로 확인했고, 요청 범위 세션 + 매핑 미저장 + 서버 생성 요청 ID로 고쳤습니다. ([테스트](./krpii-gateway/tests/isolation.test.ts))
- **Stage 3 (LLM 폴백)을 삭제했습니다.** PII를 찾으려고 원문을 외부 LLM에 보내면 막으려던 유출을 탐지 단계에서 일으킵니다.
- **도구 호출 경로도 검사합니다.** v0.2.0은 메시지 텍스트만 봐서 `tool_result`(DB 조회 결과 등)와 도구 인자의 PII가 그대로 나갔습니다. 지금은 본문 전체를 순회합니다. ([테스트](./krpii-gateway/tests/tool-scan.test.ts))
- **의존성 스캔을 CI에 붙이고, 먼저 찾은 취약점을 정리했습니다.** npm 17건(런타임 `hono` 포함), Rust 3건을 0건으로 줄였습니다. NER 서버는 의존성을 해시로, 모델을 커밋으로 고정했습니다. ([점검 5](./SECURITY.md#점검-5-의존성--공급망))
- **NER 서버로는 Stage 1이 찾은 번호를 지운 텍스트만 보냅니다.** NER 서버는 도쿄(Fly.io NRT)에 있어서 "데이터 한국 체류" 문구도 삭제했습니다.
- **간접 식별(80년생·남성·강남구)은 해결하지 못했고**, 한계로 명시했습니다.

## 아키텍처

```
[사용자 앱] ── Bearer kp_xxx ──▶ [krpii-gateway · Cloudflare Workers]
                                   ├─ Stage 1  krpii-detect (Rust → WASM)
                                   │           정규화 → 정규식 → 체크섬 → 컨텍스트 키워드
                                   ├─ Stage 2  (balanced 모드만, Stage 1 영역은 ###로 지움)
                                   │           krpii-ner 서버(KoELECTRA)로 전송, 또는
                                   │           내장 모델(krpii-ner-ko)로 Worker 안에서 처리
                                   ├─ 마스킹   요청당 MaskingSession, 매핑은 메모리에만
                                   ▼
                          [OpenAI / Anthropic] ──▶ 토큰 복원 ──▶ [사용자 앱]
                                   └─ 감사 로그 → D1 (타입·개수만, PII 원본 없음)
```

| 모드 | 동작 | 탐지 중 텍스트가 Worker 밖으로? |
|---|---|---|
| `fast` | Stage 1만 | 나가지 않음 |
| `balanced` + NER 서버 | Stage 1 + KoELECTRA | 번호를 지운 텍스트가 NER 서버로 |
| `balanced` + 내장 모델 | Stage 1 + krpii-ner-ko | 나가지 않음 |
| `thorough` | `balanced`와 동일 (하위 호환) | 〃 |

## 탐지 대상

| 단계 | 유형 | 검증 |
|---|---|---|
| Stage 1 | 주민등록번호 | 체크섬 (2020.10 이후 번호는 체크섬이 안 맞아도 탐지) |
| | 외국인등록번호, 사업자등록번호, 신용카드 | 체크섬 (ARN fail-safe, BRN·카드는 통과해야 탐지) |
| | 법인등록번호, 운전면허, 계좌번호, 건강보험증 | 형식 + 주변 키워드 필수 |
| | 여권번호 (구형·차세대), 휴대전화, 일반전화, 이메일, IPv4 | 형식 |
| Stage 2 | 인명, 주소 (NER 서버는 기관명도) | KoELECTRA-small 서버 또는 내장 krpii-ner-ko |
| | 환자ID, 처방번호, 임상시험 ID, 진단코드, 가상자산 지갑 | 도메인 규칙 + 키워드 |

## 프로젝트 구조

```
krpii/
├── krpii-detect/    Rust 탐지 라이브러리 → WASM (게이트웨이 Stage 1)
├── krpii-gateway/   Cloudflare Workers 프록시 (Hono)            ★ 필수
├── krpii-web/       파일 가리기 웹페이지 (정적, 브라우저에서 처리)  선택
├── krpii-ner/       한국어 NER 서버 (FastAPI, Stage 2)          선택
├── benchmark/       합성 데이터셋 · ko-pii, Presidio 비교 · 우회 테스트셋
├── docs/demo/       README 데모 SVG 생성 스크립트
└── krpii-design/    대시보드 디자인 시안 (상업화 시도 당시, 정적 HTML)
```

## 빠른 시작

필요한 것: Node.js 20+, [Rust](https://rustup.rs) + `wasm32-unknown-unknown` 타깃, [wasm-pack](https://rustwasm.github.io/wasm-pack/installer/), Cloudflare 계정(배포 시)

```bash
git clone https://github.com/seoyeon223/krpii.git
cd krpii/krpii-gateway
npm ci
rustup target add wasm32-unknown-unknown
npm run build:wasm          # krpii-detect → src/wasm/

npm run build:ner           # 내장 이름·주소 모델 받기 (8MB, SHA-256 확인) → src/ner-model/

npm test                    # 게이트웨이 테스트 (격리 재현 테스트 포함)
node scripts/demo.mjs       # 위 데모를 터미널에서
npm run dev                 # 로컬 Workers 런타임에서 실행
```

로컬에서 마스킹만 확인:

```bash
curl -X POST http://localhost:8787/demo/detect \
  -H "Content-Type: application/json" -H "X-Demo-Key: krpii-demo-2026" \
  -d '{"text":"환자 800101-1000008님이 010-1234-5678로 연락"}'
# {"masked_text":"환자 ${RRN_001}님이 ${PHONE_MOBILE_001}로 연락", ...}
```

Cloudflare 배포, 가상키 발급, 이름·주소 탐지(내장 모델 또는 NER 서버)는 [SETUP.md](./SETUP.md)를 보세요.

### 테스트

```bash
cd krpii-detect  && cargo test           # 39 unit + 10 속성(proptest) + 2 doctest
cd krpii-gateway && npm test             # 85 + 6 속성(fast-check)
cd krpii-ner     && pytest tests/        # 13
cd krpii-web     && npm test             # 23 (실제 모델 사용)
cd krpii-detect/fuzz && cargo +nightly fuzz run mask_roundtrip seeds   # 퍼징 (nightly)
```

속성 테스트와 퍼징으로 결함 4건을 찾았고, 그중 2건은 PII 누출이었습니다 ([SECURITY.md 점검 3](./SECURITY.md#점검-3-퍼징--속성-테스트로-찾은-결함)). 도구 호출 경로 점검은 [점검 4](./SECURITY.md#점검-4-도구-호출-경로-tool_result--tool_use--그-밖의-필드), 데모 rate limit·스트림 형식·일일 예산은 [점검 6](./SECURITY.md#점검-6-남용-방지--스트림-형식-남은-결함-3건), NER 장애 fail-closed와 예산 하드 한도는 [점검 7](./SECURITY.md#점검-7-남아-있던-두-가지-ner-장애--예산-한도).

## 알려진 한계

- **정확도**: 업무 문서 시험에서 내장 모델은 이름 77%, 주소 50%, NER 서버는 이름 46%, 주소 1%만 끝까지 가립니다. 내장 모델은 NER 서버보다 일반 단어를 더 가립니다. 특히 외국 지명·상표("카이로", "리스본")를 이름으로 잘못 봅니다. 바코드(`880…` 13자리)를 주민번호로 오인 17.6%. 실제 고객 문서로는 재지 못했습니다.
- **간접 식별**: 나이·성별·지역·날짜·질병명은 가리지 않습니다. 결과물을 가명정보로 볼 수 없습니다.
- **의도적 우회**: 유사 문자, 한글 숫자, 인코딩, 메시지 분할은 못 막습니다.
- **NER 장애 시**: `balanced` 키는 기본으로 503을 돌려주고 업스트림에 보내지 않습니다(fail-closed). 키에 `ner_fail_open`을 켜면 Stage 1만으로 진행하며, 이때는 인명·주소가 그대로 나갈 수 있습니다.
- **예산**: 하루 한도는 Durable Object에 최대 비용을 미리 예약하는 방식이라 동시 요청으로도 넘지 않지만, 비용 자체는 가격표 기반 추정치입니다.
- **내장 모델의 속도와 길이**: 글자당 약 0.85ms의 CPU 시간이 듭니다(1,000자 약 0.9초). 한 번 검사한 메시지는 같은 isolate 안에서 결과를 재사용하지만, isolate가 바뀌면 대화 전체를 다시 검사합니다. 24,000자를 넘으면 413으로 거절합니다. Workers 유료 요금제가 필요합니다.
- **스트리밍**: PII가 있으면 비스트리밍으로 받아 한 번에 돌려줍니다.
- **입력 형식**: 본문의 모든 텍스트(도구 결과·도구 인자 포함)를 검사하지만, 이미지·PDF·오디오·thinking 블록은 검사하지 않습니다. 이런 부분이 있으면 응답 헤더 `X-KrPII-Unscanned`로 알립니다.
- **미검증**: 실제 OpenAI/Anthropic/Gemini 호출은 mock 업스트림으로만 테스트했습니다.

## 로드맵

- [x] Rust WASM 게이트웨이 통합 (TypeScript 폴백 제거, 실패 시 fail-closed)
- [x] 합성 데이터셋 정확도 벤치마크 + ko-pii, Presidio 비교
- [x] 토큰 복원 테넌트 격리
- [ ] 도로명 주소 규칙 — 업무 문서의 주소 재현율 50%를 올리는 가장 큰 과제
- [ ] 게이트웨이 ↔ NER 서버 통합 테스트 (지금은 각각 따로 검증)

## 문서

- [SECURITY.md](./SECURITY.md) — 보안 모델, 복원 격리 점검, 위협 모델
- [benchmark/README.md](./benchmark/README.md) — 정확도 벤치마크, ko-pii와 Presidio 비교, 우회 테스트셋
- [SETUP.md](./SETUP.md) — 배포 가이드
- [CONTRIBUTING.md](./CONTRIBUTING.md) — 기여 가이드
- [CHANGELOG.md](./CHANGELOG.md) — 변경 이력

## 참고한 프로젝트

- [ko-pii](https://github.com/Marker-Inc-Korea/ko-pii) — 한국어 PII 탐지 Python 라이브러리 (벤치마크 비교 대상)
- [Microsoft Presidio](https://github.com/microsoft/presidio) — 오픈소스 PII 탐지 (벤치마크 비교 대상)
- [Lakera Guard](https://lakera.ai), [Helicone](https://helicone.ai) — LLM 게이트웨이/프록시
- [newmean-ai/pii](https://github.com/newmean-ai/pii) (Apache-2.0) — 내장 이름·주소 모델의 바탕과 엔진. Powered by [newmean.ai](https://newmean.ai)
- [KoELECTRA](https://github.com/monologg/KoELECTRA), [모두의 말뭉치](https://corpus.korean.go.kr) — 한국어 NER

## 라이선스

MIT — [LICENSE](./LICENSE). 내장 모델 파일만 CC BY-SA 4.0입니다([NOTICE](./krpii-gateway/models/krpii-ner-ko/NOTICE.md)). 버그·질문은 [Issues](https://github.com/seoyeon223/krpii/issues), 보안 문제는 [SECURITY.md](./SECURITY.md#취약점-보고)의 비공개 경로로 알려 주세요.
