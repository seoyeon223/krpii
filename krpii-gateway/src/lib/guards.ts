/**
 * 업스트림을 부르기 전에 요청을 막는 검사 다섯 가지 (OpenAI·Gemini·Anthropic 핸들러 공통).
 *
 *   modelOrReject   : model 값 확인. 모델 이름 형식이 아니거나 PII가 있으면 400
 *   headersOrReject : 업스트림에 넘길 헤더 확인. 형식이 다르거나 PII가 있으면 400
 *   maskOrReject    : 본문 마스킹. balanced 모드에서 NER을 쓸 수 없으면 503 (fail-closed),
 *                     내장 모델이 한 요청에서 검사할 수 있는 길이를 넘으면 413
 *   blockOrPass     : 팀 정책(또는 block_on_pii)이 막는 유형이 있으면 403
 *   reserveOrReject : 일일 예산 예약. 한도를 넘으면 429, 예산 카운터에 닿지 못하면 503 (fail-closed)
 */

import type { Context } from 'hono';
import type { Env, PiiMatch, RequestContext, Upstream } from '../types';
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
import { blockedTypes } from './policy';
import { detectStage1 } from './stage1';

type Ctx = Context<{ Bindings: Env; Variables: { ctx: RequestContext; realKey: string } }>;

function errorResponse(c: Ctx, status: 400 | 413 | 429 | 503, type: string, message: string): Response {
  return c.json({ error: { type, message } }, status);
}

/** 모델 이름에 쓰이는 글자만. 한글·공백이 없으므로 사람 이름이나 문장은 여기서 걸린다 */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
/** 모델 이름 끝의 출시일 (o1-2024-12-17, claude-...-20241022) */
const RELEASE_DATE = /-20\d\d-?(0[1-9]|1[0-2])-?(0[1-9]|[12]\d|3[01])$/;

/**
 * 면허·여권·계좌·보험증번호는 "여권번호" 같은 앞말이 있어야 탐지되는데 model에는 앞말이 없다.
 * 그래서 출시일을 뺀 나머지가 거의 숫자면(글자 3개 미만, 숫자 6개 이상) 모델 이름으로 보지 않는다.
 */
export function looksLikeModelName(model: string): boolean {
  if (!MODEL_NAME.test(model)) return false;
  const name = model.replace(RELEASE_DATE, '');
  const letters = name.replace(/[^A-Za-z]/g, '').length;
  const digits = name.replace(/\D/g, '').length;
  return letters >= 3 || (letters > 0 && digits < 6);
}

/**
 * model은 본문 마스킹에서 제외되고(바꾸면 호출이 실패한다) 감사 로그에 그대로 남는다.
 * 그래서 가리는 대신 거부한다. 거부한 값은 응답에도 감사 로그에도 넣지 않는다.
 * model이 없으면 null (업스트림이 판단한다).
 */
export async function modelOrReject(
  c: Ctx,
  ctx: RequestContext,
  body: unknown,
  upstream: Upstream,
): Promise<string | null | Response> {
  const model = (body as { model?: unknown } | null)?.model;
  if (model === undefined || model === null) return null;
  const matches = typeof model === 'string' || typeof model === 'number' ? detectStage1(String(model)) : [];
  if (typeof model === 'string' && looksLikeModelName(model) && matches.length === 0) return model;
  await logAuditEvent(c.env, ctx, { upstream, model: null, matches, status: 400, blocked_reason: 'invalid_model' });
  return errorResponse(
    c,
    400,
    'invalid_model',
    'Request blocked: "model" is not a valid model name or contains personal information, so it was not sent.',
  );
}

const API_VERSION = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 클라이언트가 보낸 헤더 중 업스트림에 넘길 것만 골라 돌려준다. 본문 검사를 거치지 않으므로 여기서 확인한다.
 * 쉼표로 나눈 값이 저마다 모델 이름과 같은 모양이고 PII가 없어야 한다 (베타 기능 이름, org-..., proj_...).
 */
export async function headersOrReject(
  c: Ctx,
  ctx: RequestContext,
  model: string | null,
  upstream: Upstream,
  names: string[],
): Promise<Record<string, string> | Response> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = c.req.header(name);
    if (!value) continue;
    const matches = detectStage1(value);
    const wellFormed = name === 'anthropic-version' ? API_VERSION.test(value) : value.split(',').every((v) => looksLikeModelName(v.trim()));
    if (wellFormed && matches.length === 0) {
      out[name] = value;
      continue;
    }
    await logAuditEvent(c.env, ctx, { upstream, model, matches, status: 400, blocked_reason: 'invalid_header' });
    return errorResponse(c, 400, 'invalid_header', `Request blocked: the "${name}" header is malformed or contains personal information, so it was not sent.`);
  }
  return out;
}

/** 정책이 막는 유형이 있으면 403. 업스트림에는 아무것도 보내지 않는다 */
export async function blockOrPass(
  c: Ctx,
  ctx: RequestContext,
  model: string | null,
  matches: PiiMatch[],
  upstream: Upstream,
): Promise<Response | null> {
  const blocked = blockedTypes(ctx.virtual_key, matches);
  if (!blocked) {
    ctx.checked = { model, matches };
    return null;
  }
  await logAuditEvent(c.env, ctx, { upstream, model, matches, status: 403, blocked_reason: blocked.reason });
  return c.json(
    { error: { type: 'krpii_blocked', message: 'Request blocked: PII detected', pii_types: blocked.types } },
    403,
  );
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
      policy: ctx.virtual_key.policy,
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
