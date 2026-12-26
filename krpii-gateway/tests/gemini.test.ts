/** Gemini 업스트림: OpenAI 형식 요청을 Google의 OpenAI 호환 API로 보낸다. */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import app from '../src/app';
import { getBudgetState } from '../src/lib/budget';
import { makeEnv } from './helpers/env';
import { initStage1ForTests } from './helpers/wasm';

const BASE = 'https://generativelanguage.googleapis.com/v1beta/openai';
const RRN = '800101-1000008';

beforeAll(async () => {
  await initStage1ForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

interface Call {
  url: string;
  headers: Record<string, string>;
  body: any;
}

function stubUpstream(reply: (sent: any) => unknown): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ url, headers: init.headers as Record<string, string>, body });
    const r = reply(body);
    return typeof r === 'string'
      ? new Response(r, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      : new Response(JSON.stringify(r), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  return calls;
}

const env = (budget: number | null = null) =>
  makeEnv(
    [
      ['kp_gem', 'user-gem', 'gemini'],
      ['kp_anth', 'user-anth', 'anthropic'],
    ],
    { daily_budget_microcents: budget },
  );

const req = (body: object, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { Authorization: 'Bearer kp_gem', 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify({ model: 'gemini-test', ...body }),
});

const echo = (sent: any) => ({
  choices: [{ index: 0, message: { role: 'assistant', content: sent.messages.at(-1).content }, finish_reason: 'stop' }],
  // 사고 토큰 300은 total_tokens에만 들어 있다
  usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 420 },
});
const SPENT = 100 * 15 * 100 + 320 * 75 * 100; // 기본 단가

describe('Gemini 업스트림', () => {
  it('실제 Gemini 키로 Google에 보내고, PII는 가렸다가 응답에서 복원한다', async () => {
    const calls = stubUpstream(echo);
    const res = await app.request(
      '/v1/chat/completions',
      req({ messages: [{ role: 'user', content: `환자 ${RRN}` }] }, { 'OpenAI-Organization': 'org-1', 'OpenAI-Project': 'p-1' }),
      await env(),
    );
    expect(res.status).toBe(200);
    expect(calls[0].url).toBe(`${BASE}/chat/completions`);
    expect(calls[0].headers.Authorization).toBe('Bearer sk-real-user-gem');
    expect(Object.keys(calls[0].headers).some((h) => h.toLowerCase().startsWith('openai-'))).toBe(false);
    expect(calls[0].body.messages[0].content).toBe('환자 ${RRN_001}');
    expect((await res.json<any>()).choices[0].message.content).toBe(`환자 ${RRN}`);
  });

  it('total_tokens에만 있는 사고 토큰도 출력 비용으로 정산한다 (비스트리밍·스트리밍)', async () => {
    const messages = [{ role: 'user', content: 'hi' }];
    const e1 = await env(1e12);
    stubUpstream(echo);
    await app.request('/v1/chat/completions', req({ messages }), e1);
    expect(await getBudgetState(e1, 'kp_gem')).toMatchObject({ spent: SPENT, reserved: 0 });

    const e2 = await env(1e12);
    const calls = stubUpstream(
      () => `data: ${JSON.stringify({ choices: [], usage: echo({ messages }).usage })}\n\ndata: [DONE]\n\n`,
    );
    const res = await app.request('/v1/chat/completions', req({ stream: true, messages }), e2);
    await res.text();
    await vi.waitFor(async () =>
      expect(await getBudgetState(e2, 'kp_gem')).toMatchObject({ spent: SPENT, reserved: 0 }),
    );
    expect(calls[0].body.stream_options).toEqual({ include_usage: true });
  });

  it('thought_signature는 바꾸지 않고, 같은 자리의 다른 값과 서명 모양이 아닌 값은 검사한다', async () => {
    const signature = 'Cg4532015112830366+/AbC==';
    const calls = stubUpstream(echo);
    const toolCall = (google: object) => ({
      id: 'call_1',
      type: 'function',
      function: { name: 'lookup', arguments: JSON.stringify({ rrn: RRN }) },
      extra_content: { google },
    });
    const res = await app.request(
      '/v1/chat/completions',
      req({
        messages: [
          { role: 'assistant', tool_calls: [toolCall({ thought_signature: signature, note: RRN })] },
          { role: 'assistant', tool_calls: [toolCall({ thought_signature: `주민번호 ${RRN}` })] },
          { role: 'assistant', tool_calls: [toolCall({ thought_signature: '4532015112830366' })] },
          { role: 'user', content: '계속' },
        ],
      }),
      await env(),
    );
    const [first, second, third] = calls[0].body.messages.slice(0, 3).map((m: any) => m.tool_calls[0]);
    expect(first.extra_content.google).toEqual({ thought_signature: signature, note: '${RRN_001}' });
    expect(first.function.arguments).toBe('{"rrn":"${RRN_001}"}');
    expect(second.extra_content.google.thought_signature).toBe('주민번호 ${RRN_001}');
    expect(third.extra_content.google.thought_signature).not.toContain('4532015112830366');
    expect(res.headers.get('x-krpii-unscanned')).toBe('thought_signature');
  });

  it('/v1/models는 가상키의 제공자에게만 묻고, Anthropic 키는 어디에도 보내지 않는다', async () => {
    const calls = stubUpstream(() => ({ data: [] }));
    const e = await env();
    const get = (key: string) => app.request('/v1/models', { headers: { Authorization: `Bearer ${key}` } }, e);
    expect((await get('kp_gem')).status).toBe(200);
    expect((await get('kp_victim')).status).toBe(200);
    expect(calls.map((c) => c.url)).toEqual([`${BASE}/models`, 'https://api.openai.com/v1/models']);
    expect((await get('kp_anth')).status).toBe(400);
    expect(calls.length).toBe(2);
  });

  it('Anthropic 경로에서는 쓸 수 없다', async () => {
    const calls = stubUpstream(echo);
    const res = await app.request('/v1/messages', req({ max_tokens: 10, messages: [] }), await env());
    expect(res.status).toBe(400);
    expect(calls.length).toBe(0);
  });
});
