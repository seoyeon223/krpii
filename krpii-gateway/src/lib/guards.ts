/**
 * 업스트림을 부르기 전에 요청을 막는 검사 두 가지 (OpenAI·Anthropic 핸들러 공통).
 *
 *   maskOrReject    : 본문 마스킹. balanced 모드에서 NER을 쓸 수 없으면 503 (fail-closed),
 *                     내장 모델이 한 요청에서 검사할 수 있는 길이를 넘으면 413
 *   reserveOrReject : 일일 예산 예약. 한도를 넘으면 429, 예산 카운터에 닿지 못하면 503 (fail-closed)
 */

import type { Context } from 'hono';
import type { Env, RequestContext } from '../types';
import { logAuditEvent } from './audit';
import { maskRequestBody, type MaskBodyResult } from './body';
import {
  BudgetUnavailableError,
  capOutputTokens,
  estimateMaxCostMicrocents,
  hasBudget,
  reserveBudget,
} from './budget';
import { NerUnavailableError } from './detection';
import type { MaskingSession } from './masking';
import { NerInputTooLongError } from './ner-local';

type Upstream = 'openai' | 'anthropic';
type Ctx = Context<{ Bindings: Env; Variables: { ctx: RequestContext; realKey: string } }>;

function errorResponse(c: Ctx, status: 413 | 429 | 503, type: string, message: string): Response {
  return c.json({ error: { type, message } }, status);
}

export async function maskOrReject(
  c: Ctx,
  ctx: RequestContext,
  body: unknown,
  session: MaskingSession,
  model: string | null,
  upstream: Upstream,
): Promise<MaskBodyResult | Response> {
  try {
    return await maskRequestBody(body, session, ctx.virtual_key.detection_mode, c.env, {
      nerFailOpen: ctx.virtual_key.ner_fail_open === true,
      cacheScope: ctx.virtual_key.id,
    });
  } catch (err) {
    if (!(err instanceof NerUnavailableError)) throw err;
    console.error(String(err));
    if (err.cause instanceof NerInputTooLongError) {
      await logAuditEvent(c.env, ctx, { upstream, model, matches: [], status: 413, blocked_reason: 'ner_input_too_long' });
      return errorResponse(
        c,
        413,
        'ner_input_too_long',
        `Request blocked: ${err.cause.length} characters exceed the ${err.cause.max} that name/address detection can check in one request, so it was not sent. Shorten the conversation.`,
      );
    }
    await logAuditEvent(c.env, ctx, { upstream, model, matches: [], status: 503, blocked_reason: 'ner_unavailable' });
    return errorResponse(
      c,
      503,
      'ner_unavailable',
      'Request blocked: name/address detection (NER) is unavailable, so the request was not sent. Retry later.',
    );
  }
}

/** 예산이 있는 키면 이 요청의 최대 비용을 예약한다. body는 업스트림에 보낼 최종 본문 (값이 추가될 수 있다) */
export async function reserveOrReject(
  c: Ctx,
  ctx: RequestContext,
  body: Record<string, unknown>,
  model: string | null,
  upstream: Upstream,
): Promise<Response | null> {
  const vk = ctx.virtual_key;
  if (!hasBudget(vk)) return null;

  const maxOutput = capOutputTokens(upstream, body, c.env);
  const amount = estimateMaxCostMicrocents(model, body, maxOutput, c.env);
  let reservation;
  try {
    reservation = await reserveBudget(c.env, vk, amount);
  } catch (err) {
    if (!(err instanceof BudgetUnavailableError)) throw err;
    console.error(String(err));
    await logAuditEvent(c.env, ctx, { upstream, model, matches: [], status: 503, blocked_reason: 'budget_unavailable' });
    return errorResponse(c, 503, 'budget_unavailable', 'Budget counter is unavailable; request was not sent.');
  }
  if (!reservation) {
    await logAuditEvent(c.env, ctx, { upstream, model, matches: [], status: 429, blocked_reason: 'budget_exceeded' });
    return errorResponse(c, 429, 'budget_exceeded', 'Daily budget exceeded for this key');
  }
  ctx.budget_reservation = reservation;
  return null;
}
