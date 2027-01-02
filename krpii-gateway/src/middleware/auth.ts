/**
 * 가상키 인증 미들웨어.
 *
 * 흐름:
 *   1) Authorization 헤더에서 가상키 추출 (Bearer 또는 x-api-key)
 *   2) 가상키의 SHA-256 해시로 가상키 정보 조회
 *   3) rate limit 확인 (일일 예산은 핸들러에서 예약, lib/budget.ts)
 *   4) 실제키 조회
 *   5) Hono context에 RequestContext 실어줌
 */

import { createMiddleware } from 'hono/factory';
import { KeyStoreUnavailableError, type Env, type RequestContext, type VirtualKey } from '../types';
import { virtualKeyKvName } from '../lib/vkey';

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

  // 2) 저장소에서 가상키 메타 조회. 원본 키가 아니라 해시로 찾는다 (lib/vkey.ts)
  let vKeyMeta: VirtualKey | null;
  try {
    vKeyMeta = await c.env.keys.find(await virtualKeyKvName(vKey));
  } catch (err) {
    if (!(err instanceof KeyStoreUnavailableError)) throw err;
    return c.json(
      { error: { message: 'Request blocked: policies are unavailable, so it was not sent. Retry later.', type: 'policy_unavailable' } },
      503,
    );
  }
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
  const rl = await c.env.rateLimiter.limit({ key: vKeyMeta.id });
  if (!rl.success) {
    return c.json(
      { error: { message: 'Rate limit exceeded', type: 'rate_limit_error' } },
      429,
    );
  }

  // 4) 일일 예산은 요청 본문을 본 뒤 핸들러에서 최대 비용을 예약하는 방식으로 확인한다
  //    (lib/budget.ts reserveBudget). 업스트림 호출 전에 막는다.

  // 5) 실제 키 (Cloudflare: 봉투 복호화, 설치형: 시크릿 파일)
  let realKey: string;
  try {
    realKey = await c.env.upstreamKeys.get(vKeyMeta);
  } catch (err) {
    console.error('Upstream key unavailable', err);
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
