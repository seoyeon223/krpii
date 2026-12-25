/**
 * 남은 결함 3건의 회귀 테스트.
 *   1) 공개 데모 키: IP 단위 rate limit, 본문 크기 제한
 *   2) Anthropic 스트림 강등: 실제 Messages 스트림 이벤트 형식
 *   3) 일일 예산(daily_budget_microcents) 집행: Durable Object 예약·정산으로 하드 한도
 */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import app from '../src/app';
import {
  budgetDay,
  capOutputTokens,
  DEFAULT_MAX_OUTPUT_TOKENS,
  estimateCostMicrocents,
  estimateMaxCostMicrocents,
  FALLBACK_PRICE,
  getBudgetState,
  parsePricing,
  priceFor,
} from '../src/lib/budget';
import { BudgetCounter } from '../src/lib/budget-counter';
import { formatAnthropicSse } from '../src/lib/sse';
import type { Env } from '../src/types';
import { makeEnv, MemoryBudgetNamespace } from './helpers/env';
import { initStage1ForTests } from './helpers/wasm';

const RRN = '800101-1000008';

beforeAll(async () => {
  await initStage1ForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ─── 공통 도우미 ───

/** waitUntil에 넘긴 작업을 모아 두는 가짜 ExecutionContext */
function fakeExecCtx() {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {}, props: {} },
    settle: () => Promise.all(pending),
  };
}

function sseEvents(text: string): Array<{ event: string; data: any }> {
  expect(text.endsWith('\n\n')).toBe(true);
  return text
    .trim()
    .split('\n\n')
    .map((chunk) => {
      const lines = chunk.split('\n');
      expect(lines[0].startsWith('event: ')).toBe(true);
      expect(lines[1].startsWith('data: ')).toBe(true);
      return { event: lines[0].slice(7), data: JSON.parse(lines[1].slice(6)) };
    });
}

/** Anthropic SDK의 스트림 누적 방식을 그대로 따라 최종 메시지를 만든다 */
function accumulate(events: Array<{ event: string; data: any }>): any {
  let msg: any = null;
  const partialJson: Record<number, string> = {};
  for (const { event, data } of events) {
    expect(data.type).toBe(event);
    switch (data.type) {
      case 'message_start':
        msg = structuredClone(data.message);
        break;
      case 'content_block_start':
        msg.content[data.index] = structuredClone(data.content_block);
        break;
      case 'content_block_delta': {
        const b = msg.content[data.index];
        const d = data.delta;
        if (d.type === 'text_delta') b.text += d.text;
        else if (d.type === 'input_json_delta') partialJson[data.index] = (partialJson[data.index] ?? '') + d.partial_json;
        else if (d.type === 'thinking_delta') b.thinking += d.thinking;
        else if (d.type === 'signature_delta') b.signature = d.signature;
        else throw new Error(`unknown delta ${d.type}`);
        break;
      }
      case 'content_block_stop':
        if (partialJson[data.index] !== undefined) msg.content[data.index].input = JSON.parse(partialJson[data.index]);
        break;
      case 'message_delta':
        Object.assign(msg, data.delta);
        msg.usage = { ...msg.usage, ...data.usage };
        break;
      case 'message_stop':
        break;
      default:
        throw new Error(`unknown event ${data.type}`);
    }
  }
  return msg;
}

function anthropicReq(body: object, key = 'kp_anth') {
  return {
    method: 'POST',
    headers: { 'x-api-key': key, 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-test', max_tokens: 100, ...body }),
  };
}

function openaiReq(body: object) {
  return {
    method: 'POST',
    headers: { Authorization: 'Bearer kp_victim', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-test', ...body }),
  };
}

/** 업스트림 fetch stub. reply가 문자열이면 SSE로, 객체면 JSON으로 돌려준다 */
function stubUpstream(reply: (sent: any) => unknown) {
  const sent: any[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    sent.push(body);
    const r = reply(body);
    return typeof r === 'string'
      ? new Response(r, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      : new Response(JSON.stringify(r), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  return sent;
}

// ─── 1) 공개 데모 키 ───

describe('/demo/detect 남용 방지', () => {
  const demoReq = (text: string, ip?: string) => ({
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Demo-Key': 'krpii-demo-2026',
      ...(ip ? { 'CF-Connecting-IP': ip } : {}),
    },
    body: JSON.stringify({ text }),
  });

  it('클라이언트 IP 단위로 제한하고, 한도를 넘으면 429', async () => {
    const counts = new Map<string, number>();
    const env = await makeEnv([], {
      demoLimiter: {
        limit: async ({ key }) => {
          counts.set(key, (counts.get(key) ?? 0) + 1);
          return { success: (counts.get(key) ?? 0) <= 2 };
        },
      },
    });
    for (let i = 0; i < 2; i++) {
      expect((await app.request('/demo/detect', demoReq(`주민번호 ${RRN}`, '203.0.113.7'), env)).status).toBe(200);
    }
    const third = await app.request('/demo/detect', demoReq('안녕', '203.0.113.7'), env);
    expect(third.status).toBe(429);
    // 다른 IP는 따로 센다
    expect((await app.request('/demo/detect', demoReq('안녕', '198.51.100.1'), env)).status).toBe(200);
    expect([...counts.keys()].sort()).toEqual(['demo:198.51.100.1', 'demo:203.0.113.7']);
  });

  it('키가 틀리면 rate limit 카운트도 쓰지 않고 401', async () => {
    const limit = vi.fn(async () => ({ success: true }));
    const env = await makeEnv([], { demoLimiter: { limit } });
    const res = await app.request(
      '/demo/detect',
      { method: 'POST', headers: { 'X-Demo-Key': 'wrong' }, body: '{}' },
      env,
    );
    expect(res.status).toBe(401);
    expect(limit).not.toHaveBeenCalled();
  });

  it('본문이 256KB를 넘으면 파싱 전에 413', async () => {
    const env = await makeEnv();
    const big = '가'.repeat(100_000); // UTF-8 300KB
    const res = await app.request('/demo/detect', demoReq(big), env);
    expect(res.status).toBe(413);
  });

  it('Content-Length를 속여도 실제 본문 크기로 거른다', async () => {
    const env = await makeEnv();
    const req = new Request('http://x/demo/detect', {
      ...demoReq('가'.repeat(100_000)),
      headers: { 'X-Demo-Key': 'krpii-demo-2026', 'Content-Type': 'application/json' },
    });
    // Request 생성자는 Content-Length를 직접 지정할 수 없으므로 헤더 없이 보낸다
    expect(req.headers.get('content-length')).toBeNull();
    expect((await app.request(req, undefined, env)).status).toBe(413);
  });
});

// ─── 2) Anthropic 스트림 강등 형식 ───

describe('Anthropic 스트림 강등 SSE 형식', () => {
  it('SDK 방식으로 누적하면 복원된 원본 응답과 같다 (text, tool_use, thinking)', async () => {
    const env = await makeEnv([['kp_anth', 'user-anth', 'anthropic']]);
    const sent = stubUpstream((body) => {
      const token = body.messages[0].content.match(/\$\{RRN_\d+\}/)[0];
      return {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        content: [
          { type: 'thinking', thinking: '확인 중', signature: 'sig-abc' },
          { type: 'text', text: `${token} 고객님 확인했습니다.` },
          { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { rrn: token, n: 3 } },
        ],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 34 },
      };
    });

    const res = await app.request('/v1/messages', anthropicReq({ stream: true, messages: [{ role: 'user', content: `주민번호 ${RRN} 조회` }] }), env);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(res.headers.get('x-krpii-downgraded')).toBe('pii-detected');
    expect(sent[0].stream).toBe(false);
    expect(JSON.stringify(sent[0])).not.toContain(RRN);

    const events = sseEvents(await res.text());
    expect(events[0].event).toBe('message_start');
    expect(events[0].data.message.content).toEqual([]);
    expect(events.at(-2)!.event).toBe('message_delta');
    expect(events.at(-1)!.event).toBe('message_stop');

    const msg = accumulate(events);
    expect(msg.content).toEqual([
      { type: 'thinking', thinking: '확인 중', signature: 'sig-abc' },
      { type: 'text', text: `${RRN} 고객님 확인했습니다.` },
      { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { rrn: RRN, n: 3 } },
    ]);
    expect(msg.stop_reason).toBe('tool_use');
    expect(msg.usage).toEqual({ input_tokens: 12, output_tokens: 34 });
  });

  it('스트림에서 블록 전체로 오는 타입(redacted_thinking)은 content_block_start에 그대로 싣는다', () => {
    const block = { type: 'redacted_thinking', data: 'opaque' };
    const events = sseEvents(
      formatAnthropicSse({ type: 'message', role: 'assistant', content: [block], stop_reason: 'end_turn', usage: {} }),
    );
    expect(events.map((e) => e.event)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
    expect(events[1].data.content_block).toEqual(block);
  });

  it('예상 밖 응답은 원문을 싣지 않고 error 이벤트로 알린다', () => {
    const out = formatAnthropicSse({ secret: RRN });
    expect(out).not.toContain(RRN);
    expect(sseEvents(out)[0].event).toBe('error');
  });
});

// ─── 3) 일일 예산 ───

describe('일일 예산 계산', () => {
  it('가장 긴 접두사 가격을 쓰고, 없으면 기본값', () => {
    const table = parsePricing('{"gpt-":[1,2],"gpt-mini":[0.1,0.2],"*":[5,6],"bad":"x"}');
    expect(table.bad).toBeUndefined();
    expect(priceFor('gpt-mini-2', table)).toEqual([0.1, 0.2]);
    expect(priceFor('gpt-big', table)).toEqual([1, 2]);
    expect(priceFor('claude-x', table)).toEqual([5, 6]);
    expect(priceFor('claude-x', {})).toEqual(FALLBACK_PRICE);
    expect(parsePricing('not json')).toEqual({});
  });

  it('microcent = 토큰 × (USD/100만 토큰) × 100', () => {
    // 기본 단가 [15, 75]: 1000×15×100 + 500×75×100
    expect(estimateCostMicrocents('m', 1000, 500, {})).toBe(5_250_000);
    expect(estimateCostMicrocents('m', undefined, undefined, {})).toBeNull();
    expect(estimateCostMicrocents('m', 1_000_000, 0, { KRPII_PRICING: '{"m":[3,15]}' })).toBe(300_000_000); // $3
  });

  it('하루 경계는 KST 자정', () => {
    expect(budgetDay(Date.parse('2026-12-16T14:59:59Z'))).toBe('2026-12-16');
    expect(budgetDay(Date.parse('2026-12-16T15:00:00Z'))).toBe('2026-12-17');
  });
});

describe('일일 예산 집행 (Durable Object 예약·정산, 하드 한도)', () => {
  const okJson = (usage?: object) => () => ({
    id: 'c1',
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: '네' }, finish_reason: 'stop' }],
    ...(usage ? { usage } : {}),
  });
  const USAGE = { prompt_tokens: 1000, completion_tokens: 500 };
  const ACTUAL = 1000 * 15 * 100 + 500 * 75 * 100; // 기본 단가로 5,250,000 microcent
  const msg = { messages: [{ role: 'user', content: 'hi' }], max_completion_tokens: 500 };
  /** 게이트웨이가 업스트림에 보낼 본문과 같은 모양으로 최대 비용을 계산한다 */
  const reservationFor = (env: Env) => estimateMaxCostMicrocents('gpt-test', { model: 'gpt-test', ...msg }, 500, env);

  it('최대 비용을 예약하고 실제 비용으로 정산한다. 남은 한도가 다음 요청의 최대 비용보다 작으면 업스트림 호출 전에 429', async () => {
    const probe = await makeEnv();
    const R = reservationFor(probe);
    expect(R).toBeGreaterThan(ACTUAL); // 예약은 실제 비용의 상한
    const env = await makeEnv([], { daily_budget_microcents: ACTUAL + R + 1000 });
    const sent = stubUpstream(okJson(USAGE));

    const r1 = await app.request('/v1/chat/completions', openaiReq(msg), env);
    expect(r1.status).toBe(200);
    expect(await getBudgetState(env, 'kp_victim')).toMatchObject({ spent: ACTUAL, reserved: 0 });

    // 사용액 ACTUAL + 예약 R ≤ 한도 → 통과
    const r2 = await app.request('/v1/chat/completions', openaiReq(msg), env);
    expect(r2.status).toBe(200);
    expect(await getBudgetState(env, 'kp_victim')).toMatchObject({ spent: 2 * ACTUAL, reserved: 0 });

    // 사용액은 아직 한도 아래지만, 이번 요청의 최대 비용을 더하면 넘는다 → 업스트림에 보내지 않는다
    expect(2 * ACTUAL).toBeLessThan(ACTUAL + R + 1000);
    const r3 = await app.request('/v1/chat/completions', openaiReq(msg), env);
    expect(r3.status).toBe(429);
    expect((await r3.json<any>()).error.type).toBe('budget_exceeded');
    expect(sent.length).toBe(2);

    // 다른 가상키는 영향 없음
    const other = await app.request(
      '/v1/chat/completions',
      { ...openaiReq(msg), headers: { Authorization: 'Bearer kp_attacker', 'Content-Type': 'application/json' } },
      env,
    );
    expect(other.status).toBe(200);
  });

  it('동시 요청: 진행 중인 요청의 예약까지 합쳐서 판단하므로 한도를 넘는 요청은 업스트림에 가지 않는다', async () => {
    const probe = await makeEnv();
    const R = reservationFor(probe);
    const env = await makeEnv([], { daily_budget_microcents: 3 * R + 10 });
    // 업스트림 응답을 붙잡아 두어 여섯 요청이 모두 진행 중인 상태를 만든다
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let upstreamCalls = 0;
    vi.stubGlobal('fetch', async () => {
      upstreamCalls++;
      await gate;
      return new Response(JSON.stringify(okJson(USAGE)()), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const pending = Array.from({ length: 6 }, () => app.request('/v1/chat/completions', openaiReq(msg), env));
    await new Promise((r) => setTimeout(r, 50));
    expect(await getBudgetState(env, 'kp_victim')).toMatchObject({ spent: 0, reserved: 3 * R });
    release();
    const statuses = (await Promise.all(pending)).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 200, 429, 429, 429]);
    expect(upstreamCalls).toBe(3);
    // 이전 구현(요청 전에 '이미 넘었는가'만 확인)이었다면 여섯 요청 모두 업스트림에 갔다
    expect(await getBudgetState(env, 'kp_victim')).toMatchObject({ spent: 3 * ACTUAL, reserved: 0 });
  });

  it('usage가 없으면 예약액 전체로, 업스트림 오류면 0으로 정산한다', async () => {
    const env = await makeEnv([], { daily_budget_microcents: 1e12 });
    const R = reservationFor(env);
    stubUpstream(okJson());
    await app.request('/v1/chat/completions', openaiReq(msg), env);
    expect(await getBudgetState(env, 'kp_victim')).toMatchObject({ spent: R, reserved: 0 });

    vi.stubGlobal('fetch', async () => new Response('{"error":{}}', { status: 500 }));
    const res = await app.request('/v1/chat/completions', openaiReq(msg), env);
    expect(res.status).toBe(500);
    expect(await getBudgetState(env, 'kp_victim')).toMatchObject({ spent: R, reserved: 0 });
  });

  it('OpenAI 요청에 최대 출력 토큰이 없으면 예산이 있는 키에만 max_completion_tokens를 넣는다', async () => {
    const env = await makeEnv([], { daily_budget_microcents: 1e12 });
    const sent = stubUpstream(okJson(USAGE));
    await app.request('/v1/chat/completions', openaiReq({ messages: [{ role: 'user', content: 'hi' }] }), env);
    expect(sent[0].max_completion_tokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS);

    const free = await makeEnv();
    const sentFree = stubUpstream(okJson(USAGE));
    await app.request('/v1/chat/completions', openaiReq({ messages: [{ role: 'user', content: 'hi' }] }), free);
    expect(sentFree[0].max_completion_tokens).toBeUndefined();
  });

  it('출력 상한은 응답 개수(n)만큼 곱한다', () => {
    const body: Record<string, unknown> = { max_tokens: 100, n: 3 };
    expect(capOutputTokens('openai', body, {})).toBe(300);
    expect(body.max_completion_tokens).toBeUndefined();
    expect(capOutputTokens('anthropic', { max_tokens: 100 }, {})).toBe(100);
  });

  it('BUDGET 바인딩이 없으면 예산이 있는 키는 503이고 업스트림을 부르지 않는다 (fail-closed)', async () => {
    const env = await makeEnv([], { daily_budget_microcents: 1e12, budgetBinding: false });
    const sent = stubUpstream(okJson(USAGE));
    const res = await app.request('/v1/chat/completions', openaiReq(msg), env);
    expect(res.status).toBe(503);
    expect((await res.json<any>()).error.type).toBe('budget_unavailable');
    expect(sent.length).toBe(0);

    // 예산이 없는 키는 바인딩 없이도 동작
    const free = await makeEnv([], { budgetBinding: false });
    stubUpstream(okJson(USAGE));
    expect((await app.request('/v1/chat/completions', openaiReq(msg), free)).status).toBe(200);
  });

  it('예산이 없는 키는 카운터를 쓰지 않는다', async () => {
    const env = await makeEnv();
    stubUpstream(okJson(USAGE));
    await app.request('/v1/chat/completions', openaiReq(msg), env);
    expect((env.BUDGET as unknown as MemoryBudgetNamespace).fetchCount).toBe(0);
  });

  it('Anthropic 스트림 패스스루: 바이트는 그대로, usage(캐시 토큰 포함)로 정산한다', async () => {
    const env: Env = await makeEnv([['kp_anth', 'user-anth', 'anthropic']], { daily_budget_microcents: 1e12 });
    const upstreamSse = [
      'event: message_start',
      `data: ${JSON.stringify({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 1 } } })}`,
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"안녕"}}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":200}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
      '',
    ].join('\n');
    stubUpstream(() => upstreamSse);
    const exec = fakeExecCtx();
    const res = await app.request(
      '/v1/messages',
      anthropicReq({ stream: true, messages: [{ role: 'user', content: '날씨 알려줘' }] }),
      env,
      exec.ctx as any,
    );
    expect(res.headers.get('x-krpii-downgraded')).toBeNull();
    expect(await res.text()).toBe(upstreamSse);
    await exec.settle();
    // 입력 100+900, 출력 200, 기본 단가
    expect(await getBudgetState(env, 'kp_anth')).toMatchObject({ spent: 1000 * 15 * 100 + 200 * 75 * 100, reserved: 0 });
  });

  it('OpenAI 스트림 + 예산: include_usage를 켜서 마지막 usage 청크로 정산한다', async () => {
    const env = await makeEnv([], { daily_budget_microcents: 1e12 });
    const sent = stubUpstream(
      () =>
        'data: {"id":"c","choices":[{"index":0,"delta":{"content":"네"}}]}\n\n' +
        'data: {"id":"c","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":20}}\n\n' +
        'data: [DONE]\n\n',
    );
    const exec = fakeExecCtx();
    const res = await app.request(
      '/v1/chat/completions',
      openaiReq({ stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      env,
      exec.ctx as any,
    );
    await res.text();
    await exec.settle();
    expect(sent[0].stream_options).toEqual({ include_usage: true });
    expect(await getBudgetState(env, 'kp_victim')).toMatchObject({ spent: 10 * 15 * 100 + 20 * 75 * 100, reserved: 0 });
  });

  it('예산이 없는 키의 스트림 요청은 본문을 바꾸지 않는다', async () => {
    const env = await makeEnv();
    const sent = stubUpstream(() => 'data: [DONE]\n\n');
    const res = await app.request('/v1/chat/completions', openaiReq({ stream: true, messages: [{ role: 'user', content: 'hi' }] }), env);
    await res.text();
    expect(sent[0].stream_options).toBeUndefined();
    expect(sent[0].max_completion_tokens).toBeUndefined();
  });
});

describe('BudgetCounter (Durable Object)', () => {
  const counter = () =>
    new BudgetCounter({ storage: { get: async () => undefined, put: async () => {} }, blockConcurrencyWhile: (fn) => fn() });

  it('사용액 + 예약 + 이번 금액이 한도를 넘으면 거절한다', () => {
    const c = counter();
    expect(c.apply({ op: 'reserve', day: '2026-12-25', amount: 60, limit: 100 })).toMatchObject({ ok: true, reserved: 60 });
    expect(c.apply({ op: 'reserve', day: '2026-12-25', amount: 41, limit: 100 })).toMatchObject({ ok: false, reserved: 60 });
    expect(c.apply({ op: 'settle', day: '2026-12-25', reserved: 60, actual: 30 })).toMatchObject({ spent: 30, reserved: 0 });
    expect(c.apply({ op: 'reserve', day: '2026-12-25', amount: 70, limit: 100 })).toMatchObject({ ok: true });
  });

  it('날짜가 바뀌면 사용액과 예약을 0으로 시작하고, 전날 예약의 정산은 실제 비용만 더한다', () => {
    const c = counter();
    c.apply({ op: 'reserve', day: '2026-12-24', amount: 90, limit: 100 });
    expect(c.apply({ op: 'reserve', day: '2026-12-25', amount: 90, limit: 100 })).toMatchObject({ ok: true, day: '2026-12-25', reserved: 90 });
    expect(c.apply({ op: 'settle', day: '2026-12-24', reserved: 90, actual: 5 })).toMatchObject({ spent: 5, reserved: 90 });
  });

  it('잘못된 값은 거절한다', () => {
    const c = counter();
    expect(c.apply({ op: 'reserve', day: '2026-12-25', amount: -1, limit: 100 })).toBeNull();
    expect(c.apply({ op: 'reserve', day: '', amount: 1, limit: 100 } as any)).toBeNull();
  });
});
