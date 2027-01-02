/**
 * Anthropic 호환 핸들러 — POST /v1/messages
 *
 * OpenAI와 거의 동일한 패턴이지만:
 *   - 인증은 x-api-key 헤더
 *   - 요청 본문 구조: messages[].content (string 또는 content blocks)
 *   - 스트리밍 이벤트 형식 다름 (event: + data:)
 *   - anthropic-version 헤더 필수
 */

import { Hono } from 'hono';
import type { Env, PiiMatch, RequestContext, Upstream } from '../types';
import { unmaskResponseBody } from '../lib/body';
import { maskOrReject, modelOrReject, reserveOrReject } from '../lib/guards';
import { MaskingSession } from '../lib/masking';
import { logAuditEvent } from '../lib/audit';
import { authMiddleware } from '../middleware/auth';
import { anthropicTokensIn, formatAnthropicSse, observeSseUsage, waitUntil } from '../lib/sse';

const ANTHROPIC_UPSTREAM = 'https://api.anthropic.com';

export const anthropicRouter = new Hono<{
  Bindings: Env;
  Variables: { ctx: RequestContext; realKey: string };
}>();

anthropicRouter.use('*', authMiddleware);

anthropicRouter.post('/messages', async (c) => {
  const ctx = c.get('ctx');
  const realKey = c.get('realKey');

  if (ctx.virtual_key.upstream !== 'anthropic') {
    return c.json(
      { error: { type: 'invalid_request_error', message: 'This API key is not for Anthropic' } },
      400,
    );
  }

  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json(
      { error: { type: 'invalid_request_error', message: 'Invalid JSON' } },
      400,
    );
  }

  const isStream = body.stream === true;
  const model = await modelOrReject(c, ctx, body, 'anthropic');
  if (model instanceof Response) return model;

  // ─── 1) 요청 PII 마스킹 ───
  // 본문 전체(system, 텍스트, tool_result, 이전 턴 tool_use.input, document, 그 밖의 필드)를 검사한다.
  // 모든 텍스트가 세션 하나를 공유. 매핑은 메모리에만 존재.
  // balanced 모드에서 NER을 쓸 수 없으면 503 (lib/guards.ts)
  const session = new MaskingSession();
  const masked = await maskOrReject(c, ctx, body, session, model, 'anthropic');
  if (masked instanceof Response) return masked;
  const { matches: allMatches, unscanned } = masked;
  const scanHeaders: Record<string, string> = unscanned.length
    ? { 'X-KrPII-Unscanned': unscanned.join(',') }
    : {};
  if (allMatches.length > 0) {
    const blocked = await maybeBlock(c, ctx, model, allMatches, 'anthropic');
    if (blocked) return blocked;
  }

  // ─── 2) PII 있고 스트림이면 다운그레이드 ───
  const hadPii = allMatches.length > 0;
  const downgradeStream = hadPii && isStream;
  if (downgradeStream) body.stream = false;

  // ─── 3) 예산 예약 → Anthropic 호출 ───
  const overBudget = await reserveOrReject(c, ctx, body, model, 'anthropic');
  if (overBudget) return overBudget;
  const upstreamRes = await fetch(`${ANTHROPIC_UPSTREAM}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': realKey,
      'anthropic-version': c.req.header('anthropic-version') ?? '2023-06-01',
      ...(c.req.header('anthropic-beta')
        ? { 'anthropic-beta': c.req.header('anthropic-beta')! }
        : {}),
    },
    body: JSON.stringify(body),
  });

  if (!upstreamRes.ok) {
    const errBody = await upstreamRes.text();
    await logAuditEvent(c.env, ctx, {
      upstream: 'anthropic',
      model,
      matches: allMatches,
      status: upstreamRes.status,
    });
    return new Response(errBody, {
      status: upstreamRes.status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (!isStream || downgradeStream) {
    let json: any = await upstreamRes.json();
    // 응답 전체(텍스트, tool_use.input)에서 이 요청의 세션이 발급한 토큰만 복원된다
    if (hadPii) json = unmaskResponseBody(json, session);

    if (downgradeStream) {
      const sse = formatAnthropicSse(json);
      await logAuditEvent(c.env, ctx, {
        upstream: 'anthropic',
        model,
        matches: allMatches,
        tokens_in: anthropicTokensIn(json.usage),
        tokens_out: json.usage?.output_tokens,
        status: 200,
      });
      return new Response(sse, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-KrPII-Downgraded': 'pii-detected',
          ...scanHeaders,
        },
      });
    }

    await logAuditEvent(c.env, ctx, {
      upstream: 'anthropic',
      model,
      matches: allMatches,
      tokens_in: anthropicTokensIn(json.usage),
      tokens_out: json.usage?.output_tokens,
      status: 200,
    });
    return c.json(json, 200, scanHeaders);
  }

  // 스트리밍 패스스루 (PII 없는 경우). 바이트는 그대로 넘기고 usage만 읽어 감사 로그·예산에 반영
  const [stream, accounted] = observeSseUsage(upstreamRes.body!, 'anthropic', (usage) =>
    logAuditEvent(c.env, ctx, { upstream: 'anthropic', model, matches: allMatches, ...usage, status: 200 }),
  );
  waitUntil(c, accounted);
  return new Response(stream, {
    status: upstreamRes.status,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      ...scanHeaders,
    },
  });
});

async function maybeBlock(
  c: any,
  ctx: RequestContext,
  model: string | null,
  matches: PiiMatch[],
  upstream: Upstream,
): Promise<Response | null> {
  if (!ctx.virtual_key.block_on_pii) return null;
  await logAuditEvent(c.env, ctx, {
    upstream,
    model,
    matches,
    status: 403,
    blocked_reason: 'pii_detected_and_block_enabled',
  });
  return c.json(
    {
      error: {
        type: 'krpii_blocked',
        message: 'Request blocked: PII detected',
        pii_types: [...new Set(matches.map((m) => m.entity_type))],
      },
    },
    403,
  );
}
