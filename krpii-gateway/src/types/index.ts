/**
 * KrPII Gateway 전역 타입 정의.
 */

import type { BudgetOp } from '../lib/budget-counter';

/** 문자열 설정. Cloudflare는 wrangler.toml [vars]와 시크릿, Node는 환경 변수와 시크릿 파일에서 온다 */
export interface Config {
  KRPII_VERSION: string;
  NER_SERVICE_URL?: string;
  NER_API_KEY?: string;
  /** 내장 이름·주소 모델이 요청 하나에서 검사할 최대 글자 수 (기본 30000, lib/ner-local.ts) */
  KRPII_NER_MAX_CHARS?: string;
  /** 'off'면 내장 모델 결과를 재사용하지 않고 매 요청 전부 다시 검사한다 (lib/ner-cache.ts) */
  KRPII_NER_CACHE?: string;
  /** 일일 예산용 모델 가격표 (JSON, lib/budget.ts 참고). 없으면 비싼 기본 단가 */
  KRPII_PRICING?: string;
  /** 요청에 최대 출력 토큰이 없을 때 예산 예약에 쓰는 값 (기본 4096) */
  KRPII_DEFAULT_MAX_OUTPUT_TOKENS?: string;
}

/** 저장소를 믿을 수 없을 때 (관리자 서비스와 오래 끊김). 요청을 503으로 막는다 */
export class KeyStoreUnavailableError extends Error {
  constructor() {
    super('virtual keys and policies are unavailable or too old');
    this.name = 'KeyStoreUnavailableError';
  }
}

export type PolicyAction = 'allow' | 'mask' | 'block';
/** 개인정보 유형 → 동작. 없는 유형은 마스킹 (lib/policy.ts) */
export type Policy = Record<string, PolicyAction>;

/** 가상키 조회. name은 원본 키가 아니라 해시다 (lib/vkey.ts) */
export interface KeyStore {
  find(name: string): Promise<VirtualKey | null>;
}

/** 이 가상키로 부를 실제 LLM 키. 없으면 예외 */
export interface UpstreamKeys {
  get(vk: VirtualKey): Promise<string>;
}

export interface AuditSink {
  write(event: AuditEvent): Promise<void>;
}

/** 가상키별 예산 카운터. 같은 키의 작업은 하나씩 순서대로 처리해야 한다 (lib/budget-counter.ts) */
export interface BudgetStore {
  apply(vkeyId: string, op: BudgetOp): Promise<unknown>;
}

export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/**
 * 앱이 쓰는 실행 환경. 저장소는 인터페이스로만 접근한다.
 * 구현: platform/cloudflare.ts (Workers), platform/node.ts (설치형)
 * PII 토큰 매핑은 어디에도 저장하지 않으므로 여기 없다 (요청 메모리에만 존재, lib/masking.ts)
 */
export interface Env extends Config {
  keys: KeyStore;
  upstreamKeys: UpstreamKeys;
  audit: AuditSink;
  rateLimiter: RateLimiter;
  /** 공개 데모용, 클라이언트 IP 단위. 없으면 /demo 경로를 404로 닫는다 */
  demoRateLimiter?: RateLimiter;
  /** 없으면 예산이 있는 키의 요청을 거부한다 (fail-closed) */
  budget?: BudgetStore;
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
  /** 봉투 암호화된 진짜 키. 설치형은 시크릿 파일을 쓰므로 없다 */
  encrypted_real_key?: string;
  detection_mode: 'fast' | 'balanced' | 'thorough';
  /** policy가 없을 때만 쓴다 */
  block_on_pii: boolean;
  /** 팀 정책 (설치형) */
  policy?: Policy;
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
  /** 검사를 통과해 업스트림으로 갔을 수 있는 요청. 그 뒤 예외가 나도 기록을 남기는 데 쓴다 (app.ts onError) */
  checked?: { model: string | null; matches: PiiMatch[] };
  audited?: boolean;
}
