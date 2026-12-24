/**
 * 속성 기반 테스트 (fast-check) — Rust 쪽 tests/properties.rs의 TS 짝.
 *
 * 여기서는 Rust가 볼 수 없는 경계를 본다.
 *   - WASM 경계: JS 문자열(UTF-16, 짝 없는 서로게이트 포함)이 UTF-8로 넘어갔다 돌아온 오프셋
 *   - MaskingSession: 여러 메시지에 걸친 토큰 번호·매핑
 *
 * 실행: npm test   (반복 횟수: FC_NUM_RUNS=20000 npm test)
 */

import { beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { detectStage1 } from '../src/lib/stage1';
import { MaskingSession } from '../src/lib/masking';
import { initStage1ForTests } from './helpers/wasm';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 500);

beforeAll(async () => {
  await initStage1ForTests();
});

// ── 생성기 ────────────────────────────────────

/** 탐지기를 괴롭히기 좋은 조각: 숫자, 구분자, 제로폭, 전각, 한글, 이모지, 짝 없는 서로게이트 */
const piece = fc.oneof(
  fc.constantFrom('0', '1', '5', '9', '-', ' ', '@', '.', '/', '​', '﻿', '０', '－', '–', '가', '번', '😀', '\uD800', '\uDC00', 'é'),
  fc.stringMatching(/^[0-9]{1,6}$/),
  fc.string({ maxLength: 4 }),
);
const tricky = fc.array(piece, { maxLength: 40 }).map((a) => a.join(''));

const mobile = fc.tuple(fc.integer({ min: 1000, max: 9999 }), fc.integer({ min: 1000, max: 9999 })).map(([a, b]) => `010-${a}-${b}`);
const email = fc.tuple(fc.stringMatching(/^[a-z]{2,8}$/), fc.stringMatching(/^[a-z]{2,8}$/)).map(([u, d]) => `${u}@${d}.kr`);
const pii = fc.oneof(mobile, email);
const filler = fc.stringMatching(/^[가-힣 ,.]{0,20}$/);

/** 이 텍스트에서 탐지된 위치를 실제로 마스킹하는 세션 */
function maskWith(session: MaskingSession, text: string): string {
  return session.mask(text, detectStage1(text));
}

// ── 속성 ──────────────────────────────────────

describe('속성: WASM 경계 (UTF-16 오프셋)', () => {
  it('어떤 JS 문자열이든 오프셋이 유효하고 slice가 matched_text와 같다', () => {
    fc.assert(
      fc.property(fc.oneof(tricky, fc.fullUnicodeString({ maxLength: 60 }), fc.string16bits({ maxLength: 60 })), (text) => {
        let prevEnd = 0;
        for (const m of detectStage1(text)) {
          expect(m.start).toBeGreaterThanOrEqual(prevEnd);
          expect(m.end).toBeGreaterThan(m.start);
          expect(m.end).toBeLessThanOrEqual(text.length);
          expect(text.slice(m.start, m.end)).toBe(m.matched_text);
          prevEnd = m.end;
        }
      }),
      { numRuns },
    );
  });
});

describe('속성: MaskingSession', () => {
  it('마스킹 → 복원은 원문을 그대로 돌려준다', () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(tricky, pii, filler), { minLength: 1, maxLength: 4 }), (messages) => {
        fc.pre(messages.every((m) => !m.includes('${')));
        const s = new MaskingSession();
        const masked = messages.map((m) => maskWith(s, m));
        expect(masked.map((m) => s.unmask(m))).toEqual(messages);
      }),
      { numRuns },
    );
  });

  it('여러 메시지에서 같은 값은 같은 토큰, 다른 값은 다른 토큰', () => {
    fc.assert(
      fc.property(pii, pii, filler, filler, (a, b, f1, f2) => {
        fc.pre(a !== b && !a.includes(b) && !b.includes(a));
        const s = new MaskingSession();
        const m1 = maskWith(s, `${f1} ${a} ${f2}`);
        const m2 = maskWith(s, `${f2} ${b}, ${a}`);
        const tok = (v: string) => Object.entries(s.mapping).find(([, x]) => x === v)?.[0];
        expect(tok(a)).toBeDefined();
        expect(tok(b)).toBeDefined();
        expect(tok(a)).not.toBe(tok(b));
        expect(m1).toContain(tok(a)!);
        expect(m2).toContain(tok(a)!);
        // 매핑은 1:1 (토큰 하나가 두 값을 가리키지 않음)
        expect(new Set(Object.values(s.mapping)).size).toBe(Object.keys(s.mapping).length);
      }),
      { numRuns },
    );
  });

  it('탐지된 값은 모양이 달라 탐지되지 않은 다른 출현까지 모두 가려진다', () => {
    fc.assert(
      fc.property(mobile, fc.stringMatching(/^[0-9A-Za-z]{1,3}$/), filler, (v, glue, f) => {
        const s = new MaskingSession();
        // 첫 메시지: 정상 모양 → 탐지. 둘째 메시지: 앞에 숫자·문자가 붙어 패턴에 안 맞음
        const m1 = maskWith(s, `${f} ${v}`);
        const m2 = maskWith(s, `${glue}${v}${glue} ${f}`);
        expect(m1).not.toContain(v);
        expect(m2).not.toContain(v);
        expect(s.unmask(m2)).toBe(`${glue}${v}${glue} ${f}`);
      }),
      { numRuns },
    );
  });

  it('복원은 세션이 발급한 토큰만 바꾼다 (모르는 토큰·다른 세션 토큰은 그대로)', () => {
    fc.assert(
      fc.property(pii, fc.integer({ min: 2, max: 999 }), (v, n) => {
        const s1 = new MaskingSession();
        const s2 = new MaskingSession();
        maskWith(s1, v);
        const foreign = `\${PHONE_MOBILE_${String(n).padStart(3, '0')}} \${EMAIL_${String(n).padStart(3, '0')}}`;
        expect(s1.unmask(foreign)).toBe(foreign);
        expect(s2.unmask(Object.keys(s1.mapping).join(' '))).toBe(Object.keys(s1.mapping).join(' '));
      }),
      { numRuns },
    );
  });
});

describe('속성: 요청 본문 전체 검사 (lib/body.ts)', () => {
  // 임의 깊이의 JSON. 키는 도구 인자·결과에 나올 법한 이름, 값은 PII·일반 문장·중첩 객체·배열·
  // 그리고 `arguments`(안쪽 JSON을 문자열로 직렬화한 값).
  const key = fc.constantFrom('text', 'content', 'input', 'result', 'customer', 'note', 'rows', 'q');
  const { tree } = fc.letrec((tie) => ({
    tree: fc.oneof(
      { depthSize: 'small', withCrossShrink: true },
      pii,
      filler,
      fc.array(tie('tree'), { maxLength: 3 }),
      fc.dictionary(key, tie('tree'), { maxKeys: 3 }),
      fc.dictionary(key, tie('tree'), { maxKeys: 2 }).map((o) => ({ arguments: JSON.stringify(o) })),
    ),
  }));

  /** 생성된 트리 안의 PII 값 전부 (arguments 문자열 안쪽 포함) */
  const piiIn = (s: string) => [...s.matchAll(/010-\d{4}-\d{4}|[a-z]{2,8}@[a-z]{2,8}\.kr/g)].map((m) => m[0]);

  it('어디에 있든 PII는 나가지 않고, 응답 복원 경로로 원래 본문이 그대로 돌아온다', async () => {
    const { maskRequestBody, unmaskResponseBody } = await import('../src/lib/body');
    const { makeEnv } = await import('./helpers/env');
    const env = await makeEnv();
    await fc.assert(
      fc.asyncProperty(tree, async (t) => {
        // 도구 인자와 metadata 안에서는 프로토콜과 같은 이름(id, detail)이어도 검사해야 한다
        const original = {
          messages: [
            { role: 'user', content: t },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'f', input: { id: t, detail: [t] } }] },
          ],
          metadata: { tag: t, id: t },
        };
        const body = structuredClone(original);
        const s = new MaskingSession();
        await maskRequestBody(body, s, 'fast', env);
        const sent = JSON.stringify(body);
        for (const v of piiIn(JSON.stringify(original).replace(/\\"/g, '"'))) expect(sent).not.toContain(v);
        expect(unmaskResponseBody(body, s)).toEqual(original);
      }),
      { numRuns: process.env.FC_NUM_RUNS ? numRuns : 300 },
    );
  });
});
