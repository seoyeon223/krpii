/** 요청 기록 전송: 끊겨도 잃지 않고, 원문이 들어가지 않는다. */
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/app';
import { AdminAuditSink, toRequestLog } from '../src/platform/node-audit-client';
import type { AuditEvent } from '../src/types';
import { makeEnv } from './helpers/env';
import { initStage1ForTests } from './helpers/wasm';

let dir: string;
let errors: string[];
beforeAll(initStage1ForTests);
beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), 'krpii-')), 'outbox');
  errors = [];
  vi.spyOn(console, 'error').mockImplementation((...a) => void errors.push(a.join(' ')));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(join(dir, '..'), { recursive: true, force: true });
});

let n = 0;
const event = (over: Partial<AuditEvent> = {}): AuditEvent => ({
  id: 'x', user_id: 't', virtual_key_id: 'vk_a', request_id: `r${++n}`, ts: 1_800_000_000_000, upstream: 'openai', model: 'm',
  pii_summary: [{ type: 'RRN', count: 2, confidence_avg: 1 }], tokens_in: 1, tokens_out: 2, cost_microcents: null, status: 200,
  blocked_reason: null, latency_ms: 5, region: 'unknown', ...over,
});

type Rows = Array<{ request_id: string } | null>;
/** 관리자 서비스 대역. 받은 묶음을 모은다 */
async function setup(respond: (rows: Rows) => Response | Promise<Response> = () => Response.json({ rejected: [] })) {
  const s = { respond, batches: [] as Rows[], requests: [] as Array<[string, RequestInit]> };
  const open = async () => {
    const sink = new AdminAuditSink({
      url: 'http://admin:8001', serviceKey: 'svc', dir, intervalMs: 1e8,
      fetch: (async (url: string, init: RequestInit) => {
        const rows = JSON.parse(init.body as string);
        s.requests.push([url, init]);
        const res = await s.respond(rows);
        if (res.ok) s.batches.push(rows);
        return res;
      }) as typeof fetch,
    });
    await sink.start();
    return sink;
  };
  return { s, open, sink: await open() };
}
const ids = (batches: Rows[]) => batches.flat().map((r) => r?.request_id);

describe('전송', () => {
  it('저장했다는 답을 받은 뒤에 지운다', async () => {
    const { s, sink } = await setup();
    await sink.write(event());
    expect(statSync(join(dir, 'current.jsonl')).mode & 0o777).toBe(0o600);
    await sink.flush();
    await sink.flush();
    expect(s.requests).toHaveLength(1);
    expect(s.requests[0][0]).toBe('http://admin:8001/internal/request-logs');
    expect((s.requests[0][1].headers as any).Authorization).toBe('Bearer svc');
    expect(s.requests[0][1].redirect).toBe('error');
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each([
    ['연결 실패', () => { throw new TypeError('fetch failed'); }],
    ['500', () => new Response('', { status: 500 })],
    ['401', () => new Response('', { status: 401 })],
    ['알 수 없는 응답', () => Response.json({})],
    ['범위를 벗어난 위치', () => Response.json({ rejected: [99] })],
  ])('%s: 디스크에 남기고, 다시 시작한 뒤에도 보낸다', async (_, fail) => {
    const { s, sink, open } = await setup(fail);
    const sent = [event(), event(), event()];
    await sink.write(sent[0]);
    await sink.flush();
    await sink.write(sent[1]);
    await sink.flush();
    await sink.stop();
    expect(errors).toHaveLength(1); // 끊긴 동안 같은 로그를 되풀이하지 않는다
    s.batches = [];
    s.respond = () => Response.json({ rejected: [] });
    const again = await open();
    await again.write(sent[2]);
    await again.flush();
    await again.flush();
    expect(ids(s.batches).sort()).toEqual(sent.map((e) => e.request_id).sort());
    expect(readdirSync(dir)).toEqual([]);
  });

  it('보내는 동안 들어온 기록도 빠뜨리지 않는다', async () => {
    const { s, sink } = await setup(async () => {
      await new Promise((r) => setTimeout(r, 2));
      return Response.json({ rejected: [] });
    });
    const sent = Array.from({ length: 1200 }, () => event());
    await Promise.all(sent.map(async (e, i) => {
      if (i % 50 === 0) await new Promise((r) => setTimeout(r, i / 50));
      const written = sink.write(e);
      if (i % 50 === 0) void sink.flush();
      await written;
    }));
    await sink.stop();
    await sink.flush();
    expect(ids(s.batches).sort()).toEqual(sent.map((e) => e.request_id).sort());
    expect(Math.max(...s.batches.map((b) => b.length))).toBeLessThanOrEqual(500);
  });

  it('거부된 기록과 쓰다 만 줄은 따로 남기고 나머지를 계속 보낸다', async () => {
    const { s, sink } = await setup((rows) => Response.json({ rejected: rows.flatMap((r, i) => (r === null || r.request_id === 'bad' ? [i] : [])) }));
    await sink.write(event({ request_id: 'bad' }));
    appendFileSync(join(dir, 'current.jsonl'), '\n{"request_id":"to');
    const ok = event();
    await sink.write(ok);
    await sink.flush();
    expect(ids(s.batches)).toContain(ok.request_id);
    expect(readdirSync(dir)).toEqual(['rejected.jsonl']);
    expect(readFileSync(join(dir, 'rejected.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2);
    expect(errors[0]).toMatch(/^2 request logs were rejected/);
  });
});

describe('기록 내용', () => {
  it('숫자가 아닌 토큰 수, 음수 지연은 버린다', () => {
    const r = toRequestLog(event({ tokens_in: 'hong@example.com' as never, tokens_out: 1.5, latency_ms: -3 }));
    expect(r).toMatchObject({ tokens_in: null, tokens_out: null, latency_ms: 0, pii_counts: { RRN: 2 } });
    expect(Object.keys(r)).not.toContain('user_id');
  });

  it('디스크에 쓰지 못하면 응답하지 않는다', async () => {
    const { sink } = await setup();
    rmSync(dir, { recursive: true });
    await expect(sink.write(event())).rejects.toThrow();
  });
});

describe('업스트림 호출이 실패해도 기록한다', () => {
  const EMAIL = 'hong@example.com';
  it.each([
    ['연결 실패', async () => { throw new TypeError(`connect failed ${EMAIL}`); }],
    ['JSON이 아닌 응답', async () => new Response(`${EMAIL} 안녕`)],
  ])('%s: 유형과 건수는 남고, 콘솔에는 원문이 없다', async (_, upstream) => {
    for (const [path, name] of [['/v1/chat/completions', 'openai'], ['/v1/messages', 'anthropic']] as const) {
      const write = vi.fn(async (_: AuditEvent) => {});
      vi.stubGlobal('fetch', upstream);
      const env = { ...(await makeEnv([['kp_k', 'u', name]])), audit: { write } };
      const res = await app.request(path, {
        method: 'POST', headers: { Authorization: 'Bearer kp_k', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: EMAIL }] }),
      }, env);
      expect(res.status).toBe(500);
      expect(await res.text()).not.toContain('hong');
      expect(write).toHaveBeenCalledTimes(1);
      expect(write.mock.calls[0][0]).toMatchObject({ status: 500, model: 'm', blocked_reason: null, pii_summary: [{ type: 'EMAIL', count: 1 }] });
    }
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join()).not.toContain('hong');
  });

  it('기록 저장이 실패한 요청을 다시 기록하지 않는다', async () => {
    const write = vi.fn(async () => { throw new Error('disk full'); });
    vi.stubGlobal('fetch', async () => Response.json({ choices: [] }));
    const res = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { Authorization: 'Bearer kp_victim', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [] }),
    }, { ...(await makeEnv()), audit: { write } });
    expect(res.status).toBe(500);
    expect(write).toHaveBeenCalledTimes(1);
  });
});
