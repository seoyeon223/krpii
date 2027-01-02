/**
 * Echo Mode 핸들러 — LLM 호출 없이 PII 마스킹만 검증.
 *
 * 라우터는 /demo prefix에 마운트됨. 따라서 실제 경로:
 *   GET  /demo          데모 안내
 *   POST /demo/detect   PII 탐지·마스킹
 *
 * 인증:
 *   X-Demo-Key: krpii-demo-2026  (간단한 보호, 무료 데모용)
 *   키가 공개돼 있으므로 실제 보호는 IP 단위 rate limit(DEMO_RATE_LIMITER)과 본문 크기 제한이다.
 *   업스트림 LLM을 부르지 않고 키도 쓰지 않으므로, 막는 대상은 CPU 소모(비용·가용성)다.
 *
 * 요청:
 *   POST /demo/detect
 *   { "text": "환자 홍길동(800101-1234567)..." }
 *
 * 응답:
 *   {
 *     "masked_text": "환자 ${PERSON_001}(${RRN_001})...",
 *     "would_send_to_llm": "<마스킹된 텍스트>",
 *     "detected_pii": [
 *       {"type":"RRN","count":1,"checksum_valid":true},
 *       {"type":"PHONE_MOBILE","count":1}
 *     ],
 *     "stage1_ms": 4,
 *     "total_pii_count": 4
 *   }
 */

import { Hono } from 'hono';
import type { Env } from '../types';
import { detectStage1 } from '../lib/stage1';
import { mask } from '../lib/masking';

export const echoRouter = new Hono<{ Bindings: Env }>();

// 데모 키 — 무료 시연용
const DEMO_KEY = 'krpii-demo-2026';
const MAX_TEXT_CHARS = 50_000;
// UTF-8 한글 1자 = 3바이트, JSON 이스케이프 여유분 포함
const MAX_BODY_BYTES = 256 * 1024;

/** Cloudflare가 넣어 주는 실제 클라이언트 IP. 없으면(로컬 등) 하나의 버킷으로 묶는다 */
function clientIp(c: { req: { header(name: string): string | undefined } }): string {
  return c.req.header('cf-connecting-ip') ?? 'unknown';
}

// rate limiter가 없는 배포(설치형)에서는 데모를 열지 않는다
echoRouter.use('*', async (c, next) => (c.env.demoRateLimiter ? next() : c.notFound()));

echoRouter.post('/detect', async (c) => {
  // 간단한 데모 인증
  const demoKey = c.req.header('x-demo-key') ?? '';
  if (demoKey !== DEMO_KEY) {
    return c.json(
      {
        error: {
          type: 'unauthorized',
          message: 'X-Demo-Key 헤더가 필요합니다. 무료 데모 키: krpii-demo-2026',
        },
      },
      401,
    );
  }

  // IP 단위 rate limit — 공개 키라서 키 단위 제한은 의미가 없다
  const rl = await c.env.demoRateLimiter!.limit({ key: `demo:${clientIp(c)}` });
  if (!rl.success) {
    return c.json(
      { error: { type: 'rate_limit_error', message: '요청이 너무 많습니다. 잠시 후 다시 시도하세요.' } },
      429,
    );
  }

  // 본문 크기 — 파싱(메모리·CPU)하기 전에 거른다
  const declared = Number(c.req.header('content-length') ?? '');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return c.json(
      { error: { type: 'invalid_request', message: '본문이 너무 큽니다 (최대 256KB)' } },
      413,
    );
  }
  const raw = await c.req.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
    return c.json(
      { error: { type: 'invalid_request', message: '본문이 너무 큽니다 (최대 256KB)' } },
      413,
    );
  }

  // 요청 본문 파싱
  let body: { text?: string };
  try {
    body = JSON.parse(raw);
  } catch {
    return c.json(
      { error: { type: 'invalid_request', message: 'JSON 본문 파싱 실패' } },
      400,
    );
  }

  const text = body.text ?? '';
  if (!text || typeof text !== 'string') {
    return c.json(
      { error: { type: 'invalid_request', message: 'text 필드가 필요합니다' } },
      400,
    );
  }

  if (text.length > MAX_TEXT_CHARS) {
    return c.json(
      { error: { type: 'invalid_request', message: '텍스트가 너무 깁니다 (최대 50,000자)' } },
      400,
    );
  }

  // ─── Stage 1: 정규식 + 체크섬 탐지 ───
  const t0 = Date.now();
  const matches = detectStage1(text);
  const stage1_ms = Date.now() - t0;

  // ─── 마스킹 ───
  const masked = mask(text, matches);

  // ─── PII 타입별 집계 ───
  const summary: Record<string, { count: number; checksum_valid?: boolean }> = {};
  for (const m of matches) {
    if (!summary[m.entity_type]) {
      summary[m.entity_type] = { count: 0 };
    }
    summary[m.entity_type].count++;
    // 체크섬 있는 타입만 (Rust 탐지기가 직접 판정한 값)
    if (m.checksum_valid !== undefined) {
      summary[m.entity_type].checksum_valid = m.checksum_valid;
    }
  }

  const detected_pii = Object.entries(summary).map(([type, info]) => ({
    type,
    count: info.count,
    ...(info.checksum_valid !== undefined && { checksum_valid: info.checksum_valid }),
  }));

  return c.json({
    masked_text: masked.text,
    would_send_to_llm: masked.text,
    detected_pii,
    total_pii_count: matches.length,
    stage1_ms,
    note: '데모 모드 — 실제 사용시 base_url을 https://krpii-gateway.../v1 로 변경하고 가상키 발급',
  });
});

// 간단한 GET — 브라우저로 살아있는지 확인용
echoRouter.get('/', (c) => {
  return c.json({
    service: 'krpii-demo',
    description: 'PII 탐지·마스킹 데모 엔드포인트. LLM 호출 없이 마스킹 결과만 반환.',
    usage: {
      method: 'POST',
      path: '/demo/detect',
      headers: {
        'Content-Type': 'application/json',
        'X-Demo-Key': 'krpii-demo-2026',
      },
      body: { text: '환자 홍길동(800101-1234567)의 전화번호는 010-1234-5678입니다' },
    },
  });
});