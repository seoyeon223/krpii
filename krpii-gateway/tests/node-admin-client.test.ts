/** 관리자 서비스에서 받은 키와 정책: 반영, 5분 제한, 잘못된 응답. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/app';
import { AdminKeyStore, parseConfig } from '../src/platform/node-admin-client';
import { readSettings } from '../src/platform/node';
import { virtualKeyKvName } from '../src/lib/vkey';
import { makeEnv } from './helpers/env';
import { initStage1ForTests } from './helpers/wasm';

const MINUTE = 60_000;
let hash: string;
beforeAll(async () => {
  await initStage1ForTests();
  hash = (await virtualKeyKvName('kp_a')).slice(5);
});
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const key = (over: object = {}) => ({ id: 'vk_a', key_hash: hash, team_id: 't', upstream: 'openai', detection_mode: 'fast', ner_fail_open: false, ...over });
const config = (action = 'block', keys = [key()]) => ({ keys, policies: { t: { RRN: action } } });

function setup(first: () => Response | Promise<Response>) {
  const s = { now: 0, respond: first, requests: [] as Array<[string, RequestInit]> };
  const store = new AdminKeyStore({
    url: 'http://admin:8001', serviceKey: 'svc', pollMs: 10_000, maxStaleMs: 5 * MINUTE, now: () => s.now,
    fetch: (async (url: string, init: RequestInit) => (s.requests.push([url, init]), s.respond())) as typeof fetch,
  });
  const ask = async () => {
    const sent: unknown[] = [];
    vi.stubGlobal('fetch', async (_: string, init: RequestInit) => (sent.push(init.body), Response.json({ choices: [] })));
    const env = { ...(await makeEnv()), keys: store, upstreamKeys: { get: async () => 'sk' } };
    const res = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { Authorization: 'Bearer kp_a', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: '800101-1000008' }] }),
    }, env);
    return { status: res.status, type: ((await res.json()) as any).error?.type, sent: sent.length };
  };
  return { s, store, ask };
}

describe('정책 반영', () => {
  it('정책 변경과 키 폐기가 다음 주기에 반영된다', async () => {
    const { s, store, ask } = setup(() => Response.json(config('block'), { headers: { etag: '"1"' } }));
    await store.sync();
    expect(await ask()).toEqual({ status: 403, type: 'krpii_blocked', sent: 0 });
    s.respond = () => Response.json(config('mask'), { headers: { etag: '"2"' } });
    await store.sync();
    expect((await ask()).status).toBe(200);
    s.respond = () => Response.json(config('mask', []));
    await store.sync();
    expect((await ask()).status).toBe(401);
    expect(s.requests[0][0]).toBe('http://admin:8001/internal/config');
    expect(s.requests.map(([, i]) => (i.headers as any)['If-None-Match'])).toEqual([undefined, '"1"', '"2"']);
    expect((s.requests[0][1].headers as any).Authorization).toBe('Bearer svc');
    expect(s.requests[0][1].redirect).toBe('error');
  });

  it('30초보다 늦게 반영되는 설정은 할 수 없다', () => {
    const admin = (v: object) => readSettings({ KRPII_ADMIN_URL: 'http://a/', ...v }).admin;
    expect(admin({})).toEqual({ url: 'http://a', pollMs: 10_000, maxStaleMs: 300_000 });
    expect(() => admin({ KRPII_POLICY_POLL_SECONDS: '21' })).toThrow();
    expect(() => admin({ KRPII_POLICY_MAX_STALE_SECONDS: '301' })).toThrow();
    expect(readSettings({}).admin).toBeNull();
  });
});

describe('관리자 서비스와 끊겼을 때', () => {
  const failures: Array<[string, () => Response | Promise<Response>]> = [
    ['연결 실패', () => Promise.reject(new Error('ECONNREFUSED'))],
    ['500', () => new Response('', { status: 500 })],
    ['401 (서비스 키가 바뀜)', () => new Response('', { status: 401 })],
    ['JSON이 아님', () => new Response('<html>')],
    ['잘못된 내용', () => Response.json({ keys: [] })],
  ];

  it.each(failures)('%s: 5분까지 저장한 정책을 쓰고 그 뒤에는 막는다', async (_, fail) => {
    const { s, store, ask } = setup(() => Response.json(config('mask')));
    await store.sync();
    s.respond = fail;
    for (s.now = 10_000; s.now <= 5 * MINUTE; s.now += 10_000) await store.sync();
    s.now = 5 * MINUTE;
    expect((await ask()).status).toBe(200);
    s.now += 1;
    expect(await ask()).toEqual({ status: 503, type: 'policy_unavailable', sent: 0 });
    expect(console.error).toHaveBeenCalledTimes(1); // 같은 실패를 반복해서 남기지 않는다
    s.respond = () => Response.json(config('mask'));
    await store.sync();
    expect((await ask()).status).toBe(200);
  });

  it('한 번도 받지 못했으면 막는다', async () => {
    const { store, ask } = setup(() => Promise.reject(new Error('down')));
    await store.sync();
    expect(await ask()).toEqual({ status: 503, type: 'policy_unavailable', sent: 0 });
  });

  it('304도 최신으로 본다. 처음부터 304면 실패', async () => {
    const { s, store, ask } = setup(() => new Response(null, { status: 304 }));
    await store.sync();
    expect((await ask()).status).toBe(503);
    s.respond = () => Response.json(config('mask'));
    await store.sync();
    s.respond = () => new Response(null, { status: 304 });
    s.now = 4 * MINUTE;
    await store.sync();
    s.now = 8 * MINUTE;
    expect((await ask()).status).toBe(200);
  });

  it('응답이 늦으면 요청한 때부터 센다', async () => {
    const { s, store, ask } = setup(() => ((s.now = MINUTE), Response.json(config('mask'))));
    await store.sync();
    s.now = 5 * MINUTE + 1;
    expect((await ask()).status).toBe(503);
  });
});

it.each([
  ['키의 팀 정책이 없음', { keys: [key()], policies: {} }],
  ['모르는 동작', config('ignore')],
  ['모르는 제공자', config('mask', [key({ upstream: 'x' })])],
  ['모르는 탐지 모드', config('mask', [key({ detection_mode: 'none' })])],
  ['해시가 아님', config('mask', [key({ key_hash: 'kp_raw' })])],
  ['정책이 배열', { keys: [], policies: { t: ['allow'] } }],
  ['null', null],
])('잘못된 응답은 전부 버린다: %s', (_, raw) => {
  if (Array.isArray((raw as any)?.policies?.t)) expect(() => parseConfig(raw)).toThrow('policy');
  else expect(() => parseConfig(raw)).toThrow('invalid config');
});
