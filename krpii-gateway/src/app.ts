/**
 * KrPII Gateway — Hono 앱 (라우팅).
 *
 * WASM 초기화는 Worker 진입점(src/index.ts)에서 한다. 테스트는 이 파일을 직접 import.
 *
 * 라우팅:
 *   GET  /health                    헬스 체크
 *   GET  /v1/version                버전 정보
 *
 *   GET  /demo                      데모 안내
 *   POST /demo/detect               PII 탐지·마스킹 데모 (LLM 호출 X, 인증 단순)
 *
 *   POST /v1/chat/completions       OpenAI 호환 (가상키 인증. gemini 키도 이 경로)
 *   GET  /v1/models                 OpenAI 호환
 *   POST /v1/messages               Anthropic 호환
 */

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import type { Env, RequestContext } from './types';
import { logAuditEvent } from './lib/audit';
import { openaiRouter } from './handlers/openai';
import { anthropicRouter } from './handlers/anthropic';
import { echoRouter } from './handlers/echo';

const app = new Hono<{ Bindings: Env; Variables: { ctx?: RequestContext } }>();

// 아는 경로만 로그에 남긴다. 쿼리 문자열과 모르는 경로에는 개인정보가 들어올 수 있다
const LOGGED_PATHS = new Set(['/health', '/v1/version', '/demo', '/demo/detect', '/v1/chat/completions', '/v1/models', '/v1/messages']);
app.use('*', logger((line) => console.log(line.replace(/ (\/[^\s?]*)\S*/, (_, path) => (LOGGED_PATHS.has(path) ? ` ${path}` : ' (other)')))));
app.use(
  '*',
  cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: [
      'Content-Type',
      'Authorization',
      'x-api-key',
      'x-demo-key',
      'anthropic-version',
      'anthropic-beta',
      'OpenAI-Organization',
      'OpenAI-Project',
    ],
  }),
);

// 헬스 체크 — 무인증
app.get('/health', (c) => c.json({ ok: true, service: 'krpii-gateway' }));
app.get('/v1/version', (c) => c.json({ version: c.env.KRPII_VERSION }));

// Echo 데모 — /v1 밖으로 분리해서 auth 미들웨어 회피
// 자체 인증 (X-Demo-Key) 사용
app.route('/demo', echoRouter);

// OpenAI 호환 경로: /v1/chat/completions, /v1/models
app.route('/v1', openaiRouter);

// Anthropic 호환 경로: /v1/messages
app.route('/v1', anthropicRouter);

// 알 수 없는 경로는 404
app.notFound((c) =>
  c.json(
    {
      error: {
        type: 'not_found',
        message: 'Route not found',
      },
    },
    404,
  ),
);

// 전역 에러 핸들러
app.onError(async (err, c) => {
  // 메시지는 남기지 않는다. JSON 파싱 오류에는 본문 일부가 들어 있다
  const at = (err.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 8);
  console.error(['Unhandled error: ' + err.name, ...at].join('\n'));
  // 업스트림에 보냈을 수 있는 요청은 실패해도 기록한다. 비용을 모르므로 예산 예약은 그대로 둔다
  const ctx = c.get('ctx');
  if (ctx?.checked && !ctx.audited) {
    ctx.budget_reservation = undefined;
    try {
      await logAuditEvent(c.env, ctx, { upstream: ctx.virtual_key.upstream, ...ctx.checked, status: 500 });
    } catch (e) {
      console.error('audit write failed:', (e as Error).name);
    }
  }
  return c.json(
    {
      error: {
        type: 'server_error',
        message: 'Internal server error',
      },
    },
    500,
  );
});

export default app;