-- KrPII Gateway 감사 로그 스키마
-- ⚠️ 중요: 이 테이블에는 절대 PII 원본 값을 저장하지 않습니다.
-- 모든 컴플라이언스 증빙은 메타데이터로만 구성됩니다.

CREATE TABLE IF NOT EXISTS audit_events (
  id              TEXT PRIMARY KEY,           -- ULID
  user_id         TEXT NOT NULL,              -- 가입자 ID
  virtual_key_id  TEXT NOT NULL,              -- 가상 키 ID (vk_...). 원본 키(kp_...)가 아님
  request_id      TEXT NOT NULL,              -- 클라이언트 추적용
  ts              INTEGER NOT NULL,           -- Unix epoch ms
  upstream        TEXT NOT NULL,              -- 'openai' | 'anthropic' | 'gemini'
  model           TEXT,                       -- 'gpt-5.4-mini' 등
  -- PII 통계 (JSON): [{"type":"RRN","count":2,"confidence_avg":0.95}, ...]
  pii_summary     TEXT NOT NULL,
  -- 토큰 사용량 (LLM 응답에서 추출)
  tokens_in       INTEGER,
  tokens_out      INTEGER,
  -- 추정 비용 (microcent: 1/1,000,000 cent. lib/budget.ts의 가격표로 계산)
  cost_microcents INTEGER,
  -- 처리 결과
  status          INTEGER NOT NULL,           -- HTTP status
  blocked_reason  TEXT,                       -- NULL if not blocked
  latency_ms      INTEGER,
  -- 요청을 처리한 Cloudflare 데이터센터 (request.cf.colo). 데이터 위치 확인용
  region          TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_user_ts ON audit_events(user_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_vkey_ts ON audit_events(virtual_key_id, ts DESC);

-- 사용자 / 가상 키 테이블 (Supabase에도 있지만, Workers에서 빠른 조회용 캐시 미러)
CREATE TABLE IF NOT EXISTS virtual_keys (
  id              TEXT PRIMARY KEY,           -- 'vk_xxxx' 형식 (원본 키 아님)
  user_id         TEXT NOT NULL,
  name            TEXT,                       -- 사용자가 설정한 라벨
  upstream        TEXT NOT NULL,              -- 'openai' | 'anthropic' | 'gemini'
  -- 진짜 키는 KEYS_KV에 봉투 암호화로 저장. 여기엔 ID 참조만
  encrypted_key_ref TEXT NOT NULL,
  -- 정책
  detection_mode  TEXT DEFAULT 'balanced',    -- fast | balanced | thorough
  block_on_pii    INTEGER DEFAULT 0,          -- 0 = mask, 1 = block
  daily_budget_microcents INTEGER,            -- 하루(KST) 한도, microcent. NULL = unlimited
  -- 상태
  status          TEXT DEFAULT 'active',      -- active | suspended | revoked
  created_at      INTEGER NOT NULL,
  last_used_at    INTEGER
);

CREATE INDEX IF NOT EXISTS idx_vkeys_user ON virtual_keys(user_id);
