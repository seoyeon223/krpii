/**
 * 감사 로그 기록.
 * ⚠️ 절대 PII 원본 값을 D1에 저장하지 않는다.
 */

import type { AuditEvent, Env, PiiMatch, PiiSummaryEntry, RequestContext } from '../types';
import { estimateCostMicrocents, settleBudget } from './budget';

export function summarizePii(matches: PiiMatch[]): PiiSummaryEntry[] {
  const byType = new Map<string, { count: number; confSum: number }>();
  for (const m of matches) {
    const cur = byType.get(m.entity_type) ?? { count: 0, confSum: 0 };
    cur.count += 1;
    cur.confSum += m.confidence;
    byType.set(m.entity_type, cur);
  }
  return Array.from(byType.entries()).map(([type, v]) => ({
    type,
    count: v.count,
    confidence_avg: Math.round((v.confSum / v.count) * 1000) / 1000,
  }));
}

export async function logAuditEvent(
  env: Env,
  ctx: RequestContext,
  params: {
    upstream: 'openai' | 'anthropic';
    model: string | null;
    matches: PiiMatch[];
    tokens_in?: number;
    tokens_out?: number;
    status: number;
    blocked_reason?: string;
  },
): Promise<void> {
  // 응답 usage로 비용을 추정해 감사 로그에 남긴다
  const cost = estimateCostMicrocents(params.model, params.tokens_in, params.tokens_out, env);
  // 예산 예약이 있으면 정산한다 (한 요청에 한 번).
  //   업스트림 오류 응답 → 0, usage를 모름 → 예약액 전체 (적게 세는 쪽으로 틀리지 않게)
  const reservation = ctx.budget_reservation;
  if (reservation) {
    ctx.budget_reservation = undefined;
    const actual = params.status >= 400 ? 0 : (cost ?? reservation.amount);
    try {
      await settleBudget(env, reservation, actual);
    } catch (err) {
      // 정산에 실패하면 예약이 그날 끝까지 남는다 (한도가 일찍 닫히는 쪽)
      console.error('settleBudget failed', err);
    }
  }
  const event: AuditEvent = {
    id: crypto.randomUUID(),
    user_id: ctx.virtual_key.user_id,
    virtual_key_id: ctx.virtual_key.id,
    request_id: ctx.request_id,
    ts: Date.now(),
    upstream: params.upstream,
    model: params.model,
    pii_summary: summarizePii(params.matches),
    tokens_in: params.tokens_in ?? null,
    tokens_out: params.tokens_out ?? null,
    cost_microcents: cost, // 추정치 (lib/budget.ts)
    status: params.status,
    blocked_reason: params.blocked_reason ?? null,
    latency_ms: Date.now() - ctx.start_ms,
    // 하드코딩하지 않고 실제 처리한 데이터센터를 기록 (데이터 체류 검증용)
    region: ctx.colo,
  };

  await env.AUDIT_DB.prepare(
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
