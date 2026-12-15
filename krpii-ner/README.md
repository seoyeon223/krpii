# KrPII NER Service (Stage 2)

KrPII Gateway의 Stage 2 — 한국어 NER + 의료/금융 도메인 룰.

**역할**: Cloudflare Workers (Stage 1)가 정규식+체크섬으로 못 잡는 PII를 추출.
- 인명 (이름)
- 주소
- 조직명
- 환자 ID, 처방 번호, 임상시험 ID
- 진단 코드 (의료 컨텍스트 있을 때만)
- 가상자산 지갑 주소

## 아키텍처 위치

```
[Gateway / Cloudflare Workers]
    │
    │  POST /detect
    │  { "text": "환자 홍길동님은..." }
    ↓
[NER Service / Fly.io NRT]
    ├─ KoELECTRA-small-v3-modu-ner  (인명/주소/조직)
    └─ Domain Rules (의료/금융 정규식)
    │
    ↓
[Gateway] 결과 받아서 Stage 1과 병합 → 마스킹
```

## 모델 선택 근거

| 모델 | 크기 | 선택 |
|---|---|---|
| Leo97/KoELECTRA-small-v3-modu-ner | ~60MB | ✅ 256~512MB RAM, CPU에서 동작 |
| KLUE RoBERTa-base 계열 | ~500MB | ❌ 메모리 |
| 외부 LLM API | - | ❌ 원문을 외부로 보내게 됨 (SECURITY.md "Stage 3") |

### 실측 정확도 ([benchmark](../benchmark/README.md))

모델 카드의 일반 도메인 F1 대신, 이 프로젝트의 합성 데이터셋(진료기록·상담·배송·인사 문장)으로 직접 쟀다.

| 유형 | 재현율 (스팬 전체를 가린 비율) | 정밀도 |
|---|---|---|
| 인명 | 69.1% | 100% |
| 주소 | 0% (시·구만 잡고 도로명·동호수는 남김, 글자 기준 약 30%) | 100% |

지연: p50 11ms / p95 22ms (로컬 CPU, 평균 61자, 네트워크 제외)

## 데이터 처리와 위치

- **기본 배포 리전은 도쿄(Fly.io `nrt`)**다. Fly.io에는 한국 리전이 없다. 텍스트가 한국 밖으로 나가면 안 되는 환경에서는 이 이미지를 국내 리전에 직접 띄울 것.
- 게이트웨이는 Stage 1이 찾은 번호류를 같은 길이의 `#`로 지운 뒤 보낸다. 이름·주소·문맥은 그대로 온다.
- 요청 본문과 탐지 결과는 로그에 남기지 않는다 (uvicorn `--no-access-log`, 애플리케이션 로그에 본문 미기록).
- `X-API-Key`는 상수 시간 비교로 검증한다. `NER_API_KEY`가 비어 있으면 인증 없이 열리므로 운영에서는 반드시 설정.

## 로컬 개발

```bash
# 1) 의존성 설치 (venv 추천)
python -m venv .venv && source .venv/bin/activate
pip install -e ".[dev]"

# CPU torch (이미지 가벼움)
pip install torch --index-url https://download.pytorch.org/whl/cpu

# 2) 로컬 실행
NER_API_KEY=dev-key uvicorn app.main:app --reload --port 8080

# 3) 테스트
pytest tests/ -v

# 4) 수동 호출
curl -X POST http://localhost:8080/detect \
  -H "Content-Type: application/json" \
  -H "X-API-Key: dev-key" \
  -d '{"text":"홍길동님은 서울대병원 환자입니다. 차트번호 C-12345"}'
```

### 의존성과 모델 고정 (공급망)

- 배포 이미지는 `requirements.lock`(버전 + sha256 해시)으로만 설치합니다 (`pip install --require-hashes`). 맨 위 주석의 `uv pip compile` 명령으로 다시 만듭니다.
- 모델은 커밋 해시로 고정하고 safetensors만 읽습니다 (`NER_MODEL_REVISION`, 기본값은 `app/ner.py`의 `DEFAULT_REVISION`). 실행 이미지는 `HF_HUB_OFFLINE=1`이라 기동 중 모델을 내려받지 않습니다.
- CI가 이미지를 빌드해 기동·인증·추론을 확인하고, `pip-audit`이 lock 파일을 매주 검사합니다.

실제 응답 (2026-12-15, CPU):
```json
{
  "matches": [
    { "entity_type": "PERSON", "start": 0, "end": 3, "matched_text": "홍길동", "confidence": 0.9363, "source": "ner" },
    { "entity_type": "ORGANIZATION", "start": 6, "end": 11, "matched_text": "서울대병원", "confidence": 0.9138, "source": "ner" },
    { "entity_type": "PATIENT_ID", "start": 24, "end": 31, "matched_text": "C-12345", "confidence": 0.95, "source": "domain" }
  ],
  "elapsed_ms": 12
}
```

오프셋은 Python 문자열 인덱스(코드 포인트)다. 한글·숫자는 JS(UTF-16) 인덱스와 같지만, 이모지 같은 BMP 밖 문자가 앞에 있으면 어긋난다.

## Fly.io 배포

```bash
# 1) Fly CLI 설치
curl -L https://fly.io/install.sh | sh

# 2) 로그인 + 앱 생성
fly auth login
fly launch --no-deploy  # fly.toml 자동 생성 — 우리 건 이미 있으니 덮어쓰지 말기

# 3) Secret 등록 — Gateway와 같은 키
fly secrets set NER_API_KEY=$(openssl rand -hex 32)

# 4) 배포
fly deploy

# 5) 헬스 체크
curl https://krpii-ner.fly.dev/health
```

## 비용 (1인 운영 기준)

| 사용량 | 월 비용 (Fly.io) |
|---|---|
| 0 req (auto-stop) | $0 |
| ~10K req/월, 1 머신 256MB | ~$2 |
| ~100K req/월, 1 머신 512MB | ~$4 |
| ~1M req/월, 항상 켜진 머신 | ~$10-15 |

`auto_stop_machines = "suspend"` 설정으로 트래픽 없을 때 자동 정지.
콜드 스타트는 ~3-5초 (모델 이미지 캐시됨).

## 운영 팁

**메모리 압박 모니터링**:
```bash
fly status
fly logs | grep -i "memory\|oom"
```

OOM 발생 시:
- `TORCH_THREADS=1`로 줄임
- `memory = "1gb"`로 올림 (월 $6.40)

**캐시는 두지 않는다**: 텍스트를 키로 캐시하면 원문을 저장하는 것과 같다.

**정확도를 올리려면**: 주소는 도로명 주소 규칙(`…로/길 + 번지 + 동/호`)을 도메인 룰로 추가하는 것이 가장 효과가 크다 (벤치마크에서 주소 재현율 0%).

## 의도적으로 안 한 것

- **GPU 사용**: CPU에서 p50 11ms (벤치마크 실측)로 충분
- **배치 GPU 추론**: 위와 같은 이유
- **모델 quantization**: 추후 ONNX 변환 + INT8 가능. 지금은 불필요
- **외부 LLM 호출**: PII를 찾으려고 원문을 외부 LLM에 보내지 않는다 (SECURITY.md "Stage 3")

## 라이선스

MIT
