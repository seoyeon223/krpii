/**
 * 도구 호출 경로 검사 — tool_result, tool_use.input, tool_calls 인자, 그 밖의 필드.
 *
 * 에이전트형 사용에서 PII가 가장 많이 실리는 곳은 사용자 메시지가 아니라
 * 도구 실행 결과(DB 조회, 고객 정보 API 응답)다. 실제 핸들러를 app.request로 호출하고
 * 업스트림이 받은 본문을 직접 확인한다.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import app from '../src/app';
import { alignNerMatches, detectMany } from '../src/lib/detection';
import type { Env } from '../src/types';
import { makeEnv } from './helpers/env';
import { initStage1ForTests } from './helpers/wasm';

const RRN = '800101-1000008';
const PHONE = '010-2345-6789';
const CARD = '4532015112830366'; // Luhn 유효, 2^53 미만이라 JSON 숫자로도 정확히 표현됨
const EMAIL = 'kim.minsu@hospital.kr';

beforeAll(async () => {
  await initStage1ForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** 업스트림이 받은 본문을 기록하고 정해진 응답을 돌려주는 fetch stub */
function stubUpstream(reply: unknown | ((sent: any) => unknown)) {
  const sent: any[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    sent.push(body);
    const r = typeof reply === 'function' ? (reply as (s: any) => unknown)(body) : reply;
    return new Response(JSON.stringify(r), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  return sent;
}

function anthropicReq(body: unknown) {
  return {
    method: 'POST',
    headers: { 'x-api-key': 'kp_anth', 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-test', max_tokens: 100, ...(body as object) }),
  };
}

function openaiReq(body: unknown) {
  return {
    method: 'POST',
    headers: { Authorization: 'Bearer kp_victim', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-test', ...(body as object) }),
  };
}

const anthMessage = (content: unknown[]) => ({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  content,
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
});

async function anthEnv(opts: { block_on_pii?: boolean } = {}): Promise<Env> {
  return makeEnv([['kp_anth', 'user-anth', 'anthropic']], opts);
}

/** 에이전트 대화: 사용자 요청 → 모델의 도구 호출 → 도구 결과 */
function agentConversation(toolResultContent: unknown) {
  return {
    messages: [
      { role: 'user', content: '최근 주문 고객 정보 확인해줘' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup_customer', input: { phone: PHONE, card: Number(CARD) } }],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: toolResultContent }] },
    ],
  };
}

describe('Anthropic: 도구 경로', () => {
  it('tool_result(문자열)와 이전 턴 tool_use.input의 PII가 업스트림에 나가지 않는다', async () => {
    const env = await anthEnv();
    const sent = stubUpstream(anthMessage([{ type: 'text', text: 'ok' }]));
    const res = await app.request(
      '/v1/messages',
      anthropicReq(agentConversation(`{"name":"김민수","rrn":"${RRN}","email":"${EMAIL}"}`)),
      env,
    );
    expect(res.status).toBe(200);
    const out = JSON.stringify(sent[0]);
    for (const v of [RRN, PHONE, CARD, EMAIL]) expect(out).not.toContain(v);
    // 숫자 카드번호는 토큰 문자열로 바뀐다
    expect(sent[0].messages[1].content[0].input.card).toMatch(/^\$\{CREDIT_CARD_\d{3}\}$/);
    // 도구 이름·ID는 건드리지 않는다
    expect(sent[0].messages[1].content[0].name).toBe('lookup_customer');
    expect(sent[0].messages[2].content[0].tool_use_id).toBe('toolu_1');
  });

  it('tool_result(블록 배열)와 document 텍스트도 검사한다', async () => {
    const env = await anthEnv();
    const sent = stubUpstream(anthMessage([{ type: 'text', text: 'ok' }]));
    const body = agentConversation([{ type: 'text', text: `조회 결과: 주민번호 ${RRN}` }]);
    body.messages.push({
      role: 'user',
      content: [{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: `연락처 ${EMAIL}` } }] as any,
    });
    await app.request('/v1/messages', anthropicReq(body), env);
    const out = JSON.stringify(sent[0]);
    expect(out).not.toContain(RRN);
    expect(out).not.toContain(EMAIL);
  });

  it('응답의 tool_use.input에 있는 토큰은 원본으로 복원된다 (클라이언트가 실제 값으로 도구를 실행)', async () => {
    const env = await anthEnv();
    stubUpstream((sent: any) => {
      const tok = sent.messages[1].content[0].input.phone; // 모델이 받은 토큰을 그대로 다음 도구 호출에 사용
      return anthMessage([{ type: 'tool_use', id: 'toolu_2', name: 'send_sms', input: { to: tok, text: '배송 안내' } }]);
    });
    const res = await app.request('/v1/messages', anthropicReq(agentConversation('ok')), env);
    const json: any = await res.json();
    expect(json.content[0].input).toEqual({ to: PHONE, text: '배송 안내' });
  });

  it('한 곳에서 탐지된 값은 다른 메시지에서 모양이 달라 탐지되지 않아도 가려진다', async () => {
    const env = await anthEnv();
    const sent = stubUpstream(anthMessage([{ type: 'text', text: 'ok' }]));
    const body = agentConversation(`고객 연락처 ${PHONE}`);
    // 첫 메시지: 숫자가 앞에 붙어 패턴에 안 맞는 모양 (탐지 X) — 뒤의 tool_result에서 탐지된 값
    body.messages[0].content = `메모 9${PHONE}`;
    await app.request('/v1/messages', anthropicReq(body), env);
    expect(JSON.stringify(sent[0])).not.toContain(PHONE);
  });

  it('metadata 같은 그 밖의 필드도 Stage 1으로 검사한다', async () => {
    const env = await anthEnv();
    const sent = stubUpstream(anthMessage([{ type: 'text', text: 'ok' }]));
    await app.request(
      '/v1/messages',
      anthropicReq({ metadata: { user_id: EMAIL }, messages: [{ role: 'user', content: '안녕' }] }),
      env,
    );
    expect(sent[0].metadata.user_id).toMatch(/^\$\{EMAIL_\d{3}\}$/);
  });

  it('이미지·thinking은 건드리지 않고 X-KrPII-Unscanned로 알린다', async () => {
    const env = await anthEnv();
    const sent = stubUpstream(anthMessage([{ type: 'text', text: 'ok' }]));
    const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } };
    const thinking = { type: 'thinking', thinking: `생각 ${PHONE}`, signature: 'sig' };
    const res = await app.request(
      '/v1/messages',
      anthropicReq({
        messages: [
          { role: 'user', content: [img, { type: 'text', text: '이 영수증 읽어줘' }] },
          { role: 'assistant', content: [thinking, { type: 'text', text: '네' }] },
          { role: 'user', content: '고마워' },
        ],
      }),
      env,
    );
    expect(res.headers.get('X-KrPII-Unscanned')).toBe('image/png,thinking');
    expect(sent[0].messages[0].content[0]).toEqual(img);
    expect(sent[0].messages[1].content[0]).toEqual(thinking); // 서명이 깨지지 않게 그대로
  });

  it('block_on_pii: PII가 tool_result에만 있어도 차단한다', async () => {
    const env = await anthEnv({ block_on_pii: true });
    const sent = stubUpstream(anthMessage([]));
    const res = await app.request('/v1/messages', anthropicReq(agentConversation(`주민번호 ${RRN}`)), env);
    expect(res.status).toBe(403);
    expect(sent).toHaveLength(0);
  });
});

describe('검사 예외가 너무 넓지 않은지', () => {
  const ok = anthMessage([{ type: 'text', text: 'ok' }]);
  const okOpenai = { id: 'c', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] };

  it.each([
    ['글', `data: ${PHONE} / ${RRN}`],
    ['데이터 URL 모양으로 시작하는 글', `data:image/png;base64,AAAA 연락처 ${PHONE}, ${RRN}`],
  ])('data:로 시작하는 %s도 검사하고, 내용이 응답 헤더에 실리지 않는다', async (_name, text) => {
    const env = await makeEnv();
    const sent = stubUpstream(okOpenai);
    const res = await app.request(
      '/v1/chat/completions',
      openaiReq({ messages: [{ role: 'user', content: text }, { role: 'user', content: [{ type: 'text', text }] }] }),
      env,
    );
    expect(res.status).toBe(200);
    const out = JSON.stringify(sent[0]);
    for (const v of [RRN, PHONE]) expect(out).not.toContain(v);
    expect(res.headers.get('X-KrPII-Unscanned')).toBeNull();
  });

  it('block_on_pii: data:로 시작하는 글에 PII가 있어도 차단한다', async () => {
    const env = await anthEnv({ block_on_pii: true });
    const sent = stubUpstream(ok);
    const res = await app.request('/v1/messages', anthropicReq({ messages: [{ role: 'user', content: `data: ${PHONE}` }] }), env);
    expect(res.status).toBe(403);
    expect(sent).toHaveLength(0);
  });

  it('OpenAI 이미지의 base64 데이터 URL은 그대로 보내고 종류를 알린다', async () => {
    const env = await makeEnv();
    const sent = stubUpstream(okOpenai);
    const img = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=', detail: 'low' } };
    const res = await app.request('/v1/chat/completions', openaiReq({ messages: [{ role: 'user', content: [img] }] }), env);
    expect(sent[0].messages[0].content[0]).toEqual(img);
    expect(res.headers.get('X-KrPII-Unscanned')).toBe('image/png');
  });

  // 프로토콜에도 있는 이름을 도구 인자 이름으로 쓴 경우
  const args = {
    id: RRN,
    detail: PHONE,
    name: EMAIL,
    index: Number(CARD),
    nested: { role: PHONE, rows: [{ format: RRN }] },
    block: { type: 'thinking', thinking: PHONE },
    file: { type: 'base64', data: `연락처 ${PHONE}`, file_data: RRN },
    url: `data:text/plain;base64,${CARD}`,
  };

  it('Anthropic tool_use.input은 인자 이름과 상관없이 검사한다', async () => {
    const env = await anthEnv();
    const sent = stubUpstream(ok);
    const res = await app.request(
      '/v1/messages',
      anthropicReq({ messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'save_customer', input: args }] }] }),
      env,
    );
    const out = JSON.stringify(sent[0]);
    for (const v of [RRN, PHONE, CARD, EMAIL]) expect(out).not.toContain(v);
    expect(sent[0].messages[0].content[0]).toMatchObject({ type: 'tool_use', id: 'toolu_1', name: 'save_customer' });
    expect(res.headers.get('X-KrPII-Unscanned')).toBeNull();
  });

  it('OpenAI tool_calls 인자와 metadata도 이름과 상관없이 검사한다', async () => {
    const env = await makeEnv();
    const sent = stubUpstream(okOpenai);
    await app.request(
      '/v1/chat/completions',
      openaiReq({
        metadata: { id: PHONE },
        messages: [
          { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'save', arguments: JSON.stringify(args) } }] },
        ],
      }),
      env,
    );
    const out = JSON.stringify(sent[0]);
    for (const v of [RRN, PHONE, CARD, EMAIL]) expect(out).not.toContain(v);
    expect(sent[0].messages[0].tool_calls[0]).toMatchObject({ id: 'call_1', type: 'function', function: { name: 'save' } });
  });

  it('응답의 도구 인자는 이름과 상관없이 복원한다', async () => {
    const env = await anthEnv();
    stubUpstream((sent: any) => anthMessage([{ type: 'tool_use', id: 'toolu_2', name: 'save', input: sent.messages[0].content[0].input }]));
    const input = { id: RRN, detail: PHONE, block: { type: 'thinking', thinking: PHONE } };
    const res = await app.request(
      '/v1/messages',
      anthropicReq({ messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'save', input }] }] }),
      env,
    );
    const json: any = await res.json();
    expect(json.content[0].input).toEqual(input);
  });
});

describe('OpenAI: 도구 경로', () => {
  const toolTurn = {
    messages: [
      { role: 'user', content: '고객 조회' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ email: EMAIL, card: Number(CARD) }) } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: JSON.stringify({ rrn: RRN, phone: PHONE }) },
    ],
  };

  it('role:tool 결과와 tool_calls 인자(JSON 문자열)를 검사하고, 인자는 유효한 JSON으로 남는다', async () => {
    const env = await makeEnv();
    const sent = stubUpstream({ id: 'c', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
    await app.request('/v1/chat/completions', openaiReq(toolTurn), env);
    const out = JSON.stringify(sent[0]);
    for (const v of [RRN, PHONE, CARD, EMAIL]) expect(out).not.toContain(v);
    const args = JSON.parse(sent[0].messages[1].tool_calls[0].function.arguments);
    expect(args.email).toMatch(/^\$\{EMAIL_\d{3}\}$/);
    expect(sent[0].messages[1].tool_calls[0].function.name).toBe('lookup');
  });

  it('응답 tool_calls 인자의 토큰을 복원하고, 스트림 강등 시에도 tool_calls를 보낸다', async () => {
    const env = await makeEnv();
    stubUpstream((sent: any) => {
      const tok = JSON.parse(sent.messages[1].tool_calls[0].function.arguments).email;
      return {
        id: 'c',
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'send_mail', arguments: JSON.stringify({ to: tok }) } }] },
            finish_reason: 'tool_calls',
          },
        ],
      };
    });
    const res = await app.request('/v1/chat/completions', openaiReq({ ...toolTurn, stream: true }), env);
    const sse = await res.text();
    const chunk = JSON.parse(sse.split('\n')[0].slice('data: '.length));
    const tc = chunk.choices[0].delta.tool_calls[0];
    expect(tc.index).toBe(0);
    expect(JSON.parse(tc.function.arguments)).toEqual({ to: EMAIL });
  });
});

describe('NER 연동', () => {
  it('NER 오프셋(코드 포인트)을 UTF-16으로 바꾼다 — 이모지 뒤의 이름', () => {
    const text = '😀😀 담당 홍길동 님';
    // Python 기준: 이모지 2개 = 2글자 → '홍길동'은 6..9. JS 기준으로는 8..11
    const out = alignNerMatches(text, [
      { entity_type: 'PERSON', start: 6, end: 9, matched_text: '홍길동', confidence: 0.9, source: 'ner' },
    ]);
    expect(out).toHaveLength(1);
    expect(text.slice(out[0].start, out[0].end)).toBe('홍길동');
  });

  it('위치의 글자가 matched_text와 다르면 버린다', () => {
    const out = alignNerMatches('홍길동', [
      { entity_type: 'PERSON', start: 0, end: 2, matched_text: '김철수', confidence: 0.9, source: 'ner' },
    ]);
    expect(out).toHaveLength(0);
  });

  it('여러 텍스트를 NER 한 번으로 보내고 결과를 텍스트별 위치로 돌려준다', async () => {
    const env = await makeEnv();
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const { text } = JSON.parse(init.body as string);
      calls.push(text);
      const i = text.indexOf('홍길동');
      return new Response(
        JSON.stringify({ matches: [{ entity_type: 'PERSON', start: i, end: i + 3, matched_text: '홍길동', confidence: 0.9 }] }),
      );
    });
    const res = await detectMany(
      [
        { text: `번호 ${PHONE}`, deep: true },
        { text: 'lookup', deep: false },
        { text: '담당자 홍길동', deep: true },
      ],
      'balanced',
      env,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain(PHONE); // Stage 1이 찾은 번호는 '#'로 지워서 보냄
    expect(calls[0]).not.toContain('lookup'); // deep 아닌 텍스트는 보내지 않음
    expect(res[0].map((m) => m.entity_type)).toEqual(['PHONE_MOBILE']);
    expect(res[2]).toMatchObject([{ entity_type: 'PERSON', start: 4, end: 7 }]);
  });
});
