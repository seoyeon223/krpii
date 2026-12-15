/**
 * Echo Mode 핸들러 — LLM 호출 없이 PII 마스킹만 검증.
 *
 * 라우터는 /demo prefix에 마운트됨. 따라서 실제 경로:
 *   GET  /demo          데모 안내
 *   POST /demo/detect   PII 탐지·마스킹
 *
 * 인증:
 *   X-Demo-Key: krpii-demo-2026  (간단한 보호, 무료 데모용)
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

  // 요청 본문 파싱
  let body: { text?: string };
  try {
    body = await c.req.json();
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

  if (text.length > 50_000) {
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