# Contributing to KrPII Gateway

기여해주셔서 감사합니다. PR 환영하지만, 제가 개인 프로젝트로 운영하므로 응답이 느릴 수 있습니다.

## 🤝 기여 형태

### 환영합니다
- 🐛 **버그 리포트** — 재현 가능한 케이스
- ✨ **새 PII 패턴** — 한국 식별 체계 누락 사례
- 📝 **테스트 추가** — 특히 false positive/negative
- 📚 **문서 개선** — 다른 LLM 통합 가이드
- 🌍 **다국어 지원** — 영어/일본어 등

### 조심스럽게 받습니다
- 🏗️ **큰 아키텍처 변경** — 이슈 먼저 논의
- 💸 **유료 서비스 통합** — 사용자에게 비용 부담 주는 변경
- 🔐 **암호화 알고리즘 변경** — 보안 검토 필수

### 받기 어렵습니다
- 의료 데이터 등 실제 PII가 포함된 테스트 케이스 (가명 처리한 합성 데이터만)
- 라이선스 변경 제안
- 특정 회사 전용 기능

## 🐛 버그 리포트

좋은 버그 리포트는 다음을 포함합니다:

```markdown
**환경**:
- OS: macOS 14.x / Ubuntu 22.04 / WSL2 등
- Node 버전: v22.x (CI와 동일)
- 어느 프로젝트: krpii-gateway / krpii-ner / 등

**재현 단계**:
1. ...
2. ...
3. ...

**기대 동작**:
주민번호 800101-1234567이 마스킹되어야 함

**실제 동작**:
마스킹 안 됨

**입력 예 (가명 처리된 데이터만)**:
```
환자 800101-1234567...
```

**관련 로그**:
```
[에러 메시지 복붙]
```
```

## ✨ PR 가이드라인

### 1. 이슈 먼저 만드세요 (큰 변경)

코드 작성 전에 다음과 같이 이슈 등록:
- 무엇을 변경할 건가?
- 왜 필요한가?
- 어떤 영향이 있나?

### 2. 작게 나눠주세요

큰 PR보다 작은 PR이 검토 빠릅니다.
- 새 기능 1개 = 1 PR
- 버그 수정 = 1 PR

### 3. 테스트 추가 필수

새 기능/버그 수정에는 테스트 추가:

```bash
# Gateway (최초 1회 npm run build:wasm && npm run build:ner)
cd krpii-gateway && npm test

# NER 서버
cd krpii-ner && pytest tests/
cd krpii-admin && uv run pytest   # PostgreSQL 필요 (krpii-admin/README.md)

# Rust 라이브러리
cd krpii-detect && cargo test
```

특히 PII 탐지 관련 변경은 **false positive 테스트도 추가**:

```typescript
// 좋은 예
test("일반 숫자 시퀀스는 RRN으로 탐지하지 않음", () => {
  const text = "주문번호 800101-1234567 입니다";  // 같은 형식이지만 컨텍스트 다름
  const matches = detect(text);
  // 컨텍스트 키워드 없으면 보수적으로 처리
  expect(matches.length).toBe(0);  // 또는 confidence < 0.7
});
```

### 4. 커밋 메시지

한국어/영어 모두 OK. 명확한 prefix 권장:

```
feat: RRN 패턴에 1900년대생 처리 추가
fix: BRN 체크섬 algorithm 1자리 누락 수정
docs: Gemini 통합 가이드 추가
test: 휴대전화 011 패턴 엣지 케이스
refactor: 마스킹 로직 분리
chore: 의존성 업데이트
```

### 5. CHANGELOG.md 업데이트

기능 변경/추가 시 [CHANGELOG.md](./CHANGELOG.md)에 기록:

```markdown
## [Unreleased]
### Added
- 운전면허번호 패턴 추가 (@깃허브아이디 #15)

### Fixed
- BRN 체크섬 첫 자리 0 처리 (@깃허브아이디 #18)
```

## 🧪 PII 패턴 추가 가이드

탐지 로직은 **`krpii-detect`(Rust) 한 곳에만** 있습니다. 게이트웨이는 이를 WASM으로 빌드해 씁니다. 아래 예시는 개념 설명용 TypeScript이고, 실제 구현은 `krpii-detect/src/patterns.rs`, `detector.rs`, 테스트는 같은 파일의 `#[cfg(test)]`에 추가합니다.

새 한국 PII 패턴을 추가할 때:

### 1. 형식 명세

```typescript
// 형식: XXX-XX-XXXXX
// 예시: 220-81-83676 (체크섬을 통과하는 공개 예시 번호)
// 길이: 10자리 숫자 + 하이픈 2개
// 체크섬: 있음 (가중치 [1,3,7,1,3,7,1,3,5])
```

### 2. 정규식 + 컨텍스트

```typescript
// 컨텍스트 키워드 (선택, false positive 감소)
const BRN_KEYWORDS = ["사업자", "사업자등록", "법인", "회사"];

// 정규식
const BRN_PATTERN = /\b(\d{3})-?(\d{2})-?(\d{5})\b/g;
```

### 3. 체크섬 함수 (있다면)

```typescript
export function validateBrn(brn: string): boolean {
  const digits = brn.replace(/-/g, "").split("").map(Number);
  if (digits.length !== 10) return false;
  
  const weights = [1, 3, 7, 1, 3, 7, 1, 3, 5];
  // ... 알고리즘 ...
}
```

### 4. 단위 테스트

```typescript
describe("BRN detection", () => {
  test("진짜 사업자번호 탐지", () => {
    expect(detectBrn("220-81-83676")).toBe(true);
  });
  
  test("가짜 사업자번호 거부 (체크섬 실패)", () => {
    expect(detectBrn("220-81-83677")).toBe(false);
  });
  
  test("형식 오류 거부", () => {
    expect(detectBrn("220-8-83676")).toBe(false);
  });
});
```

### 5. 벤치마크로 확인

패턴을 바꿨다면 정확도와 오탐이 어떻게 변했는지 PR에 적어 주세요.

```bash
node benchmark/run_stage1.mjs && python benchmark/score.py
python benchmark/evasion.py score   # 우회 테스트셋
```

새 형식을 지원한다면 `benchmark/generate_dataset.py`에 그 형식(정답)과 헷갈리기 쉬운 숫자(decoy)를 함께 추가해 주세요.

## 🔐 보안 이슈

**보안 취약점을 발견한 경우 공개 이슈로 등록하지 마세요.**

대신:
1. 메인테이너에게 비공개 연락 (GitHub Security Advisories)
2. 영향 범위 + 재현 방법 + 제안 패치 포함
3. 30일 내 응답 약속 (개인 프로젝트라 변동 가능)

## 📜 라이선스 동의

기여하시는 모든 코드는 본 프로젝트의 MIT 라이선스를 따릅니다.

PR을 제출하면 다음에 동의한 것으로 간주됩니다:
- 본인이 작성한 코드이거나 적절한 권리를 가지고 있음
- 본 프로젝트의 MIT 라이선스에 동의
- 향후 추가 보상을 요구하지 않음

## 💬 질문

PR/이슈 외 질문은:
- GitHub Discussions (있다면)
- 또는 이슈에 `question` 라벨

답변 시간: **best-effort**, 보장 없음. 개인 프로젝트의 한계 이해 부탁드립니다.

---

기여해주셔서 다시 한 번 감사합니다. 🙏
