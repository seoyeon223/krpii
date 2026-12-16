/**
 * KrPII Gateway 전역 타입 정의.
 */

export interface Env {
  // KV — 가상키 메타데이터 + 봉투 암호화된 실제 LLM 키.
  // PII 토큰 매핑은 저장하지 않는다 (요청 메모리에만 존재, lib/masking.ts 참고)
  KEYS_KV: KVNamespace;
  // D1
  AUDIT_DB: D1Database;
  // Rate limit — 가상키 단위
  RATE_LIMITER: RateLimit;
  // Rate limit — 공개 데모(/demo/detect), 클라이언트 IP 단위
  DEMO_RATE_LIMITER: RateLimit;
  // vars
  KRPII_VERSION: string;
  NER_SERVICE_URL?: string;
  /** 일일 예산용 모델 가격표 (JSON, lib/budget.ts 참고). 없으면 비싼 기본 단가 */
  KRPII_PRICING?: string;
  // secrets
  KRPII_MASTER_KEY: string;
  NER_API_KEY: string;
}

export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** Stage 1/2/3 통합 PII 매치 */
export interface PiiMatch {
  entity_type: string;
  start: number;
  end: number;
  matched_text: string;
  confidence: number;
  /** 체크섬이 있는 타입(RRN/ARN/BRN/카드 등)만 값이 있음 */
  checksum_valid?: boolean;
  /** propagated: 탐지된 값과 같은 문자열이 다른 곳에 나와서 함께 가린 위치 */
  source: 'regex' | 'ner' | 'propagated';
}

/** 마스킹 결과 */
export interface MaskResult {
  text: string;
  mapping: Record<string, string>;
  matches: PiiMatch[];
}

/** 가상키 정보 (KV에서 조회) */
export interface VirtualKey {
  id: string;
  user_id: string;
  upstream: 'openai' | 'anthropic';
  encrypted_real_key: string;   // 봉투 암호화된 진짜 키
  detection_mode: 'fast' | 'balanced' | 'thorough';
  block_on_pii: boolean;
  /** 하루(KST) 사용 한도. 1 microcent = 1/1,000,000 cent. null = 무제한 (lib/budget.ts) */
  daily_budget_microcents: number | null;
  status: 'active' | 'suspended' | 'revoked';
}

/** 감사 이벤트 — PII 원본 절대 X */
export interface AuditEvent {
  id: string;
  user_id: string;
  virtual_key_id: string;
  request_id: string;
  ts: number;
  upstream: 'openai' | 'anthropic';
  model: string | null;
  pii_summary: PiiSummaryEntry[];
  tokens_in: number | null;
  tokens_out: number | null;
  cost_microcents: number | null;
  status: number;
  blocked_reason: string | null;
  latency_ms: number;
  region: string;
}

export interface PiiSummaryEntry {
  type: string;
  count: number;
  confidence_avg: number;
}

/** Hono 컨텍스트에 실어나르는 요청별 상태 */
export interface RequestContext {
  /** 게이트웨이가 생성한 요청 ID. 클라이언트 헤더 값은 쓰지 않는다. */
  request_id: string;
  virtual_key: VirtualKey;
  start_ms: number;
  /** 요청을 처리한 Cloudflare 데이터센터 (request.cf.colo, 예: ICN) */
  colo: string;
}
