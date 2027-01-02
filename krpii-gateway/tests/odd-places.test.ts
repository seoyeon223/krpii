/** 본문이 아닌 자리에 든 개인정보: 업스트림에 넘기는 헤더, 주소 경로 (SECURITY.md 점검 9). */
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import app from '../src/app';
import { makeEnv } from './helpers/env';
import { initStage1ForTests } from './helpers/wasm';

beforeAll(initStage1ForTests);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function send(key: string, headers: Record<string, string>) {
  const env = await makeEnv([['kp_anth', 'user-anth', 'anthropic'], ['kp_gem', 'user-gem', 'gemini']]);
  const rows: unknown[][] = [];
  env.AUDIT_DB = { prepare: () => ({ bind: (...a: unknown[]) => ({ run: async () => void rows.push(a) }) }) } as unknown as D1Database;
  const sent: Headers[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    sent.push(new Headers(init.headers));
    return Response.json({ choices: [], content: [] });
  });
  const res = await app.request(key === 'kp_anth' ? '/v1/messages' : '/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }),
  }, env);
  return { status: res.status, text: await res.text(), rows, sent };
}

const HEADERS = [
  ['kp_anth', 'anthropic-beta'], ['kp_anth', 'anthropic-version'], ['kp_victim', 'openai-organization'], ['kp_victim', 'openai-project'],
] as const;

it.each(HEADERS.flatMap(([k, h]) =>
  ['800101-1000008', 'hong@example.com', 'beta-a,010-1234-5678', 'customer 800101-1000008', 'M12345678', 'hong gildong'].map((v) => [k, h, v] as const),
))('헤더 거부 %s %s: %s', async (key, header, value) => {
  const { status, text, rows, sent } = await send(key, { [header]: value });
  expect(status).toBe(400);
  expect(JSON.parse(text).error.type).toBe('invalid_header');
  expect(sent).toEqual([]);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toContain('invalid_header');
  expect(text + JSON.stringify(rows)).not.toContain(value);
});

it.each([
  ['kp_anth', { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'prompt-caching-2024-07-31, context-1m-2025-08-07,mcp-client-2025-04-04' }],
  ['kp_victim', { 'openai-organization': 'org-9NXbCdEfGh1234567890abcd', 'openai-project': 'proj_abc123DEF456' }],
] as const)('정상 헤더는 그대로 전달 %s', async (key, headers) => {
  const { status, sent } = await send(key, headers);
  expect(status).toBe(200);
  for (const [name, value] of Object.entries(headers)) expect(sent[0].get(name)).toBe(value);
});

it('anthropic-version이 없으면 기본값, gemini에는 OpenAI 헤더를 보내지 않는다', async () => {
  expect((await send('kp_anth', {})).sent[0].get('anthropic-version')).toBe('2023-06-01');
  expect((await send('kp_gem', { 'openai-organization': 'org-abc' })).sent[0].get('openai-organization')).toBeNull();
});

it('모르는 경로와 쿼리는 로그에도 응답에도 없다', async () => {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((l: string) => void lines.push(l));
  const env = await makeEnv([]);
  let text = '';
  for (const path of ['/v1/800101-1000008', '/hong@example.com?q=800101-1000008', '/v1/models/hong@example.com', '/health/%ED%99%8D?x', '/health?q=800101-1000008']) {
    text += await (await app.request(path, {}, env)).text();
  }
  expect(lines.filter((l) => l.includes('(other)'))).toHaveLength(8);
  expect(lines.filter((l) => l.includes(' /health'))).toHaveLength(2);
  expect(text + lines.join()).not.toMatch(/800101|hong|%ED/);
});
