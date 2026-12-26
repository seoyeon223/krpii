/** 내장 모델 결과 재사용 (lib/ner-cache.ts). 모델은 "반석태"만 찾는 대역을 쓰고 호출 횟수를 센다. */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/app';
import { clearNerCache, MAX_ENTRIES, MAX_POSITIONS, nerCacheKey, nerCacheSnapshot, getCached, putCached } from '../src/lib/ner-cache';
import { detectLocalNer, registerLocalNer } from '../src/lib/ner-local';
import type { Env, PiiMatch } from '../src/types';
import { makeEnv } from './helpers/env';
import { initStage1ForTests } from './helpers/wasm';

const NAME = '반석태';
let seen: string[] = [];
let failNext = false;

beforeAll(async () => {
  await initStage1ForTests();
});
beforeEach(() => {
  seen = [];
  failNext = false;
  clearNerCache();
  registerLocalNer({
    createRedactor: async () => ({
      detect: async (text: string) => {
        seen.push(text);
        if (failNext) throw new Error('model error');
        const i = text.indexOf(NAME);
        return i < 0 ? [] : [{ start: i, end: i + NAME.length, label: 'PERSON' }];
      },
    }),
    model: new Uint8Array(),
    tokenizer: new Uint8Array(),
    wasm: {} as WebAssembly.Module,
  });
});
afterAll(() => {
  registerLocalNer(null);
  vi.unstubAllGlobals();
});

const env = {} as Env;
const fake = (n: number): PiiMatch[] =>
  Array.from({ length: n }, (_, i) => ({ entity_type: 'PERSON', start: i, end: i + 1, matched_text: 'x', confidence: 0.8, source: 'ner' }));

describe('재사용', () => {
  it('대화가 이어질 때 새 메시지만 검사하고, 매번 모두 가려서 보낸다', async () => {
    const sent: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      sent.push(init.body as string);
      return Response.json({ id: 'c', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
    });
    const gw: Env = { ...(await makeEnv([], { detection_mode: 'balanced' })), NER_SERVICE_URL: undefined };
    const messages: Array<{ role: string; content: string }> = [];
    for (let turn = 1; turn <= 4; turn++) {
      messages.push({ role: 'user', content: `${turn}번째 문의입니다. 고객 ${NAME}님 배송 확인` });
      const res = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer kp_victim', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-test', messages }),
      }, gw);
      expect(res.status).toBe(200);
      expect(sent[turn - 1]).not.toContain(NAME);
      expect(seen.filter((t) => t.includes('번째 문의'))).toHaveLength(turn);
    }
  });

  it('재사용한 결과가 처음 결과와 같다', async () => {
    const text = `😀 고객 ${NAME}님, 환자번호: P-12345678`;
    const first = await detectLocalNer([text], env, 'kp_a');
    const second = await detectLocalNer([text], env, 'kp_a');
    expect(second).toEqual(first);
    expect(first[0].map((m) => m.matched_text).sort()).toEqual(['P-12345678', NAME].sort());
    expect(seen).toHaveLength(1);
  });

  it('가상키가 다르면 나누지 않고, 범위가 없거나 off면 매번 검사한다', async () => {
    const text = `고객 ${NAME}님`;
    await detectLocalNer([text], env, 'kp_a');
    await detectLocalNer([text], env, 'kp_b');
    expect(seen).toHaveLength(2);
    await detectLocalNer([text], env);
    await detectLocalNer([text], { KRPII_NER_CACHE: 'off' } as Env, 'kp_a');
    expect(seen).toHaveLength(4);
  });

  it('실패한 검사는 남기지 않는다', async () => {
    failNext = true;
    await expect(detectLocalNer([`고객 ${NAME}님`], env, 'kp_a')).rejects.toThrow('model error');
    failNext = false;
    expect((await detectLocalNer([`고객 ${NAME}님`], env, 'kp_a'))[0]).toHaveLength(1);
  });
});

describe('남기는 것', () => {
  it('텍스트, 찾은 값, 가상키를 남기지 않는다', async () => {
    await detectLocalNer([`고객 ${NAME}님 문의`], env, 'kp_secret');
    const kept = nerCacheSnapshot();
    expect(kept).toContain('PERSON');
    for (const s of [NAME, '문의', 'kp_secret']) expect(kept).not.toContain(s);
  });

  it('건수와 위치 수에 상한이 있고, 오래 쓰지 않은 것부터 지운다', async () => {
    for (let i = 0; i < MAX_ENTRIES; i++) putCached(`k${i}`, []);
    getCached('k0', ''); // 방금 썼으므로 남는다
    putCached('new', []);
    expect(getCached('k0', '')).toBeDefined();
    expect(getCached('k1', '')).toBeUndefined();
    putCached('big', fake(MAX_POSITIONS));
    expect(getCached('k0', '')).toBeDefined(); // 위치가 없는 항목은 상한에 걸리지 않는다
    putCached('one', fake(1));
    expect(getCached('big', 'x')).toBeUndefined();
    expect(getCached('one', 'x')).toHaveLength(1);
  });

  it('키: 범위와 텍스트의 경계가 섞이지 않는다', async () => {
    expect(await nerCacheKey('a', 'bc')).not.toBe(await nerCacheKey('ab', 'c'));
    expect(await nerCacheKey('a', 'bc')).toBe(await nerCacheKey('a', 'bc'));
  });
});
