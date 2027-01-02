/** 팀 정책: 유형 × 동작 × 요청 형식의 모든 조합. 정책과 다르게 처리된 요청이 하나도 없어야 한다. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import app from '../src/app';
import { mergeMatches } from '../src/lib/detection';
import type { AuditEvent, Env, PiiMatch, Policy, PolicyAction, Upstream } from '../src/types';
import { makeEnv } from './helpers/env';
import { initStage1ForTests } from './helpers/wasm';

beforeAll(initStage1ForTests);
afterEach(() => vi.unstubAllGlobals());

/** 유형별 예: [문장, 그 안의 값]. 번호류는 실제 탐지기가 찾고, 나머지는 아래 가짜 NER 서버가 찾는다 */
const SAMPLES: Record<string, [string, string]> = {
  RRN: ['주민번호 800101-1000008 확인', '800101-1000008'],
  ARN: ['외국인등록번호 900101-5000003 확인', '900101-5000003'],
  DRIVER_LICENSE: ['운전면허 11-22-333333-44 확인', '11-22-333333-44'],
  BRN: ['사업자번호 220-81-83676 확인', '220-81-83676'],
  CRN: ['법인등록번호 110111-0000010 확인', '110111-0000010'],
  PASSPORT: ['여권번호 M12345678 확인', 'M12345678'],
  PHONE_MOBILE: ['연락처 010-1234-5678 확인', '010-1234-5678'],
  PHONE_LANDLINE: ['전화 02-1234-5678 확인', '02-1234-5678'],
  CREDIT_CARD: ['카드 4532-0151-1283-0366 확인', '4532-0151-1283-0366'],
  BANK_ACCOUNT: ['국민은행 계좌번호 123456-12-123456 확인', '123456-12-123456'],
  EMAIL: ['메일 hong@example.com 확인', 'hong@example.com'],
  IPV4: ['서버 192.168.10.25 확인', '192.168.10.25'],
  HEALTH_INSURANCE: ['건강보험증번호 12345678901 확인', '12345678901'],
  PERSON: ['담당 반석태 확인', '반석태'],
  ADDRESS: ['배송 새솔길 일칠오 확인', '새솔길 일칠오'],
  ORGANIZATION: ['소속 가나병원 확인', '가나병원'],
  PATIENT_ID: ['환자 가가가가 확인', '가가가가'],
  PRESCRIPTION_ID: ['처방 나나나나 확인', '나나나나'],
  CLINICAL_TRIAL_ID: ['시험 다다다다 확인', '다다다다'],
  LOAN_NUMBER: ['대출 라라라라 확인', '라라라라'],
  CRYPTO_WALLET: ['지갑 마마마마 확인', '마마마마'],
  DIAGNOSIS_CODE: ['진단 바바바바 확인', '바바바바'],
};
const NER_TYPES = Object.keys(SAMPLES).slice(Object.keys(SAMPLES).indexOf('PERSON'));

const PROVIDERS: Array<[Upstream, string]> = [
  ['openai', '/v1/chat/completions'],
  ['gemini', '/v1/chat/completions'],
  ['anthropic', '/v1/messages'],
];
/** 값이 들어가는 자리 */
const PLACES: Record<string, (text: string, up: Upstream) => object> = {
  message: (text) => ({ messages: [{ role: 'user', content: text }] }),
  tool_result: (text, up) =>
    up === 'anthropic'
      ? { messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: text }] }] }
      : { messages: [{ role: 'tool', tool_call_id: 't', content: text }] },
  tool_args: (text, up) =>
    up === 'anthropic'
      ? { messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'f', input: { q: text } }] }] }
      : { messages: [{ role: 'assistant', tool_calls: [{ id: 't', type: 'function', function: { name: 'f', arguments: JSON.stringify({ q: text }) } }] }] },
};

async function gateway(policy: Policy | undefined, upstream: Upstream, mode: 'fast' | 'balanced' = 'balanced') {
  const events: AuditEvent[] = [];
  const env: Env = {
    ...(await makeEnv()),
    NER_SERVICE_URL: 'http://ner.test',
    keys: {
      find: async () => ({
        id: 'vk_t', user_id: 'team', upstream, detection_mode: mode, block_on_pii: false, policy,
        daily_budget_microcents: null, status: 'active',
      }),
    },
    upstreamKeys: { get: async () => 'sk' },
    audit: { write: async (e) => void events.push(e) },
  };
  const sent: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    if (String(url).startsWith('http://ner.test')) {
      const matches = NER_TYPES.flatMap((type) => {
        const start = body.text.indexOf(SAMPLES[type][1]);
        const value = SAMPLES[type][1];
        return start < 0 ? [] : [{ entity_type: type, start, end: start + value.length, matched_text: value, confidence: 0.9 }];
      });
      return Response.json({ matches });
    }
    sent.push(init.body as string);
    if (body.stream) return new Response('data: {"choices":[]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    const echo = JSON.stringify(body.messages);
    return Response.json(upstream === 'anthropic'
      ? { id: 'm', type: 'message', role: 'assistant', content: [{ type: 'text', text: echo }], usage: {} }
      : { id: 'c', choices: [{ index: 0, message: { role: 'assistant', content: echo }, finish_reason: 'stop' }] });
  });
  const ask = (path: string, body: object) =>
    app.request(path, {
      method: 'POST',
      headers: { Authorization: 'Bearer kp_x', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', max_tokens: 10, ...body }),
    }, env);
  return { ask, sent, events };
}

describe('유형 × 동작 × 제공자 × 자리 × 스트리밍', () => {
  it.each(Object.keys(SAMPLES))('%s', async (type) => {
    const [text, value] = SAMPLES[type];
    let checked = 0;
    for (const action of ['allow', 'mask', 'block', undefined] as Array<PolicyAction | undefined>) {
      for (const [upstream, path] of PROVIDERS) {
        for (const [place, build] of Object.entries(PLACES)) {
          for (const stream of [false, true]) {
            const label = `${type} ${action} ${upstream} ${place} stream=${stream}`;
            const { ask, sent, events } = await gateway(action ? { [type]: action } : {}, upstream);
            const res = await ask(path, { ...build(text, upstream), ...(stream ? { stream } : {}) });
            const out = await res.text();
            checked++;
            expect(events.map((e) => e.pii_summary.map((s) => [s.type, s.count])), label).toEqual([[[type, 1]]]);
            if (action === 'block') {
              expect(res.status, label).toBe(403);
              expect(sent, label).toEqual([]);
              expect(JSON.parse(out).error.pii_types, label).toEqual([type]);
              expect(out, label).not.toContain(value);
              expect(events[0].blocked_reason, label).toBe('policy_block');
              continue;
            }
            expect(res.status, label).toBe(200);
            expect(sent, label).toHaveLength(1);
            if (action === 'allow') {
              expect(sent[0], label).toContain(value);
              expect(JSON.parse(sent[0]).stream ?? false, label).toBe(stream); // 가린 것이 없으면 스트리밍 그대로
              expect(res.headers.get('x-krpii-downgraded'), label).toBeNull();
            } else {
              expect(sent[0], label).not.toContain(value);
              expect(sent[0], label).toContain(`\${${type}_001}`);
              expect(out, label).toContain(value); // 복원
            }
          }
        }
      }
    }
    expect(checked).toBe(4 * 3 * 3 * 2);
  });
});

describe('여러 유형이 섞인 요청', () => {
  const all = Object.keys(SAMPLES).map((t) => SAMPLES[t][0]).join('\n');
  const msg = { messages: [{ role: 'user', content: all }] };

  it('하나라도 차단이면 요청 전체를 막고, 차단한 유형만 알려준다', async () => {
    const { ask, sent } = await gateway({ RRN: 'block', EMAIL: 'allow' }, 'openai');
    const res = await ask('/v1/chat/completions', msg);
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).error.pii_types).toEqual(['RRN']);
    expect(sent).toEqual([]);
  });

  it('허용한 유형만 그대로 나가고 나머지는 가린다', async () => {
    const { ask, sent } = await gateway({ EMAIL: 'allow', PERSON: 'allow' }, 'openai');
    await ask('/v1/chat/completions', msg);
    for (const [type, [, value]] of Object.entries(SAMPLES)) {
      if (type === 'EMAIL' || type === 'PERSON') expect(sent[0]).toContain(value);
      else expect(sent[0], type).not.toContain(value);
    }
  });

  it('겹치면 신뢰도와 상관없이 강한 쪽을 남긴다', () => {
    const m = (entity_type: string, start: number, end: number, confidence: number): PiiMatch =>
      ({ entity_type, start, end, confidence, matched_text: 'x', source: 'regex' });
    const types = (ms: PiiMatch[], p?: Policy) => mergeMatches(ms, p).map((x) => x.entity_type);
    const pair = [m('A', 0, 5, 0.9), m('B', 2, 8, 0.5)];
    expect(types(pair)).toEqual(['A']);
    expect(types(pair, { A: 'allow' })).toEqual(['B']);
    expect(types(pair, { B: 'block' })).toEqual(['B']);
    expect(types([m('A', 0, 5, 0.9), m('B', 0, 5, 0.5)], { A: 'allow' })).toEqual(['B']);
  });

  it('정책 이름이 객체 기본 속성과 같아도 마스킹한다', async () => {
    const { ask, sent } = await gateway(JSON.parse('{"__proto__":"allow","constructor":"allow"}'), 'openai', 'fast');
    await ask('/v1/chat/completions', { messages: [{ role: 'user', content: SAMPLES.RRN[0] }] });
    expect(sent[0]).not.toContain(SAMPLES.RRN[1]);
  });
});
