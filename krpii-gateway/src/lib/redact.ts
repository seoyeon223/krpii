import type { PiiMatch } from '../types';

/** 매치 영역을 같은 길이의 '#'로 덮는다 (UTF-16 길이 보존). */
export function redactSpans(text: string, matches: PiiMatch[]): string {
  if (matches.length === 0) return text;
  const chars = text.split('');
  for (const m of matches) {
    for (let i = m.start; i < m.end && i < chars.length; i++) chars[i] = '#';
  }
  return chars.join('');
}
