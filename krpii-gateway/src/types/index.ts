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
  // Durable Object — 가상키별 일일 예산 카운터 (lib/budget-counter.ts).
  // 예산이 있는 키는 이 바인딩이 없으면 요청을 거부한다 (fail-closed)
  BUDGET?: DurableObjectNamespace;
  // vars
  KRPII_VERSION: string;
  NER_SERVICE_URL?: string;
  /** 내장 이름·주소 모델이 요청 하나에서 검사할 최대 글자 수 (기본 30000, lib/ner-local.ts) */
  KRPII_NER_MAX_CHARS?: string;
  /** 'off'면 내장 모델 결과를 재사용하지 않고 매 요청 전부 다시 검사한다 (lib/ner-cache.ts) */
  KRPII_NER_CACHE?: string;
  /** 일일 예산용 모델 가격표 (JSON, lib/budget.ts 참고). 없으면 비싼 기본 단가 */
  KRPII_PRICING?: string;
  /** 요청에 최대 출력 토큰이 없을 때 예산 예약에 쓰는 값 (기본 4096) */
  KRPII_DEFAULT_MAX_OUTPUT_TOKENS?: string;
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

/** 업스트림 제공자. gemini는 Google의 OpenAI 호환 API를 쓰므로 클라이언트는 OpenAI 형식으로 호출한다 */
export type Upstream = 'openai' | 'anthropic' | 'gemini';

/** 가상키 정보 (KV에서 조회) */
export interface VirtualKey {
  /** 비밀이 아닌 식별자 (vk_...). 감사 로그에 남으므로 원본 가상키(kp_...)를 넣지 않는다 */
  id: string;
  user_id: string;
  upstream: Upstream;
  encrypted_real_key: string;   // 봉투 암호화된 진짜 키
  detection_mode: 'fast' | 'balanced' | 'thorough';
  block_on_pii: boolean;
  /**
   * balanced 모드에서 NER 서버가 실패했을 때 Stage 1 결과만으로 진행할지.
   * 기본(false/없음)은 요청을 503으로 거부한다 (fail-closed). 이름·주소가 가려지지 않은 채
   * 나가는 것보다 요청 실패가 낫다는 판단. 가용성이 더 중요할 때만 true로 둔다.
   */
  ner_fail_open?: boolean;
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
  upstream: Upstream;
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
  /** 업스트림 호출 전에 잡은 예산 예약. 감사 로그를 남길 때 실제 비용으로 정산한다 (lib/budget.ts) */
  budget_reservation?: { vkeyId: string; day: string; amount: number };
}
