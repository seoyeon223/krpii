# KrPII Design Demo

> 📦 **아카이브** — 상업화를 시도하던 시기(v0.1.0)에 만든 정적 시안입니다. 페이지 안의 요금제, 연락처(`krpii.io`), "데이터 한국 체류 보증", "검증된" 같은 문구는 현재 프로젝트 상태와 맞지 않습니다. 실제 정확도는 [benchmark](../benchmark/README.md), 보안 모델은 [SECURITY.md](../SECURITY.md)를 보세요.

KrPII Gateway의 디자인 시스템 데모. 단일 HTML 파일.

## 미리보기

```bash
open index.html
```

또는 WSL에서:
```bash
explorer.exe index.html
```

## 디자인 컨셉

**"Refined editorial × technical precision"**

의료/금융 컴플라이언스 도구에 어울리는 진중한 톤. 흔한 AI SaaS 보라색 그라데이션이 아닌, 절제된 색감 + 한국어 본문 우선 디자인.

### 디자인 토큰

| 항목 | 값 |
|---|---|
| 본문 폰트 | Pretendard (한국어 본문 최적) |
| 디스플레이 | Fraunces (책 같은 인상) |
| 모노스페이스 | JetBrains Mono (데이터/코드) |
| 베이스 | `#FAFAF7` (off-white) |
| 텍스트 | `#171612` (ink) |
| 액센트 | `#3D4FE8` (cobalt) |
| 위험 | `#D9421A` (절제된 빨강) |

### PII 카테고리별 색상

| 카테고리 | 색상 (HEX) | 예시 |
|---|---|---|
| Identity | `#7C2D12` (적갈) | 주민번호, 이름 |
| Contact | `#1E3A8A` (짙은 파랑) | 휴대전화, 이메일 |
| Financial | `#581C87` (보라) | 신용카드, 계좌 |
| Medical | `#7C2D12` (적갈) | 환자ID, 처방 |
| Location | `#365314` (짙은 녹색) | 주소, 조직 |

## 한국어 PII 라벨 시스템

영어 라벨 대신 한국어 라벨 사용. 의료/금융 환경 사용자에게 더 직관적:

- `RRN` → 주민번호
- `BRN` → 사업자번호
- `PATIENT_ID` → 환자ID
- `CREDIT_CARD` → 신용카드
- 외 20+ 종류

## 라이선스

MIT. 디자인 시스템 자유롭게 참고/수정해서 사용 가능.
