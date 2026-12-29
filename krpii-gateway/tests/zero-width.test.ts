/**
 * 이름·주소 모델 앞의 제로폭 문자 제거. 예전에는 Stage 1만 걸러서, 제로폭 문자가 낀 이름·주소가 그대로 나갔다.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { detectMany, detectPii } from '../src/lib/detection';
import { stripZeroWidth } from '../src/lib/zero-width';
import type { Env, PiiMatch } from '../src/types';
import { makeEnv } from './helpers/env';
import { initStage1ForTests } from './helpers/wasm';

const Z = '\u200b';
const match = (start: number, end: number): PiiMatch =>
  ({ entity_type: 'PERSON', start, end, matched_text: '', confidence: 0.8, source: 'ner' });

describe('stripZeroWidth', () => {
  it('제로폭 문자가 없으면 그대로 둔다', () => {
    const s = stripZeroWidth('홍길동 😀');
    expect(s.text).toBe('홍길동 😀');
    expect(s.restore([match(0, 3)])).toEqual([match(0, 3)]);
  });

  it('찾은 위치를 원문 위치로 되돌리고, 사이에 낀 문자까지 덮는다', () => {
    const raw = `😀${Z}고객 홍${Z}길\u2060동님`;
    const s = stripZeroWidth(raw);
    expect(s.text).toBe('😀고객 홍길동님');
    const [m] = s.restore([match(5, 8)]);
    expect(m.matched_text).toBe(`홍${Z}길\u2060동`);
    expect(raw.slice(m.start, m.end)).toBe(m.matched_text);
  });

  it('빈 매치는 버리고, 제로폭 문자만 있어도 실패하지 않는다', () => {
    const s = stripZeroWidth(Z + Z);
    expect(s.text).toBe('');
    expect(s.restore([match(0, 0)])).toEqual([]);
  });
});

describe('NER 서버 경로', () => {
  beforeAll(initStage1ForTests);
  afterEach(() => vi.unstubAllGlobals());

  it('제로폭 문자를 뺀 텍스트를 보내고, 원문 위치로 가린다', async () => {
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const { text } = JSON.parse(init.body as string) as { text: string };
      const cp = [...text.slice(0, text.indexOf('홍길동'))].length;
      if (!text.includes('홍길동')) return Response.json({ matches: [] });
      return Response.json({ matches: [{ ...match(cp, cp + 3), matched_text: '홍길동' }] });
    });
    const env = { ...(await makeEnv([])), NER_SERVICE_URL: 'https://ner.test', NER_API_KEY: 'k' } as Env;
    const raw = `😀 고객 홍${Z}길${Z}동님`;
    const one = await detectPii(raw, 'balanced', env);
    const many = await detectMany([{ text: '앞 문장입니다', deep: true }, { text: raw, deep: true }], 'balanced', env);
    for (const found of [one, many[1]]) {
      expect(found.map((m) => raw.slice(m.start, m.end))).toEqual([`홍${Z}길${Z}동`]);
    }
  });
});
