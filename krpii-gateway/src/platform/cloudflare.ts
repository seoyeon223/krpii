/**
 * Cloudflare 구현: KV(가상키), D1(감사 로그), Durable Object(예산), Rate limit 바인딩.
 * Workers 전용 API는 이 파일과 진입점(src/index*.ts), Durable Object 클래스(lib/budget-counter.ts)에만 둔다.
 */

import type { AuditEvent, BudgetStore, Config, Env, RateLimiter, VirtualKey } from '../types';
import { decryptEnvelope } from '../lib/crypto';

/** wrangler.toml의 바인딩·변수와 시크릿 */
export interface CloudflareBindings extends Config {
  /** 가상키 메타데이터 + 봉투 암호화된 실제 LLM 키 */
  KEYS_KV: KVNamespace;
  AUDIT_DB: D1Database;
  /** 가상키 단위 */
  RATE_LIMITER: RateLimiter;
  /** 공개 데모(/demo/detect), 클라이언트 IP 단위 */
  DEMO_RATE_LIMITER: RateLimiter;
  /** 가상키별 일일 예산 카운터. 없으면 예산이 있는 키를 거부한다 (fail-closed) */
  BUDGET?: DurableObjectNamespace;
  KRPII_MASTER_KEY: string;
}

export function cloudflareEnv(b: CloudflareBindings): Env {
  return {
    KRPII_VERSION: b.KRPII_VERSION,
    NER_SERVICE_URL: b.NER_SERVICE_URL,
    NER_API_KEY: b.NER_API_KEY,
    KRPII_NER_MAX_CHARS: b.KRPII_NER_MAX_CHARS,
    KRPII_NER_CACHE: b.KRPII_NER_CACHE,
    KRPII_PRICING: b.KRPII_PRICING,
    KRPII_DEFAULT_MAX_OUTPUT_TOKENS: b.KRPII_DEFAULT_MAX_OUTPUT_TOKENS,
    keys: { find: (name) => b.KEYS_KV.get<VirtualKey>(name, 'json') },
    upstreamKeys: {
      get: async (vk) => {
        if (!vk.encrypted_real_key) throw new Error('virtual key has no encrypted_real_key');
        return decryptEnvelope(vk.encrypted_real_key, b.KRPII_MASTER_KEY);
      },
    },
    audit: { write: (event) => writeD1(b.AUDIT_DB, event) },
    rateLimiter: { limit: (o) => b.RATE_LIMITER.limit(o) },
    demoRateLimiter: { limit: (o) => b.DEMO_RATE_LIMITER.limit(o) },
    budget: b.BUDGET && durableObjectBudget(b.BUDGET),
  };
}

function durableObjectBudget(ns: DurableObjectNamespace): BudgetStore {
  return {
    async apply(vkeyId, op) {
      const stub = ns.get(ns.idFromName(vkeyId));
      const res = await stub.fetch('https://budget/op', { method: 'POST', body: JSON.stringify(op) });
      if (!res.ok) throw new Error(`budget counter responded ${res.status}`);
      return res.json();
    },
  };
}

async function writeD1(db: D1Database, event: AuditEvent): Promise<void> {
  await db
    .prepare(
      `INSERT INTO audit_events
       (id, user_id, virtual_key_id, request_id, ts, upstream, model, pii_summary,
        tokens_in, tokens_out, cost_microcents, status, blocked_reason, latency_ms, region)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      event.id,
      event.user_id,
      event.virtual_key_id,
      event.request_id,
      event.ts,
      event.upstream,
      event.model,
      JSON.stringify(event.pii_summary),
      event.tokens_in,
      event.tokens_out,
      event.cost_microcents,
      event.status,
      event.blocked_reason,
      event.latency_ms,
      event.region,
    )
    .run();
}
