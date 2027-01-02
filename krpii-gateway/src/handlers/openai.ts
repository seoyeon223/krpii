/**
 * OpenAI 호환 핸들러 — POST /v1/chat/completions
 *
 * 가상키의 upstream이 gemini면 같은 흐름으로 Google의 OpenAI 호환 API에 보낸다.
 * (https://ai.google.dev/gemini-api/docs/openai)
 *
 * 흐름:
 *   1) 요청 본문 파싱 (messages 배열)
 *   2) 본문 전체에서 PII 탐지 → 마스킹 (lib/body.ts, 요청 전체가 MaskingSession 하나를 공유)
 *      balanced 모드에서 NER을 쓸 수 없으면 503 (lib/guards.ts)
 *   3) block_on_pii=true 면 차단
 *   4) 예산이 있는 키는 최대 비용을 예약 (한도 초과 429), 마스킹된 본문으로 업스트림 호출
 *   4) 응답:
 *      - 비스트리밍: JSON 받아서 unmask → 클라에 반환
 *      - 스트리밍: PII 있으면 비스트리밍으로 강등 (안전 우선) 또는 토큰 그대로 패스
 *   5) 감사 로그 기록
 */

import { Hono } from 'hono';
import type { Env, RequestContext, Upstream } from '../types';
import { unmaskResponseBody } from '../lib/body';
import { maskOrReject, modelOrReject, reserveOrReject } from '../lib/guards';
import { MaskingSession } from '../lib/masking';
import { logAuditEvent } from '../lib/audit';
import { authMiddleware } from '../middleware/auth';
import { observeSseUsage, openaiTokensOut, waitUntil } from '../lib/sse';

/** OpenAI 형식을 받는 업스트림의 기본 주소. 뒤에 /chat/completions, /models가 붙는다 */
const OPENAI_COMPATIBLE: Partial<Record<Upstream, string>> = {
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
};
const WRONG_KEY = { error: { message: 'This API key is not for OpenAI or Gemini', type: 'invalid_request_error' } };

export const openaiRouter = new Hono<{
  Bindings: Env;
  Variables: { ctx: RequestContext; realKey: string };
}>();

openaiRouter.use('*', authMiddleware);

/**
 * /v1/chat/completions 프록시
 */
openaiRouter.post('/chat/completions', async (c) => {
  const ctx = c.get('ctx');
  const realKey = c.get('realKey');

  const upstream = ctx.virtual_key.upstream;
  const baseUrl = OPENAI_COMPATIBLE[upstream];
  if (!baseUrl) return c.json(WRONG_KEY, 400);

  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json(
      { error: { message: 'Invalid JSON', type: 'invalid_request_error' } },
      400,
    );
  }

  const isStream = body.stream === true;
  const model = await modelOrReject(c, ctx, body, upstream);
  if (model instanceof Response) return model;

  // ─── 1) 요청 PII 마스킹 ───
  // 본문 전체(메시지 텍스트, role:tool 결과, 이전 턴 tool_calls 인자, 그 밖의 필드)를 검사한다.
  // 모든 텍스트가 세션 하나를 공유 → 요청 안에서 토큰이 겹치지 않음. 매핑은 메모리에만 존재.
  const session = new MaskingSession();
  const masked = await maskOrReject(c, ctx, body, session, model, upstream);
  if (masked instanceof Response) return masked;
  const { matches: allMatches, unscanned } = masked;
  const scanHeaders: Record<string, string> = unscanned.length
    ? { 'X-KrPII-Unscanned': unscanned.join(',') }
    : {};

  if (allMatches.length > 0 && ctx.virtual_key.block_on_pii) {
    await logAuditEvent(c.env, ctx, {
      upstream,
      model,
      matches: allMatches,
      status: 403,
      blocked_reason: 'pii_detected_and_block_enabled',
    });
    return c.json(
      {
        error: {
          message: 'Request blocked: PII detected',
          type: 'krpii_blocked',
          pii_types: [...new Set(allMatches.map((m) => m.entity_type))],
        },
      },
      403,
    );
  }

  // ─── 2) PII가 있고 스트리밍이면 비스트리밍으로 강등 ───
  // (스트리밍 중 토큰 경계에서 ${RRN_001} 같은 토큰이 잘리면 unmask 실패 위험)
  const hadPii = allMatches.length > 0;
  const downgradeStream = hadPii && isStream;
  if (downgradeStream) {
    body.stream = false;
  } else if (isStream && ctx.virtual_key.daily_budget_microcents != null) {
    // 예산이 있는 키는 스트림 마지막에 usage 청크를 받아야 비용을 셀 수 있다.
    // (OpenAI 표준 옵션. 클라이언트는 choices가 빈 청크 하나를 더 받는다)
    body.stream_options = { ...(body.stream_options ?? {}), include_usage: true };
  }

  // ─── 3) 예산 예약 → 업스트림 호출 ───
  const overBudget = await reserveOrReject(c, ctx, body, model, upstream);
  if (overBudget) return overBudget;
  const upstreamRes = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${realKey}`,
      // OpenAI organization/project 헤더 패스스루 (다른 제공자에게는 보내지 않는다)
      ...(upstream === 'openai' && c.req.header('openai-organization')
        ? { 'OpenAI-Organization': c.req.header('openai-organization')! }
        : {}),
      ...(upstream === 'openai' && c.req.header('openai-project')
        ? { 'OpenAI-Project': c.req.header('openai-project')! }
        : {}),
    },
    body: JSON.stringify(body),
  });

  // 에러 응답은 그대로 패스 + 감사 로그
  if (!upstreamRes.ok) {
    const errBody = await upstreamRes.text();
    await logAuditEvent(c.env, ctx, {
      upstream,
      model,
      matches: allMatches,
      status: upstreamRes.status,
    });
    return new Response(errBody, {
      status: upstreamRes.status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // ─── 4-a) 비스트리밍 응답 ───
  if (!isStream || downgradeStream) {
    let json: any = await upstreamRes.json();
    // 응답 전체(텍스트, tool_calls 인자)에서 이 요청의 세션이 발급한 토큰만 복원된다
    if (hadPii) json = unmaskResponseBody(json, session);

    // 다운그레이드한 경우 클라이언트가 stream을 기대하므로 SSE로 단일 이벤트 전송
    if (downgradeStream) {
      const sse = formatOpenAiSse(json);
      await logAuditEvent(c.env, ctx, {
        upstream,
        model,
        matches: allMatches,
        tokens_in: json.usage?.prompt_tokens,
        tokens_out: openaiTokensOut(upstream, json.usage),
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
      upstream,
      model,
      matches: allMatches,
      tokens_in: json.usage?.prompt_tokens,
      tokens_out: openaiTokensOut(upstream, json.usage),
      status: 200,
    });
    return c.json(json, 200, scanHeaders);
  }

  // ─── 4-b) 스트리밍 응답 (PII 없는 경우만 도달) ───
  // 바이트는 그대로 패스스루하고 usage만 읽어 감사 로그·예산에 반영
  const [stream, accounted] = observeSseUsage(upstreamRes.body!, upstream, (usage) =>
    logAuditEvent(c.env, ctx, { upstream, model, matches: allMatches, ...usage, status: 200 }),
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

/** OpenAI 응답 JSON을 단일 SSE 청크로 포맷 (스트림 다운그레이드용) */
function formatOpenAiSse(json: any): string {
  // 스트리밍 응답 형식: data: <chunk>\n\n... data: [DONE]\n\n
  // 비스트리밍 결과를 한 번에 보내려면 message.content를 delta로 변환
  if (!Array.isArray(json.choices)) {
    return `data: ${JSON.stringify(json)}\n\ndata: [DONE]\n\n`;
  }
  const chunk = {
    id: json.id,
    object: 'chat.completion.chunk',
    created: json.created,
    model: json.model,
    choices: json.choices.map((c: any) => ({
      index: c.index,
      delta: {
        role: 'assistant',
        content: c.message?.content ?? '',
        // 도구 호출도 스트림 형식(index 포함)으로 넘긴다. 빠뜨리면 강등된 응답에서 도구 호출이 사라진다.
        ...(Array.isArray(c.message?.tool_calls)
          ? { tool_calls: c.message.tool_calls.map((tc: any, i: number) => ({ index: i, ...tc })) }
          : {}),
      },
      finish_reason: c.finish_reason,
    })),
  };
  return `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
}

/**
 * /v1/models — OpenAI 호환 (단순 패스스루)
 */
openaiRouter.get('/models', async (c) => {
  const realKey = c.get('realKey');
  // 다른 제공자의 실제 키를 엉뚱한 곳에 보내지 않도록 가상키의 upstream으로 주소를 고른다
  const baseUrl = OPENAI_COMPATIBLE[c.get('ctx').virtual_key.upstream];
  if (!baseUrl) return c.json(WRONG_KEY, 400);
  const res = await fetch(`${baseUrl}/models`, {
    headers: { Authorization: `Bearer ${realKey}` },
  });
  return new Response(res.body, {
    status: res.status,
    headers: { 'Content-Type': 'application/json' },
  });
});
