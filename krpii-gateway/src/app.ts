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
import type { Env } from './types';
import { openaiRouter } from './handlers/openai';
import { anthropicRouter } from './handlers/anthropic';
import { echoRouter } from './handlers/echo';

const app = new Hono<{ Bindings: Env }>();

// 쿼리 문자열은 로그에 남기지 않는다 (개인정보가 들어올 수 있다)
app.use('*', logger((line) => console.log(line.replace(/\?\S*/, ''))));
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
        message: `Route ${c.req.method} ${c.req.path} not found`,
      },
    },
    404,
  ),
);

// 전역 에러 핸들러
app.onError((err, c) => {
  console.error('Unhandled error:', err);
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