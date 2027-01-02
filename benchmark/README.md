# 정확도 벤치마크

KrPII의 PII 탐지 정확도를 재고, 같은 문장에서 [ko-pii](https://github.com/Marker-Inc-Korea/ko-pii), [Microsoft Presidio](https://github.com/microsoft/presidio)와 비교한다.
**실제 개인정보는 한 건도 쓰지 않는다.** 스크립트와 채점 방법을 모두 공개하고, KrPII에 불리한 결과도 싣는다.

> 측정일 2026-12-26 · krpii-detect 0.2.0(`main` c9e7996) · 내장 모델 krpii-ner-ko · NER 서버 KoELECTRA-small-v3-modu-ner
> ko-pii 1.32.0, Veil 모델 1T/veil-pii-ko-lite `a834303` · presidio-analyzer 2.2.366, ko_core_news_lg 3.8.0

## 다른 도구와 비교

칸의 값은 **재현율 / 정밀도**다. 재현율은 개인정보를 글자 하나 남기지 않고 가린 비율, 정밀도는 가린 것 중 실제 개인정보였던 비율이다.

| 시험 | KrPII 내장 모델 | ko-pii 기본 | ko-pii + Veil 모델 | Presidio + 한국어 모델 |
|---|---|---|---|---|
| [K-PII-Bench](https://huggingface.co/datasets/woohyun212/k-pii-bench) 업무 문서 1,000건 | 84.6% / 98.0% | 78.0% / 89.0% | **97.1% / 99.3%** | 53.8% / 89.0% |
| [KDPII](https://zenodo.org/records/10968609) 대화 4,891문장 | 89.3% / 94.6% | 61.4% / 87.6% | **94.4% / 98.2%** | 67.4% / 81.4% |
| [KLUE](https://huggingface.co/datasets/klue/klue) 뉴스·리뷰 841문장, 일반인 이름 | 93.6% / 98.5% | 33.7% / 73.3% | **95.1% / 99.3%** | 79.9% / 96.2% |
| KLUE 원문 1,500문장, 유명인·외국인 이름 포함 | 74.5% / 94.8% | 14.3% / 43.8% | 67.2% / **96.1%** | **83.1%** / 93.1% |
| 이 저장소의 합성 문서 600건 | 97.4% / 99.2% | 89.9% / 93.1% | **99.5% / 99.6%** | 70.2% / 96.3% |
| 이름·주소 모델 크기 | 15.5MB | 없음 (규칙) | 143MB | – |

- **가장 정확한 것은 Veil 모델을 켠 ko-pii다.** KLUE 원문을 빼면 모두 KrPII보다 높다. 정확도가 가장 중요하고 Python에서 143MB 모델을 돌릴 수 있다면 그쪽이 낫다.
- **KrPII 내장 모델은 ko-pii 기본값보다 많이 찾고 덜 잘못 가린다.** 모델이 15.5MB라 Cloudflare Worker와 브라우저 안에서 돈다.
- **KrPII가 약한 곳:** K-PII-Bench의 주소 50%(ko-pii 기본 68%), 이름 77%(Veil 98%). KDPII의 주소 64%(Veil 99%).
- KLUE 일반인 이름에서 KrPII와 Veil의 재현율 차이(1.5%p)는 오차 범위 안이다.

유형별 수치, NER 서버와 Presidio 기본 설정, 95% 구간은 [`results/compare.md`](./results/compare.md)에 있다.

### 시험마다 유리한 도구가 다르다

| 시험 | 유리한 쪽 |
|---|---|
| K-PII-Bench | 가장 중립적이다. 세 도구와 무관한 연구팀의 합성 문서다. 다만 문장 틀이 49개뿐이고, 운전면허 규칙은 이 시험에서 약점(58%)을 확인한 뒤 KDPII train·valid를 보고 보강했다(93%) |
| KDPII | KrPII 내장 모델과 Veil은 같은 데이터의 train으로 학습했다. ko-pii는 이 데이터로 평가하며 개발했다 |
| KLUE | KrPII 내장 모델과 Presidio의 한국어 모델(ko_core_news_lg)은 같은 데이터로 학습했다 |
| 이 저장소의 합성 문서 | KrPII에 유리하다. Stage 1을 이 데이터로 조정했다 |

### 비교 방법

- 비교 유형은 이름, 주소, 전화, 이메일, 주민·외국인·사업자번호, 카드, 계좌, 여권, 운전면허다. 도구마다 더 찾는 유형(직책, 나이, 회사명, URL 등)은 세지 않는다.
- ko-pii 기본은 `ko_pii.mask()`가 실제로 가리는 것이다. "+ Veil 모델"은 ko-pii 문서에 있는 공식 선택 기능이다.
- Presidio는 한국어 모델, 한국 인식기 5종, 전화 지역 KR을 켰다. **이전 표는 영어 모델로 재서 이름 3.1%, 휴대전화 1.0%로 나왔는데, 한국어 설정으로는 56.9%, 99.5%다.** 이전 값은 Presidio의 한국어 성능으로 볼 수 없어 바꿨다.
- 존재할 수 없는 번호(미래에 태어난 주민번호, Luhn이 틀린 카드번호)는 정답에서 뺐다. 번호를 검증하는 도구에 불리하기 때문이다. 자세한 규칙은 [`compare/score.py`](./compare/score.py)에 있다.
- 실제 고객의 상담·진료 기록으로는 재지 못했다. AWS, Azure 같은 유료 서비스도 재지 않았다.

## 합성 데이터셋 요약

| | KrPII Stage 1 | KrPII Stage 1 + NER 서버 | KrPII Stage 1 + 내장 모델 | Presidio 기본 | Presidio + 한국어 모델 | ko-pii 기본 | ko-pii + Veil 모델 |
|---|---|---|---|---|---|---|---|
| 재현율 | 57.8% | 81.9% | 97.4% | 24.9% | 70.2% | 89.9% | **99.5%** |
| 정밀도 | 98.6% | 97.7% | 99.2% | 85.9% | 96.3% | 93.1% | **99.6%** |
| decoy 오탐률 | 2.0% | 2.0% | 2.0% | 9.1% | 3.3% | **0.9%** | **0.9%** |

- **이 표는 합성 문서 기준이고 KrPII에 유리하다.** 내장 모델은 업무 문서 형태의 합성 문장으로도 학습됐고, Stage 1은 이 데이터셋으로 조정했다.
- **번호류는 한국어 도구끼리 차이가 없다.** 주민·외국인·사업자번호, 여권은 KrPII, ko-pii, 한국어 설정의 Presidio가 모두 100%다. Presidio는 계좌(1.6%)와 카드(62.5%)에서 뒤진다.
- **decoy 오탐은 ko-pii가 더 적다.** KrPII는 바코드 17.6%를 주민번호로 오인하고, ko-pii는 0%다.
- **인명은 NER을 붙여야 잡힌다**(Stage 1: 0% → NER 서버 69.1%, 내장 모델 92.6%). 단계를 나눈 설계의 근거다.
- **NER 서버는 주소를 끝까지 가리지 못한다(0%).** KoELECTRA가 시·구는 잡지만 도로명·건물번호·동호수가 남는다(글자 기준 30% 마스킹). 부분 마스킹은 실패로 쳤다. 아래 "알려진 약점" 참고.

### 설치형을 합친 뒤 다시 재기 (2027-01-02)

설치형 코드를 합친 뒤에도 탐지 결과가 그대로인지 확인했다.

- **K-PII-Bench 업무 문서 1,000건:** 내장 모델 재현율 84.6%(2543/3006), 정밀도 98.0%(2748/2804). 합치기 전 `main`의 예측과 바이트까지 같다.
- **새 시드로 만든 자체 합성 문서 1,000건** (PII 2,236개, decoy 907개, [표 전체](./results/tables_1000.md)):

| | Stage 1 | Stage 1 + 내장 모델 |
|---|---|---|
| 재현율 | 54.9% | 97.6% |
| 정밀도 | 98.5% | 99.1% |
| decoy 오탐률 | 2.1% | 2.1% |

생성 템플릿은 600건과 같으므로 "처음 보는 문서"가 아니라 "처음 보는 값"에 대한 결과다. 대표 수치로 쓰지 않는다.

```bash
mkdir -p /tmp/d1000
python benchmark/generate_dataset.py --seed 20270102 --n 1000 --out /tmp/d1000/data.jsonl
node benchmark/run_stage1.mjs /tmp/d1000/data.jsonl /tmp/d1000/preds_stage1.jsonl
node benchmark/run_ner_local.mjs /tmp/d1000/data.jsonl /tmp/d1000/preds_stage1_ner_local.jsonl
python benchmark/score.py /tmp/d1000/data.jsonl /tmp/d1000
```

## 방법

### 데이터셋 — [`generate_dataset.py`](./generate_dataset.py)

- 문서 600건, 정답 PII 1,315개, decoy 538개 (seed `20261215`로 완전히 재현됨)
- 도메인 4종: 진료기록 / 금융상담 / 고객센터(배송) / 인사문서. 각 도메인당 4~7개 문장 템플릿
- **체크섬이 있는 번호는 공개 알고리즘으로 체크섬을 맞춘 가짜**: 주민번호(가중치 mod 11), 외국인등록번호, 사업자번호, 카드(Luhn)
- 2020.10 이후 주민번호(뒷자리 임의, 체크섬 불일치)를 30% 섞음
- 형식 변형: 휴대폰 하이픈/붙여쓰기/공백/점, 은행별 계좌 자릿수(국민 6-2-6, 우리 4-3-6 …), 구형/차세대 여권
- **decoy**: PII처럼 생겼지만 아닌 숫자 12종 (주문번호, 날짜, 송장번호, EAN-13 바코드, 10자리 고객번호, 검사수치, 버전 문자열 …)

### 채점 — [`score.py`](./score.py)

- **재현율**: 정답 스팬의 (공백 제외) **모든 글자**가 가려져야 성공. 일부만 가리면 나머지가 LLM으로 새므로 실패. 라벨은 보지 않는다(어떤 타입으로든 가려졌으면 보호된 것).
- **정밀도**: 예측이 정답 PII와 한 글자라도 겹치면 TP, 아니면 과잉 마스킹(FP).
- **Presidio**는 비교 대상 엔티티만 남겼다. `DATE_TIME`·`URL` 같은 설계상 의도된 탐지와, 아무 8~17자리 숫자를 잡는 미국 전용 `US_BANK_NUMBER`(score 0.05)는 제외했다. 둘 다 Presidio에 유리한 쪽의 선택이다.
- Stage 1+NER은 게이트웨이와 같은 방식으로, Stage 1이 찾은 영역을 `#`로 지운 텍스트를 NER에 넣고 결과를 병합했다.

### 재현

```bash
# 1) 데이터셋 (표준 라이브러리만 사용)
python benchmark/generate_dataset.py

# 2) KrPII Stage 1 — 게이트웨이가 배포하는 것과 같은 WASM
(cd krpii-gateway && npm ci && npm run build:wasm)
node benchmark/run_stage1.mjs

# 3) KrPII Stage 2 (NER) — CPU torch
pip install torch --index-url https://download.pytorch.org/whl/cpu
pip install transformers fastapi pydantic
python benchmark/run_ner.py

# 3-1) 내장 모델 — 게이트웨이의 detection.ts를 그대로 호출
(cd krpii-gateway && npm run build:ner)
node benchmark/run_ner_local.mjs

# 4) Presidio (기본 설정과 한국어 설정)
pip install presidio-analyzer
python -m spacy download en_core_web_lg && python -m spacy download ko_core_news_lg
python benchmark/run_presidio.py

# 4-1) ko-pii (Veil 모델 받는 법은 run_kopii.py 맨 위)
pip install 'ko-pii[veil]==1.32.0'
python benchmark/run_kopii.py
python benchmark/run_kopii.py --veil veil-model

# 5) 채점
python benchmark/score.py > benchmark/results/tables.md

# 우회 테스트셋
python benchmark/evasion.py generate
node benchmark/run_stage1.mjs benchmark/data/evasion.jsonl benchmark/results/preds_evasion_stage1.jsonl
python benchmark/evasion.py score
```

외부 데이터 비교는 [`compare/prepare.py`](./compare/prepare.py)로 문장을 받아 `DIR`에 준비한 뒤, 시험마다 아래를 돌린다.

```bash
for t in kpb kdpii klue_names klue; do
  node benchmark/run_ner_local.mjs DIR/$t.jsonl DIR/$t.krpii.jsonl
  node benchmark/run_stage1.mjs DIR/$t.jsonl DIR/$t.stage1.jsonl
  python benchmark/run_ner.py DIR/$t.jsonl DIR/$t.stage1.jsonl DIR/$t.krpii_server.jsonl
  python benchmark/run_kopii.py DIR/$t.jsonl DIR/$t.kopii.jsonl
  python benchmark/run_kopii.py DIR/$t.jsonl DIR/$t.kopii_veil.jsonl --veil veil-model
  python benchmark/run_presidio.py DIR/$t.jsonl DIR/$t.presidio_ko.jsonl ko
  python benchmark/run_presidio.py DIR/$t.jsonl DIR/$t.presidio_default.jsonl default
done
python benchmark/compare/score.py DIR > benchmark/results/compare.md
```

## 결과

#### 전체 (micro)

| 지표 | KrPII Stage 1 (Rust/WASM) | KrPII Stage 1 + NER | KrPII Stage 1 + 내장 모델 | Presidio (기본) | Presidio + 한국어 모델 | ko-pii (기본) | ko-pii + Veil 모델 |
|---|---|---|---|---|---|---|---|
| 재현율 (PII를 다 가린 비율) | 57.8% (760/1315) | 81.9% (1077/1315) | 97.4% (1281/1315) | 24.9% (327/1315) | 70.2% (923/1315) | 89.9% (1182/1315) | 99.5% (1308/1315) |
| 정밀도 (가린 것 중 실제 PII) | 98.6% (760/771) | 97.7% (1271/1301) | 99.2% (1286/1297) | 85.9% (371/432) | 96.3% (1030/1070) | 93.1% (1203/1292) | 99.6% (1311/1316) |
| F1 | 0.729 | 0.891 | 0.983 | 0.386 | 0.812 | 0.915 | 0.995 |
| decoy 오탐률 | 2.0% (11/538) | 2.0% (11/538) | 2.0% (11/538) | 9.1% (49/538) | 3.3% (18/538) | 0.9% (5/538) | 0.9% (5/538) |

#### PII 유형별 재현율

| 유형 | 건수 | KrPII Stage 1 (Rust/WASM) | KrPII Stage 1 + NER | KrPII Stage 1 + 내장 모델 | Presidio (기본) | Presidio + 한국어 모델 | ko-pii (기본) | ko-pii + Veil 모델 |
|---|---|---|---|---|---|---|---|---|
| 주민등록번호 (`RRN`) | 98 | 100.0% | 100.0% | 100.0% | 13.3% | 100.0% | 100.0% | 100.0% |
| 외국인등록번호 (`ARN`) | 29 | 100.0% | 100.0% | 100.0% | 3.4% | 100.0% | 100.0% | 100.0% |
| 사업자등록번호 (`BRN`) | 70 | 100.0% | 100.0% | 100.0% | 85.7% | 100.0% | 100.0% | 100.0% |
| 신용카드 (`CREDIT_CARD`) | 56 | 100.0% | 100.0% | 100.0% | 62.5% | 62.5% | 100.0% | 100.0% |
| 계좌번호 (`BANK_ACCOUNT`) | 64 | 100.0% | 100.0% | 100.0% | 6.2% | 1.6% | 100.0% | 100.0% |
| 여권번호 (`PASSPORT`) | 29 | 100.0% | 100.0% | 100.0% | 0.0% | 100.0% | 100.0% | 100.0% |
| 휴대전화 (`PHONE_MOBILE`) | 197 | 100.0% | 100.0% | 100.0% | 1.0% | 99.5% | 100.0% | 100.0% |
| 일반전화 (`PHONE_LANDLINE`) | 80 | 100.0% | 100.0% | 100.0% | 93.8% | 100.0% | 100.0% | 100.0% |
| 이메일 (`EMAIL`) | 137 | 100.0% | 100.0% | 100.0% | 89.8% | 89.8% | 100.0% | 100.0% |
| 인명 (`PERSON`) | 459 | 0.0% | 69.1% | 92.6% | 3.1% | 56.9% | 71.0% | 98.5% |
| 주소 (`ADDRESS`) | 96 | 0.0% | 0.0% | 100.0% | 0.0% | 1.0% | 100.0% | 100.0% |

#### 형식 변형별 재현율

| 유형 / 변형 | 건수 | KrPII Stage 1 (Rust/WASM) | KrPII Stage 1 + NER | KrPII Stage 1 + 내장 모델 | Presidio (기본) | Presidio + 한국어 모델 | ko-pii (기본) | ko-pii + Veil 모델 |
|---|---|---|---|---|---|---|---|---|
| 주민등록번호 / checksum | 63 | 100.0% | 100.0% | 100.0% | 12.7% | 100.0% | 100.0% | 100.0% |
| 주민등록번호 / post2020 | 35 | 100.0% | 100.0% | 100.0% | 14.3% | 100.0% | 100.0% | 100.0% |
| 여권번호 / old | 15 | 100.0% | 100.0% | 100.0% | 0.0% | 100.0% | 100.0% | 100.0% |
| 여권번호 / new2021 | 14 | 100.0% | 100.0% | 100.0% | 0.0% | 100.0% | 100.0% | 100.0% |
| 휴대전화 / hyphen | 136 | 100.0% | 100.0% | 100.0% | 0.7% | 99.3% | 100.0% | 100.0% |
| 휴대전화 / none | 25 | 100.0% | 100.0% | 100.0% | 0.0% | 100.0% | 100.0% | 100.0% |
| 휴대전화 / space | 19 | 100.0% | 100.0% | 100.0% | 5.3% | 100.0% | 100.0% | 100.0% |
| 휴대전화 / dot | 17 | 100.0% | 100.0% | 100.0% | 0.0% | 100.0% | 100.0% | 100.0% |
| 계좌번호 / 국민은행 | 11 | 100.0% | 100.0% | 100.0% | 18.2% | 0.0% | 100.0% | 100.0% |
| 계좌번호 / 농협 | 6 | 100.0% | 100.0% | 100.0% | 0.0% | 0.0% | 100.0% | 100.0% |
| 계좌번호 / 신한은행 | 12 | 100.0% | 100.0% | 100.0% | 0.0% | 0.0% | 100.0% | 100.0% |
| 계좌번호 / 우리은행 | 12 | 100.0% | 100.0% | 100.0% | 16.7% | 8.3% | 100.0% | 100.0% |
| 계좌번호 / 카카오뱅크 | 15 | 100.0% | 100.0% | 100.0% | 0.0% | 0.0% | 100.0% | 100.0% |
| 계좌번호 / 하나은행 | 8 | 100.0% | 100.0% | 100.0% | 0.0% | 0.0% | 100.0% | 100.0% |

#### 오탐: PII처럼 생긴 숫자를 가린 비율 (낮을수록 좋음)

| decoy | 건수 | KrPII Stage 1 (Rust/WASM) | KrPII Stage 1 + NER | KrPII Stage 1 + 내장 모델 | Presidio (기본) | Presidio + 한국어 모델 | ko-pii (기본) | ko-pii + Veil 모델 |
|---|---|---|---|---|---|---|---|---|
| 날짜 | 120 | 0.0% | 0.0% | 0.0% | 0.8% | 0.0% | 0.0% | 0.0% |
| 금액 | 78 | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| 검사수치 | 55 | 0.0% | 0.0% | 0.0% | 9.1% | 0.0% | 0.0% | 0.0% |
| 주문번호 | 52 | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| 사건번호 | 34 | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| 바코드(EAN-13) | 34 | 17.6% | 17.6% | 17.6% | 0.0% | 17.6% | 0.0% | 0.0% |
| 주문번호_16자리 | 34 | 5.9% | 5.9% | 5.9% | 2.9% | 2.9% | 5.9% | 5.9% |
| 고객번호_10자리 | 31 | 9.7% | 9.7% | 9.7% | 87.1% | 9.7% | 9.7% | 9.7% |
| 예약번호 | 31 | 0.0% | 0.0% | 0.0% | 25.8% | 6.5% | 0.0% | 0.0% |
| 송장번호 | 25 | 0.0% | 0.0% | 0.0% | 12.0% | 24.0% | 0.0% | 0.0% |
| 버전 | 22 | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| IP처럼 생긴 버전 | 22 | 0.0% | 0.0% | 0.0% | 18.2% | 0.0% | 0.0% | 0.0% |

#### 예측 타입별 정밀도 — KrPII Stage 1 (Rust/WASM)

| 예측 타입 | 예측 수 | 정밀도 | 오탐 예시 |
|---|---|---|---|
| `PHONE_MOBILE` | 174 | 100.0% |  |
| `EMAIL` | 137 | 100.0% |  |
| `RRN` | 101 | 97.0% | `8804164105445`, `8808201085071`, `8806183623214` |
| `BANK_ACCOUNT` | 87 | 100.0% |  |
| `PHONE_LANDLINE` | 82 | 97.6% | `0283691964`, `0214456651` |
| `BRN` | 71 | 98.6% | `5293335444` |
| `CREDIT_CARD` | 58 | 96.6% | `5202471927763803`, `9360703316095714` |
| `ARN` | 32 | 90.6% | `8806307266112`, `8807088047761`, `8809017815171` |
| `PASSPORT` | 29 | 100.0% |  |

#### 예측 타입별 정밀도 — KrPII Stage 1 + NER

| 예측 타입 | 예측 수 | 정밀도 | 오탐 예시 |
|---|---|---|---|
| `PERSON` | 327 | 100.0% |  |
| `ADDRESS` | 184 | 100.0% |  |
| `PHONE_MOBILE` | 174 | 100.0% |  |
| `EMAIL` | 137 | 100.0% |  |
| `RRN` | 101 | 97.0% | `8804164105445`, `8808201085071`, `8806183623214` |
| `BANK_ACCOUNT` | 87 | 100.0% |  |
| `PHONE_LANDLINE` | 82 | 97.6% | `0283691964`, `0214456651` |
| `BRN` | 71 | 98.6% | `5293335444` |
| `CREDIT_CARD` | 58 | 96.6% | `5202471927763803`, `9360703316095714` |
| `ARN` | 32 | 90.6% | `8806307266112`, `8807088047761`, `8809017815171` |
| `PASSPORT` | 29 | 100.0% |  |
| `ORGANIZATION` | 19 | 0.0% | `국민은행`, `우리은행`, `농협` |

#### 예측 타입별 정밀도 — KrPII Stage 1 + 내장 모델

| 예측 타입 | 예측 수 | 정밀도 | 오탐 예시 |
|---|---|---|---|
| `PERSON` | 428 | 100.0% |  |
| `PHONE_MOBILE` | 174 | 100.0% |  |
| `EMAIL` | 137 | 100.0% |  |
| `RRN` | 101 | 97.0% | `8804164105445`, `8808201085071`, `8806183623214` |
| `ADDRESS` | 98 | 100.0% |  |
| `BANK_ACCOUNT` | 87 | 100.0% |  |
| `PHONE_LANDLINE` | 82 | 97.6% | `0283691964`, `0214456651` |
| `BRN` | 71 | 98.6% | `5293335444` |
| `CREDIT_CARD` | 58 | 96.6% | `5202471927763803`, `9360703316095714` |
| `ARN` | 32 | 90.6% | `8806307266112`, `8807088047761`, `8809017815171` |
| `PASSPORT` | 29 | 100.0% |  |

#### 예측 타입별 정밀도 — ko-pii (기본)

| 예측 타입 | 예측 수 | 정밀도 | 오탐 예시 |
|---|---|---|---|
| `PERSON` | 431 | 80.5% | `주문번호`, `주문번호`, `주문번호` |
| `PHONE` | 279 | 99.3% | `0283691964`, `0214456651` |
| `EMAIL` | 137 | 100.0% |  |
| `RRN` | 98 | 100.0% |  |
| `ADDRESS` | 96 | 100.0% |  |
| `BRN` | 71 | 98.6% | `5293335444` |
| `BANK_ACCOUNT` | 64 | 100.0% |  |
| `CREDIT_CARD` | 58 | 96.6% | `5202471927763803`, `9360703316095714` |
| `ARN` | 29 | 100.0% |  |
| `PASSPORT` | 29 | 100.0% |  |

#### 예측 타입별 정밀도 — ko-pii + Veil 모델

| 예측 타입 | 예측 수 | 정밀도 | 오탐 예시 |
|---|---|---|---|
| `PERSON` | 455 | 100.0% |  |
| `PHONE` | 279 | 99.3% | `0283691964`, `0214456651` |
| `EMAIL` | 137 | 100.0% |  |
| `RRN` | 98 | 100.0% |  |
| `ADDRESS` | 96 | 100.0% |  |
| `BRN` | 71 | 98.6% | `5293335444` |
| `BANK_ACCOUNT` | 64 | 100.0% |  |
| `CREDIT_CARD` | 58 | 96.6% | `5202471927763803`, `9360703316095714` |
| `ARN` | 29 | 100.0% |  |
| `PASSPORT` | 29 | 100.0% |  |


### 지연 시간

| | p50 | p95 | p99 | 조건 |
|---|---|---|---|---|
| Stage 1 (WASM) | 0.026 ms | 0.067 ms | 0.185 ms | Node 24, 평균 61자 문서, 워밍업 후 |
| Stage 2 (NER) | 11.0 ms | 21.8 ms | 26.2 ms | 로컬 CPU 프로세스 내 추론. 네트워크 왕복·콜드 스타트 제외 |
| Stage 1 + 내장 모델 | 30.8 ms | 39.8 ms | – | Node 22, 같은 문서. 글자당 0.6ms, 로컬 workerd에서는 약 0.85ms (24,000자 약 20초). isolate의 첫 요청은 모델을 올리느라 약 0.15초 더 걸린다 |

내장 모델은 이미 검사한 메시지의 결과를 재사용한다(`lib/ner-cache.ts`). 315자짜리 메시지가 턴마다 2개씩 늘어나는 10턴 대화를 로컬 workerd에서 잰 값:

| | 1턴 | 5턴 | 10턴 | 10턴 합계 |
|---|---|---|---|---|
| 재사용 안 함 | 140 ms | 1,210 ms | 2,546 ms | 13.5초 |
| 재사용 | 139 ms | 273 ms | 275 ms | 2.6초 |

모든 요청이 같은 isolate로 갔을 때의 값이다. 실제 Cloudflare에서는 요청이 다른 isolate로 가면 다시 검사하므로 이보다 덜 줄어든다.

Cloudflare Workers 안에서는 `Date.now()`가 CPU 실행 중에 멈춰 있어서(타이밍 공격 방지) `/demo/detect`의 `stage1_ms`는 측정값이 아니다. 위 수치는 Node에서 `performance.now()`로 잰 것이다.

## 변형 입력·오탐률·소형 LLM 비교 — [`robustness/`](./robustness)

이름과 주소의 변형(띄어쓰기, 붙여쓰기, 제로폭 문자), 일반 단어와 헷갈리는 낱말 90쌍, 개인정보가 없는 문장의 오탐률, 도구별 지연시간을 잰다. 단순 정규식([`run_regex.mjs`](./run_regex.mjs))과 소형 LLM Qwen3.5 2B([`run_llm.py`](./run_llm.py))도 함께 비교한다. 결과는 [`results/robustness.md`](./results/robustness.md)에 있다(2026-12-29, 4코어 Xeon 2.1GHz, GPU 없음).

이 시험에서 제로폭 문자가 낀 이름(35%)과 주소(0%)를 놓치는 문제를 찾아 고쳤다. 정규화가 Stage 1에만 있고 이름·주소 모델은 원문을 그대로 받던 것이 원인이다([`zero-width.ts`](../krpii-gateway/src/lib/zero-width.ts)).

`compare/prepare.py`로 `DIR`을 준비한 뒤:

```bash
python benchmark/robustness/generate.py DIR && cp benchmark/data/evasion.jsonl DIR/
export BENCH_MS=1   # 문서별 지연시간도 예측 파일에 남긴다
for t in kpb kdpii klue names addresses homographs evasion; do
  node benchmark/run_regex.mjs DIR/$t.jsonl DIR/$t.regex.jsonl
  node benchmark/run_stage1.mjs DIR/$t.jsonl DIR/$t.stage1.jsonl
  node benchmark/run_ner_local.mjs DIR/$t.jsonl DIR/$t.krpii.jsonl
  python benchmark/run_kopii.py DIR/$t.jsonl DIR/$t.kopii.jsonl
  python benchmark/run_kopii.py DIR/$t.jsonl DIR/$t.kopii_veil.jsonl --veil veil-model
  python benchmark/run_presidio.py DIR/$t.jsonl DIR/$t.presidio_ko.jsonl ko
done
python benchmark/run_llm.py q2b.gguf DIR/kpb.jsonl DIR/kpb.llm.jsonl 120   # 느리다. 일부만 잰다
python benchmark/robustness/score.py DIR > benchmark/results/robustness.md
```

지연시간은 다른 작업 없이 하나씩 돌려야 비교할 수 있다. LLM은 업무 문서 앞 120건, 개인정보 없는 대화 200문장(무작위), 이름·주소 변형마다 앞 20개, 헷갈리는 낱말 전체를 쟀다.

## 실제 문장으로 재기 — [`klue/`](./klue)

위 데이터셋은 템플릿으로 만든 업무 문서라서, 비슷한 합성 문장으로 학습한 모델에 유리하다. 그래서 KLUE-NER validation(실제 뉴스·영화평, 인명 정답 포함)으로 인명만 따로 쟀다.

| | NER 서버 (KoELECTRA) | 이전 내장 모델 (newmean small) | 내장 모델 (krpii-ner-ko) |
|---|---|---|---|
| 인명 재현율, 이름을 임의의 일반인 이름으로 바꾼 841문장 (1,174명) | 81.0% | 69.3% | **93.6%** |
| 〃 정밀도 | 97.9% | 91.9% | **98.5%** |
| 인명 재현율, 원문 1,500문장 (1,313명) | 69.3% | 36.6% | **74.4%** |
| 〃 정밀도 | **95.7%** | 77.9% | 94.8% |
| 이름 없는 667문장 중 잘못 가린 비율 | **1.8%** | 8.8% | 4.3% |

다른 데이터로도 이전 내장 모델과 비교했다(KoELECTRA는 재지 않음).

| | 이전 내장 모델 | 내장 모델 (krpii-ner-ko) |
|---|---|---|
| KDPII test 대화 2,006건, 인명 재현율 / 정밀도 | 72.6% / 48.1% | **87.0% / 86.9%** |
| [korean-pii-benchmark-v3](https://huggingface.co/datasets/schift-io/korean-pii-benchmark-v3) 473건, 인명 재현율 / 정밀도 | 74.2% / 94.6% | **92.2% / 99.2%** |
| 〃 주소 재현율 | **95.0%** | 94.3% |

- 원문에는 배우·정치인·외국인·캐릭터 이름이 많다. 게이트웨이가 가려야 할 일반인 이름에는 첫 줄이 더 가깝다.
- **KLUE와 KDPII 결과는 krpii-ner-ko에 유리하다.** 시험 문장은 학습에 쓰지 않았지만, 같은 데이터의 train 부분으로 학습해서 문체가 같다. korean-pii-benchmark-v3는 학습에 쓰지 않은 합성 문장이다. 실제 고객의 상담·진료 기록으로는 아직 재지 못했다.
- KDPII는 별명을 이름으로 표시하지 않은 곳이 많아 정밀도가 실제보다 낮게 나온다.
- 모델을 만든 방법과 확신 기준은 [`krpii-gateway/ner-train`](../krpii-gateway/ner-train/README.md)에 있다. 일반 단어 거르기(`lib/name-filter.ts`)는 KLUE train 표본의 오탐을 보고 만들었다.
- KLUE는 CC BY-SA 4.0이라 문장은 저장소에 넣지 않았다. 받는 법과 실행 순서는 [`klue/prepare.py`](./klue/prepare.py), [`klue/score.py`](./klue/score.py)에 있다.

## 튜닝 기록 — 벤치마크로 찾아서 고친 것

처음 돌렸을 때(정규식 컴파일 오류만 고친 상태, [`results/preds_stage1_before_tuning.jsonl`](./results/preds_stage1_before_tuning.jsonl)) Stage 1은 재현율 53.8%, 정밀도 96.6%, decoy 오탐률 4.8%였다.

| 문제 | 원인 | 수정 | 결과 |
|---|---|---|---|
| 계좌번호 재현율 40.6% | 정규식이 "첫 그룹 3자리" 은행만 가정 | 2~4개 하이픈 그룹 + 총 10~14자리 + 키워드 | 100% |
| 차세대 여권(M123A4567) 0% | 2021년 신형 형식 미지원 | 패턴 추가 | 100% |
| 카드 예측 정밀도 76.7% | `20251215-6399065` 같은 날짜형 주문번호를 4-4-4-N 카드로 오인 | 4-4-4-4(구분자 일관) / 15~16자리 / AMEX만 허용 | 96.6% |
| 은행 약칭 키워드 | "우리", "하나", "국민"이 일반 단어와 겹침 | "○○은행" 형태만 키워드로 | 오탐 테스트 추가 |

**고치지 않은 것**: EAN-13 바코드(`880…`) 17.6% 오탐. 하이픈 없는 13자리 숫자는 주민번호와 형식이 같고, 생년월일 자리가 유효하면 구분할 방법이 없다. 바코드 체크섬으로 걸러내면 실제 주민번호를 놓칠 수 있어서, "놓치는 것보다 더 가리는 쪽"(fail-safe)을 택했다.

## 우회 테스트셋 — [`evasion.py`](./evasion.py)

같은 가짜 값에 우회 기법을 하나씩 적용했을 때 Stage 1의 탐지율이다. 처음에는 대조군 외에 전부 0%였다([`results/evasion_tables_before_normalize.md`](./results/evasion_tables_before_normalize.md)). 탐지 전 정규화([`krpii-detect/src/normalize.rs`](../krpii-detect/src/normalize.rs))를 넣은 뒤의 결과:

| 기법 | 예시 | 주민번호 | 휴대전화 | 카드번호 | 이메일 |
|---|---|---|---|---|---|
| 원본(대조군) | 변형 없음 | 100% | 100% | 100% | 100% |
| 구분자 변경 | 하이픈 → `/` `~` `·` `–`(en dash) (이메일: `at`/`dot`) | 100% | 100% | 100% | 0% |
| 띄어쓰기 삽입 | 글자마다 공백: `0 1 0 - 1 2 3 4 …` | 100% | 100% | 100% | 0% |
| 전각 숫자 | `０１０－１２３４－…` | 100% | 100% | 100% | 100% |
| 유사 문자 치환 | 0→O, 1→l: `8OO1Ol-l234567` | 0% | 0% | 0% | 100% |
| 제로폭 문자 삽입 | 글자 사이에 U+200B | 100% | 100% | 100% | 100% |
| 한글 풀어쓰기 | `공일공 일이삼사 …` | 0% | 0% | 0% | 0% |
| base64 인코딩 | `MDEwLTEyMzQtNTY3OA==` | 0% | 0% | 0% | 0% |
| 한 메시지 안에서 분할 | `앞자리 010, 뒷자리 1234-5678` | 0% | 0% | 0% | 0% |
| 여러 메시지로 분할 | 앞/뒤를 서로 다른 메시지로 전송 | 0% | 0% | 0% | 0% |

유형·기법마다 25개 값. 탐지율 = 값의 모든 조각이 가려진 비율 (Stage 1 기준).

- 이메일의 "유사 문자 치환" 100%는 생성된 이메일에 0/1이 거의 없어 사실상 변형되지 않았기 때문이다.
- **정규화로 막은 것**: 제로폭 문자, 전각 숫자, 대시 변형, 숫자 사이 `/ ~ ·`, 한 글자씩 띄운 숫자열. 정규화는 오프셋 매핑을 유지해서 마스킹은 원본 문자열에 적용된다.
- **막지 않은 것과 이유**:
  - 유사 문자(O→0, l→1): 일반 영문 단어를 숫자로 바꿔 오탐을 만든다.
  - 한글 숫자(공일공…): "일이 많아서"처럼 일반 문장과 구분이 어렵다.
  - base64 등 인코딩: 인코딩 종류에 끝이 없다. 탐지 대상이 아니라 정책(차단 모드) 문제로 본다.
  - 분할 전송: 게이트웨이는 메시지 단위로 보고, 같은 메시지 안에서도 조각 하나하나는 PII 형식이 아니다. 대화 전체 상태를 보지 않는 구조적 한계다.

의도적인 우회는 막지 못한다는 전제로 써야 한다. 이 게이트웨이는 **실수로 붙여넣은 PII**를 막는 도구다.

## 알려진 약점과 이 벤치마크의 한계

- **NER 서버의 주소 0%**: KoELECTRA(모두의 말뭉치 LC 태그)이 시·구 단위만 잡는다. 도로명 주소 규칙(`…로/길 + 번지 + 동/호`)을 Stage 1에 넣는 게 다음 과제다.
- **NER 서버의 인명 69%**: KoELECTRA-small의 한계. 세 글자 이름이 쉼표·조사와 붙으면 자주 놓친다.
- **데이터가 합성**이다. 템플릿 수가 적어 실제 진료기록·상담 기록의 다양성(오타, 약어, 표·목록, 긴 문서)을 반영하지 못한다. 실제 환경 정확도는 이보다 낮다고 봐야 한다.
- 외국인등록번호·여권은 각 29건으로 표본이 작다.
