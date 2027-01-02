/** model 필드: 마스킹 대상이 아니고 감사 로그에 그대로 남으므로, PII나 잘못된 형식이면 보내기 전에 거부한다. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import app from '../src/app';
import { looksLikeModelName } from '../src/lib/guards';
import { makeEnv } from './helpers/env';
import { initStage1ForTests } from './helpers/wasm';

beforeAll(initStage1ForTests);
afterEach(() => vi.unstubAllGlobals());

const ROUTES = [
  ['/v1/chat/completions', 'kp_victim'],
  ['/v1/chat/completions', 'kp_gem'],
  ['/v1/messages', 'kp_anth'],
] as const;

async function send(path: string, key: string, model: unknown) {
  const env = await makeEnv([['kp_anth', 'user-anth', 'anthropic'], ['kp_gem', 'user-gem', 'gemini']]);
  const rows: unknown[][] = [];
  env.AUDIT_DB = {
    prepare: () => ({ bind: (...a: unknown[]) => ({ run: async () => void rows.push(a) }) }),
  } as unknown as D1Database;
  const sent: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    sent.push(init.body as string);
    return Response.json({ choices: [], content: [] });
  });
  const res = await app.request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }),
  }, env);
  return { res, text: await res.text(), rows, sent };
}

describe.each(ROUTES)('model 검사 %s (%s)', (path, key) => {
  it.each([
    '홍길동 800101-1000008',
    '800101-1000008',
    'gpt-4o-800101-1000008',
    '010-1234-5678',
    'hong@example.com',
    '홍길동',
    'gpt 4o',
    '',
    8001011000008,
    ['800101-1000008'],
    { name: '홍길동' },
  ])('거부: %j', async (model) => {
    const { res, text, rows, sent } = await send(path, key, model);
    expect(res.status).toBe(400);
    expect(JSON.parse(text).error.type).toBe('invalid_model');
    expect(sent).toEqual([]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain('invalid_model');
    for (const pii of ['홍길동', '800101', '010-1234', 'hong@']) {
      expect(text).not.toContain(pii);
      expect(JSON.stringify(rows)).not.toContain(pii);
    }
  });

  it.each([
    'gpt-4o-2024-08-06',
    'gpt-5.4-mini',
    'claude-3-5-sonnet-20241022',
    'claude-opus-5-6',
    'gemini-3.8-flash',
    'models/gemini-3.8-flash',
    'ft:gpt-4o-mini-2024-07-18:my-org:suffix:9AbCdEf1',
  ])('통과: %s', async (model) => {
    const { res, rows, sent } = await send(path, key, model);
    expect(res.status).toBe(200);
    expect(JSON.parse(sent[0]).model).toBe(model);
    expect(rows[0]).toContain(model);
  });

  it('model이 없으면 업스트림이 판단한다', async () => {
    expect((await send(path, key, undefined)).sent).toHaveLength(1);
  });
});

describe('앞말 없이 번호만 든 model', () => {
  it.each(['11-22-333333-44', 'M12345678', 'AB1234567', '123456-12-123456', '12345678901', '110-20241231', '01012345678', 'x-900101.5000003', '123'])(
    '%s: 거부한다', (v) => expect(looksLikeModelName(v)).toBe(false));
  it.each(['o1', 'o3-mini', 'o1-2024-12-17', 'gpt-4', 'gpt-4o-2024-08-06', 'gpt-5.4-mini', 'claude-3-5-sonnet-20241022', 'claude-opus-5-6',
    'gemini-2.5-pro-preview-05-06', 'ft:gpt-4o-mini-2024-07-18:acme::9abcDEF1', 'models/gemini-2.0-flash-001'])(
    '%s: 통과한다', (v) => expect(looksLikeModelName(v)).toBe(true));
});
