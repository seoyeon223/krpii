/**
 * 이름·주소 모델에 넘기기 전에 제로폭 문자를 뺀다. 찾은 위치는 원문 기준으로 되돌린다.
 *
 * Stage 1은 Rust 정규화(krpii-detect/src/normalize.rs)에서 이미 빼지만, Stage 2는 원문을 그대로 받았다.
 * 그래서 "홍<U+200B>길<U+200B>동"처럼 눈에 보이지 않는 문자가 낀 이름과 주소를 놓쳤다
 * (benchmark/robustness: 이름 35%, 주소 0%). 문자 목록은 normalize.rs의 is_zero_width와 같게 유지한다.
 */
import type { PiiMatch } from '../types';

const ZERO_WIDTH = /[\u200B\u200C\u200D\u2060\uFEFF\u00AD]/;

export interface Stripped {
  text: string;
  /** 뺀 텍스트에서 찾은 매치를 원문 위치로 */
  restore(matches: PiiMatch[]): PiiMatch[];
}

export function stripZeroWidth(original: string): Stripped {
  if (!ZERO_WIDTH.test(original)) return { text: original, restore: (m) => m };
  const at: number[] = []; // 뺀 텍스트의 위치 → 원문 위치 (UTF-16)
  let text = '';
  for (let i = 0; i < original.length; i++) {
    if (ZERO_WIDTH.test(original[i])) continue;
    at.push(i);
    text += original[i];
  }
  return {
    text,
    restore: (matches) => matches.filter((m) => m.start < m.end).map((m) => {
      const start = at[m.start];
      const end = at[m.end - 1] + 1;
      return { ...m, start, end, matched_text: original.slice(start, end) };
    }),
  };
}
