/**
 * 내장 이름·주소 모델 (src/index.builtin-ner.ts로 배포할 때의 balanced 모드).
 * 실제 모델을 돌리므로 먼저 `npm run build:ner`가 필요하다.
 */

import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/app';
import { detectMany, detectPii } from '../src/lib/detection';
import { detectDomainPatterns } from '../src/lib/domain-rules';
import { isLikelyCommonWord, minNameMargin } from '../src/lib/name-filter';
import { outsideRedacted, registerLocalNer, type LocalNerSource } from '../src/lib/ner-local';
import { createRedactor } from '../src/ner-model/sdk.js';
import type { Env } from '../src/types';
import { makeEnv } from './helpers/env';
import { initStage1ForTests } from './helpers/wasm';

const file = (name: string) => readFileSync(new URL(`../src/ner-model/${name}`, import.meta.url));
let source: LocalNerSource;

beforeAll(async () => {
  await initStage1ForTests();
  source = {
    createRedactor,
    model: file('model.bin'),
    tokenizer: file('tokenizer.bin'),
    // workers-types는 실행 중 컴파일을 막으려고 Module 생성자를 abstract로 둔다. 테스트는 Node에서 돈다
    wasm: new (WebAssembly.Module as unknown as new (b: Uint8Array) => WebAssembly.Module)(file('engine.wasm')),
  };
});
beforeEach(() => registerLocalNer(source));
afterEach(() => vi.unstubAllGlobals());
afterAll(() => registerLocalNer(null));

const localEnv = async (extra: Partial<Env> = {}, opts: Parameters<typeof makeEnv>[1] = {}): Promise<Env> => ({
  ...(await makeEnv([], { detection_mode: 'balanced', ...opts })),
  NER_SERVICE_URL: undefined,
  ...extra,
});

/** 업스트림만 흉내 낸다. 다른 주소로 나가는 요청은 실패시킨다 */
function stubUpstream() {
  const bodies: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!String(url).startsWith('https://api.openai.com/')) throw new Error(`unexpected fetch: ${url}`);
    bodies.push(init.body as string);
    return Response.json({
      id: 'c', object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    });
  });
  return bodies;
}
const ask = (content: string) => ({
  method: 'POST',
  headers: { Authorization: 'Bearer kp_victim', 'Content-Type': 'application/json' },
  body: JSON.stringify({ model: 'gpt-test', messages: [{ role: 'user', content }] }),
});
const PROMPT = '고객 반석태님(800101-1000008)이 서울특별시 강남구 새솔길 175로 배송을 요청했습니다.';

describe('내장 모델: 게이트웨이 경로', () => {
  it('이름·주소·번호를 가려서 보내고, 업스트림 외에는 아무 데도 요청하지 않는다', async () => {
    const sent = stubUpstream();
    const res = await app.request('/v1/chat/completions', ask(PROMPT), await localEnv());
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    for (const pii of ['반석태', '800101-1000008', '새솔길 175']) expect(sent[0]).not.toContain(pii);
    expect(sent[0]).toContain('배송을 요청했습니다');
  });

  it('이름과 주소에 제로폭 문자가 끼어 있어도 가린다', async () => {
    const sent = stubUpstream();
    const z = (v: string) => [...v].join('\u200b');
    const name = z('반석태');
    const address = z('서울특별시 강남구 새솔길 175');
    await app.request('/v1/chat/completions', ask(`고객 ${name}님이 ${address}로 배송을 요청했습니다.`), await localEnv());
    const body = sent[0].replaceAll('\u200b', '');
    for (const pii of ['반석태', '새솔길']) expect(body).not.toContain(pii);
    expect(body).toContain('배송을 요청했습니다');
  });

  it('NER_SERVICE_URL이 있으면 서버를 쓴다 (서버가 죽어도 내장 모델로 바꾸지 않고 503)', async () => {
    const sent = stubUpstream();
    const res = await app.request('/v1/chat/completions', ask(PROMPT), await localEnv({ NER_SERVICE_URL: 'http://ner.invalid' }));
    expect(res.status).toBe(503);
    expect(sent).toHaveLength(0);
  });

  it('모델을 올리지 못하면 503, 다음 요청에서 다시 시도한다', async () => {
    const sent = stubUpstream();
    let broken = true;
    registerLocalNer({
      ...source,
      createRedactor: async (o) => {
        if (broken) throw new Error('load failed');
        return source.createRedactor(o);
      },
    });
    const env = await localEnv();
    expect((await app.request('/v1/chat/completions', ask(PROMPT), env)).status).toBe(503);
    expect(sent).toHaveLength(0);
    broken = false;
    expect((await app.request('/v1/chat/completions', ask(PROMPT), env)).status).toBe(200);
  });

  it('검사할 수 있는 길이를 넘으면 413, 업스트림 호출 없음', async () => {
    const sent = stubUpstream();
    const res = await app.request('/v1/chat/completions', ask(PROMPT), await localEnv({ KRPII_NER_MAX_CHARS: '20' }));
    expect(res.status).toBe(413);
    expect((await res.json<any>()).error.type).toBe('ner_input_too_long');
    expect(sent).toHaveLength(0);
  });
});

describe('내장 모델: 위치와 병합', () => {
  it('이모지 뒤에서도 위치가 밀리지 않고, 텍스트마다 따로 계산한다', async () => {
    const texts = ['😀🎉 담당자 반석태님께 전달', '도구 이름', '환자 반석태님 퇴원'];
    const found = await detectMany(texts.map((text, i) => ({ text, deep: i !== 1 })), 'balanced', await localEnv());
    expect(found[0].map((m) => texts[0].slice(m.start, m.end))).toEqual(['반석태']);
    expect(found[1]).toEqual([]);
    expect(found[2].map((m) => texts[2].slice(m.start, m.end))).toEqual(['반석태']);
  });

  it('동시에 들어온 요청도 각자 맞는 결과를 받는다', async () => {
    const env = await localEnv();
    const names = ['반석태', '김민수', '이서연', '박지훈'];
    const got = await Promise.all(names.map((n) => detectPii(`고객 ${n}님이 문의했습니다.`, 'balanced', env)));
    expect(got.map((g) => g[0]?.matched_text)).toEqual(names);
  });

  it('번호를 품은 범위는 번호 앞뒤로 나눈다 (통째로 바뀌면 나머지가 샌다)', () => {
    const pieces = (t: string) => outsideRedacted(t, 0, t.length).map(([a, b]) => t.slice(a, b));
    expect(pieces('새솔길 175 ######## 302호')).toEqual(['새솔길 175', '302호']);
    expect(pieces('########')).toEqual([]);
    expect(pieces('반석태')).toEqual(['반석태']);
  });
});

describe('일반 단어 거르기', () => {
  const filtered = (text: string, word: string) => {
    const i = text.indexOf(word);
    return isLikelyCommonWord(text, i, i + word.length);
  };
  it('일반 단어와 조사가 붙은 일반 단어를 버린다', () => {
    expect(filtered('재현율이 올랐다', '재현율')).toBe(true);
    expect(filtered('이 영화는 재밌다', '영화는')).toBe(true);
    expect(filtered('NER 서버는 꺼짐', 'NER 서버는')).toBe(true);
  });
  it('이름일 수 있으면 남긴다', () => {
    expect(filtered('지연이 왔다', '지연')).toBe(false); // 이름으로도 쓰이는 말
    expect(filtered('배우 김민수', '배우 김민수')).toBe(false); // 모르는 어절이 섞임
    expect(filtered('이미 님께 전달', '이미')).toBe(false); // 호칭
    expect(filtered('성명: 이미', '이미')).toBe(false); // 이름 항목
  });
});

describe('이름을 받아들이는 확신 기준', () => {
  const margin = (text: string, word: string) => {
    const i = text.indexOf(word);
    return minNameMargin(text, i, i + word.length);
  };
  it('이름이 올 자리 < 성과 이름 꼴 < 그 밖의 말 순으로 엄격하다', () => {
    expect(margin('고객 반석태 문의', '반석태')).toBe(0);
    expect(margin('마야님이 왔다', '마야')).toBe(0);
    expect(margin('어제 반석태가 왔다', '반석태가')).toBe(1);
    expect(margin('리스본의 전경', '리스본')).toBe(2);
  });
  it('기준에 못 미치는 이름만 버리고 주소는 그대로 둔다', async () => {
    const seen: Array<[string, number]> = [];
    registerLocalNer({
      ...source,
      createRedactor: (o) => {
        const accept = o.acceptSpan as (t: string, s: { start: number; end: number; label: string }, m: number) => boolean;
        const span = { start: 0, end: 3, label: 'PERSON' };
        expect(accept('리스본의 전경', span, 1.9)).toBe(false);
        expect(accept('리스본의 전경', span, 2)).toBe(true);
        expect(accept('리스본의 전경', { ...span, label: 'ADDRESS' }, 0.1)).toBe(true);
        return source.createRedactor({ ...o, acceptSpan: (t: string, s: typeof span, m: number) => (seen.push([t.slice(s.start, s.end), m]), accept(t, s, m)) });
      },
    });
    const found = await detectPii('어제 회의에서 반석태가 발표를 맡았다', 'balanced', await localEnv());
    expect(found.map((m) => m.matched_text)).toEqual(['반석태']);
    expect(seen).toHaveLength(1); // 엔진이 범위마다 확신 값을 넘겨준다
    expect(seen[0][1]).toBeGreaterThan(1);
  });
});

describe('도메인 규칙 (krpii-ner/app/domain_rules.py와 같은 유형)', () => {
  const find = (t: string) => detectDomainPatterns(t).map((m) => [m.entity_type, m.matched_text]);
  it('유형별로 번호만 찾는다', () => {
    expect(find('환자번호: P-12345678 확인')).toEqual([['PATIENT_ID', 'P-12345678']]);
    expect(find('처방전 번호 20260101123')).toEqual([['PRESCRIPTION_ID', '20260101123']]);
    expect(find('임상 NCT01234567 참여')).toEqual([['CLINICAL_TRIAL_ID', 'NCT01234567']]);
    expect(find('대출번호: LN-2026-0001')).toEqual([['LOAN_NUMBER', 'LN-2026-0001']]);
  });
  it('진단 코드는 의료 문맥에서만', () => {
    expect(find('환자 진단 E11.9')).toEqual([['DIAGNOSIS_CODE', 'E11.9']]);
    expect(find('회의실 A01 예약')).toEqual([]);
  });
});
