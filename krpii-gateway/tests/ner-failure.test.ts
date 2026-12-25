/**
 * NER 서버 장애 시 동작 (balanced 모드).
 *
 * 이전에는 NER이 실패하면 Stage 1 결과만으로 진행해서(부분 fail-open) 이름·주소가 가려지지 않은 채
 * 업스트림으로 갔다. 지금은 기본이 fail-closed(503, 업스트림 호출 없음)이고,
 * 가상키에 ner_fail_open=true를 둔 경우에만 예전처럼 진행한다.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import app from '../src/app';
import type { Env } from '../src/types';
import { makeEnv } from './helpers/env';
import { initStage1ForTests } from './helpers/wasm';

const RRN = '800101-1000008';
const NAME = '홍길동';
const PROMPT = `환자 ${NAME}, 주민번호 ${RRN} 진료 요약해줘`;

beforeAll(async () => {
  await initStage1ForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type NerBehavior = 'down' | 'http500' | 'ok';

/** NER 서버와 업스트림을 함께 흉내 낸다. 업스트림이 받은 본문을 기록한다 */
function stubNetwork(ner: NerBehavior) {
  const upstream: any[] = [];
  let nerCalls = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (String(url).startsWith('http://ner.invalid')) {
      nerCalls++;
      if (ner === 'down') throw new TypeError('fetch failed');
      if (ner === 'http500') return new Response('{"detail":"model error"}', { status: 500 });
      const { text } = JSON.parse(init.body as string);
      const i = text.indexOf(NAME);
      return Response.json({
        matches: i < 0 ? [] : [{ entity_type: 'PERSON', start: i, end: i + NAME.length, matched_text: NAME, confidence: 0.9 }],
      });
    }
    const body = JSON.parse(init.body as string);
    upstream.push(body);
    return Response.json(
      String(url).includes('anthropic')
        ? { id: 'm', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }
        : { id: 'c', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] },
    );
  });
  return { upstream, nerCalls: () => nerCalls };
}

const openaiReq = (key = 'kp_victim') => ({
  method: 'POST',
  headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ model: 'gpt-test', messages: [{ role: 'user', content: PROMPT }] }),
});

describe('NER 장애: 기본은 fail-closed', () => {
  for (const behavior of ['down', 'http500'] as const) {
    it(`NER ${behavior === 'down' ? '연결 실패' : '500 응답'} → 503 ner_unavailable, 업스트림 호출 없음`, async () => {
      const env = await makeEnv([], { detection_mode: 'balanced' });
      const net = stubNetwork(behavior);
      const res = await app.request('/v1/chat/completions', openaiReq(), env);
      expect(res.status).toBe(503);
      expect((await res.json<any>()).error.type).toBe('ner_unavailable');
      expect(net.nerCalls()).toBe(1);
      expect(net.upstream).toHaveLength(0);
    });
  }

  it('NER_SERVICE_URL이 설정되지 않은 balanced 키도 503 (설정 누락을 조용히 넘기지 않는다)', async () => {
    const env: Env = { ...(await makeEnv([], { detection_mode: 'balanced' })), NER_SERVICE_URL: undefined };
    const net = stubNetwork('ok');
    const res = await app.request('/v1/chat/completions', openaiReq(), env);
    expect(res.status).toBe(503);
    expect(net.upstream).toHaveLength(0);
  });

  it('Anthropic 경로도 같다', async () => {
    const env = await makeEnv([['kp_anth', 'user-anth', 'anthropic']], { detection_mode: 'balanced' });
    const net = stubNetwork('down');
    const res = await app.request(
      '/v1/messages',
      {
        method: 'POST',
        headers: { 'x-api-key': 'kp_anth', 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: 'claude-test', max_tokens: 100, messages: [{ role: 'user', content: PROMPT }] }),
      },
      env,
    );
    expect(res.status).toBe(503);
    expect(net.upstream).toHaveLength(0);
  });

  it('NER이 정상이면 이름까지 가려서 보낸다', async () => {
    const env = await makeEnv([], { detection_mode: 'balanced' });
    const net = stubNetwork('ok');
    const res = await app.request('/v1/chat/completions', openaiReq(), env);
    expect(res.status).toBe(200);
    const out = JSON.stringify(net.upstream[0]);
    expect(out).not.toContain(RRN);
    expect(out).not.toContain(NAME);
  });
});

describe('NER 장애: ner_fail_open을 켠 키와 fast 키', () => {
  it('ner_fail_open=true → Stage 1 결과로 진행 (번호는 가려지고 이름은 남는다)', async () => {
    const env = await makeEnv([], { detection_mode: 'balanced', ner_fail_open: true });
    const net = stubNetwork('down');
    const res = await app.request('/v1/chat/completions', openaiReq(), env);
    expect(res.status).toBe(200);
    const out = JSON.stringify(net.upstream[0]);
    expect(out).not.toContain(RRN);
    expect(out).toContain(NAME);
  });

  it('fast 모드는 NER을 부르지 않으므로 NER 장애와 무관하다', async () => {
    const env = await makeEnv();
    const net = stubNetwork('down');
    const res = await app.request('/v1/chat/completions', openaiReq(), env);
    expect(res.status).toBe(200);
    expect(net.nerCalls()).toBe(0);
  });
});
