/**
 * 가상키 인증 미들웨어.
 *
 * 흐름:
 *   1) Authorization 헤더에서 가상키 추출 (Bearer 또는 x-api-key)
 *   2) KEYS_KV에서 가상키 정보 + 암호화된 실제키 조회
 *   3) rate limit, 일일 예산 확인
 *   4) 실제키를 봉투 복호화
 *   5) Hono context에 RequestContext 실어줌
 */

import { createMiddleware } from 'hono/factory';
import type { Env, RequestContext, VirtualKey } from '../types';
import { decryptEnvelope } from '../lib/crypto';
import { isOverBudget } from '../lib/budget';

const VIRTUAL_KEY_PREFIX = 'kp_';

export const authMiddleware = createMiddleware<{
  Bindings: Env;
  Variables: { ctx: RequestContext; realKey: string };
}>(async (c, next) => {
  const startMs = Date.now();
  // 요청 ID는 항상 서버에서 생성. 클라이언트가 고를 수 있는 값을 내부 식별자로 쓰지 않는다.
  const requestId = crypto.randomUUID();
  const colo = (c.req.raw as { cf?: { colo?: string } }).cf?.colo ?? 'unknown';

  // 1) 가상키 추출 — OpenAI는 Authorization: Bearer, Anthropic은 x-api-key
  const authHeader = c.req.header('authorization');
  const xApiKey = c.req.header('x-api-key');
  let vKey: string | null = null;
  if (authHeader?.startsWith('Bearer ')) {
    vKey = authHeader.slice(7).trim();
  } else if (xApiKey) {
    vKey = xApiKey.trim();
  }
  if (!vKey || !vKey.startsWith(VIRTUAL_KEY_PREFIX)) {
    return c.json(
      { error: { message: 'Invalid API key', type: 'authentication_error' } },
      401,
    );
  }

  // 2) KV에서 가상키 메타 조회
  const vKeyMeta = await c.env.KEYS_KV.get(`vkey:${vKey}`, 'json') as VirtualKey | null;
  if (!vKeyMeta) {
    return c.json(
      { error: { message: 'API key not found or revoked', type: 'authentication_error' } },
      401,
    );
  }
  if (vKeyMeta.status !== 'active') {
    return c.json(
      { error: { message: `Key status: ${vKeyMeta.status}`, type: 'authentication_error' } },
      403,
    );
  }

  // 3) Rate limit (가상키 단위)
  const rl = await c.env.RATE_LIMITER.limit({ key: vKey });
  if (!rl.success) {
    return c.json(
      { error: { message: 'Rate limit exceeded', type: 'rate_limit_error' } },
      429,
    );
  }

  // 4) 일일 예산 (daily_budget_microcents). 오늘(KST) 추정 사용액이 한도 이상이면 거부.
  //    업스트림을 부르기 전에 막으므로 도용된 키로 쓸 수 있는 비용이 하루 한도로 묶인다.
  if (await isOverBudget(c.env, vKeyMeta)) {
    return c.json(
      { error: { message: 'Daily budget exceeded for this key', type: 'budget_exceeded' } },
      429,
    );
  }

  // 5) 실제 키 봉투 복호화
  let realKey: string;
  try {
    realKey = await decryptEnvelope(vKeyMeta.encrypted_real_key, c.env.KRPII_MASTER_KEY);
  } catch (err) {
    console.error('Key decryption failed', err);
    return c.json(
      { error: { message: 'Internal error', type: 'server_error' } },
      500,
    );
  }

  c.set('ctx', { request_id: requestId, virtual_key: vKeyMeta, start_ms: startMs, colo });
  c.set('realKey', realKey);
  c.header('x-request-id', requestId);

  await next();
});
