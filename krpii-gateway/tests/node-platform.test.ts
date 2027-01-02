/** 설치형(Node) 저장소 구현. 프로세스를 띄우는 전체 점검은 scripts/smoke-node.mjs가 한다. */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/app';
import { backgroundTasks, fileAuditSink, fileKeyStore, memoryRateLimiter, nodeEnv, readSettings, secretFileKeys } from '../src/platform/node';
import type { VirtualKey } from '../src/types';
// @ts-expect-error — 순수 JS 스크립트
import { addToKeysFile, createVirtualKey } from '../scripts/create-vkey.mjs';
import { initStage1ForTests } from './helpers/wasm';

let dir: string;
beforeAll(initStage1ForTests);
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'krpii-'))));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const keysFile = () => join(dir, 'keys.json');
async function issue(over: Partial<VirtualKey> = {}) {
  const vk = await createVirtualKey({ upstream: 'openai', userId: 'u1' });
  Object.assign(vk.record, over);
  addToKeysFile(keysFile(), vk);
  return vk as { key: string; kv_name: string; record: VirtualKey };
}
function setup(vars: NodeJS.ProcessEnv = {}) {
  const s = readSettings({ KRPII_DATA_DIR: dir, KRPII_SECRETS_DIR: dir, ...vars });
  return nodeEnv({}, s, secretFileKeys(dir), fileKeyStore(s.keysFile), fileAuditSink(s.auditFile));
}
const ask = (key: string, body: object = {}) => ({
  method: 'POST',
  headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ model: 'gpt-test', messages: [{ role: 'user', content: '번호 800101-1000008' }], ...body }),
});
const audit = () => readFileSync(join(dir, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

describe('가상키 파일', () => {
  it('발급한 키를 찾고, 파일에는 원본 키도 실제 LLM 키도 없다', async () => {
    const a = await issue();
    const b = await issue();
    const store = fileKeyStore(keysFile());
    expect((await store.find(a.kv_name))?.id).toBe(a.record.id);
    expect((await store.find(b.kv_name))?.id).toBe(b.record.id);
    expect(await store.find('vkey:none')).toBeNull();
    expect(await store.find('__proto__')).toBeNull();
    const raw = readFileSync(keysFile(), 'utf8');
    expect(raw).not.toContain(a.key.slice(3));
    expect(raw).not.toContain('encrypted_real_key');
    expect(statSync(keysFile()).mode & 0o777).toBe(0o600);
  });

  it('파일이 없으면 401, 깨졌으면 500이고 업스트림을 부르지 않는다', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await app.request('/v1/chat/completions', ask('kp_x'), setup())).status).toBe(401);
    writeFileSync(keysFile(), '{"vkey:');
    expect((await app.request('/v1/chat/completions', ask('kp_x'), setup())).status).toBe(500);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('실제 LLM 키 (시크릿 파일)', () => {
  it('제공자에 맞는 키를 쓰고, 없으면 500이며 업스트림을 부르지 않는다', async () => {
    writeFileSync(join(dir, 'openai_api_key'), 'sk-openai\n');
    writeFileSync(join(dir, 'anthropic_api_key'), '\n');
    const sent: string[] = [];
    vi.stubGlobal('fetch', async (_u: string, init: RequestInit) => {
      sent.push((init.headers as Record<string, string>).Authorization);
      return Response.json({ choices: [] });
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const openai = await issue();
    const gemini = await issue({ upstream: 'gemini' });
    const env = setup();
    expect(secretFileKeys(dir).available).toEqual(['openai']);
    expect((await app.request('/v1/chat/completions', ask(openai.key), env)).status).toBe(200);
    expect((await app.request('/v1/chat/completions', ask(gemini.key), env)).status).toBe(500);
    expect(sent).toEqual(['Bearer sk-openai']);
    expect(errors.mock.calls.flat().join()).toContain('gemini_api_key');
  });

  it.each(['FOO=bar node x.mjs', '\u001b[200~sk-abc', '키입니다'])('키가 아닌 시크릿이면 시작하지 않고 값을 드러내지 않는다: %j', (value) => {
    writeFileSync(join(dir, 'openai_api_key'), value);
    expect(() => secretFileKeys(dir)).toThrow(/^secret file openai_api_key is not an API key \(contains spaces or other invalid characters\)$/);
  });
});

describe('설치형에서 지원하지 않는 기능', () => {
  it('예산이 있는 키는 503이고 업스트림을 부르지 않는다', async () => {
    writeFileSync(join(dir, 'openai_api_key'), 'sk-openai');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const vk = await issue({ daily_budget_microcents: 1e12 });
    expect((await app.request('/v1/chat/completions', ask(vk.key), setup())).status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(audit()[0].blocked_reason).toBe('budget_unavailable');
  });

  it('데모 경로는 404', async () => {
    expect((await app.request('/demo', {}, setup())).status).toBe(404);
    const res = await app.request('/demo/detect', { method: 'POST', headers: { 'x-demo-key': 'krpii-demo-2026' }, body: '{"text":"a"}' }, setup());
    expect(res.status).toBe(404);
  });
});

describe('rate limit · 설정', () => {
  it('키마다 따로 세고 구간이 바뀌면 다시 시작한다', async () => {
    let now = 0;
    const rl = memoryRateLimiter(2, 1000, () => now);
    const hit = async (key: string) => (await rl.limit({ key })).success;
    expect([await hit('a'), await hit('a'), await hit('a'), await hit('b')]).toEqual([true, true, false, true]);
    now = 1000;
    expect(await hit('a')).toBe(true);
  });

  it('잘못된 숫자 설정은 시작할 때 거부한다', () => {
    expect(readSettings({})).toMatchObject({ host: '127.0.0.1', port: 8787, rateLimitPerMinute: 60 });
    for (const v of ['0', '-1', 'abc', '1.5']) expect(() => readSettings({ KRPII_RATE_LIMIT_PER_MINUTE: v })).toThrow();
    expect(() => readSettings({ PORT: '70000' })).toThrow();
  });
});

describe('스트림 감사 기록', () => {
  const stream = (env: ReturnType<typeof setup>, key: string, ctx: unknown) =>
    app.request('/v1/chat/completions', ask(key, { stream: true, messages: [{ role: 'user', content: 'hi' }] }), env, ctx as ExecutionContext);

  it.each(['클라이언트가 끊음', '업스트림이 도중에 실패'])('%s: 한 번 기록된다', async (why) => {
    writeFileSync(join(dir, 'openai_api_key'), 'sk-openai');
    let cancelled = false;
    vi.stubGlobal('fetch', async () => {
      let n = 0;
      return new Response(new ReadableStream({
        pull(c) {
          if (n++ === 0) return c.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'));
          if (why.startsWith('업스트림')) throw new Error('reset');
          return new Promise(() => {});
        },
        cancel() { cancelled = true; },
      }));
    });
    const vk = await issue();
    const tasks = backgroundTasks();
    const res = await stream(setup(), vk.key, tasks.ctx);
    const reader = res.body!.getReader();
    await reader.read();
    if (why.startsWith('업스트림')) await expect(reader.read()).rejects.toThrow('reset');
    else {
      await reader.cancel();
      expect(cancelled).toBe(true);
    }
    await tasks.idle();
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({ virtual_key_id: vk.record.id, tokens_in: null, tokens_out: null });
  });
});

it('로그에 쿼리 문자열을 남기지 않는다', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await app.request('/v1/models?q=800101-1000008', {}, setup());
  const out = log.mock.calls.flat().join('\n');
  expect(out).toContain('/v1/models');
  expect(out).toMatch(/401/);
  expect(out).not.toContain('800101');
});
