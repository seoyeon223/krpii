/**
 * PII 마스킹 / 언마스킹.
 *
 * 토큰 형식: ${ENTITY_TYPE_NNN}
 *   예) ${RRN_001}, ${EMAIL_002}
 *
 * 매핑(토큰 → 원본)의 수명:
 *   - 요청 하나당 MaskingSession 하나. 매핑은 그 요청을 처리하는 Worker 메모리 안에만 있다.
 *   - KV/D1/로그 어디에도 쓰지 않는다. 응답을 돌려주고 나면 GC 대상이 된다.
 *   - 복원은 같은 요청 안에서 업스트림 응답을 받은 직후 1회만 일어나므로 저장할 이유가 없다.
 *
 * 이전 구현(v0.1.0)은 매핑을 `mapping:{request_id}` 키로 KV에 저장했는데,
 *   1) request_id를 클라이언트 헤더(x-request-id)에서 받았고,
 *   2) 메시지마다 토큰 번호를 1부터 다시 매기면서 같은 키에 덮어썼다.
 * 그 결과 다른 테넌트의 매핑으로 토큰이 복원될 수 있었다. 자세한 내용은 SECURITY.md 참고.
 */

import type { MaskResult, PiiMatch } from '../types';

/** 같은 값의 다른 출현까지 가리는 최소 길이 (문자 수). 짧은 이름까지 쓸면 평범한 단어가 가려진다. */
export const PROPAGATE_MIN_CHARS = 6;

/**
 * 한 요청 전체(모든 메시지·system 블록)에 걸쳐 토큰 번호와 매핑을 공유하는 세션.
 * - 같은 (타입, 원본)은 요청 안 어디에 나오든 같은 토큰을 받는다.
 * - 다른 원본은 요청 안 어디에 나오든 다른 토큰을 받는다.
 */
export class MaskingSession {
  private readonly valueToToken = new Map<string, string>(); // `${type}|${value}` → token
  private readonly counters = new Map<string, number>();
  private readonly tokenToValue: Record<string, string> = {};

  /** 텍스트 하나를 마스킹. 매치 위치는 JS 문자열 인덱스(UTF-16) 기준. */
  mask(text: string, matches: PiiMatch[]): string {
    // 토큰 번호는 텍스트 앞쪽부터 매긴다 (사람이 읽을 때 자연스럽게)
    const ordered = this.propagate(text, [...matches].sort((a, b) => a.start - b.start));
    if (ordered.length === 0) return text;
    const tokens = ordered.map((m) => this.tokenFor(m));

    // 치환은 끝에서부터 — 인덱스 안 깨지게
    let out = text;
    for (let i = ordered.length - 1; i >= 0; i--) {
      const m = ordered[i];
      out = out.slice(0, m.start) + tokens[i] + out.slice(m.end);
    }
    return out;
  }

  /**
   * 마스킹 전에 값을 미리 등록한다. 요청 본문의 모든 텍스트를 탐지한 뒤 순서대로 등록하면,
   * 앞 메시지에서는 탐지되지 않은 모양으로 나온 값도 뒤 메시지에서 탐지된 값이면 함께 가려진다.
   * 토큰 번호는 등록 순서(= 본문 순서, 텍스트 안에서는 앞쪽부터)로 매겨진다.
   */
  register(matches: PiiMatch[]): void {
    for (const m of [...matches].sort((a, b) => a.start - b.start)) this.tokenFor(m);
  }

  /** 이 세션에서 발급한 토큰만 원본으로 복원. 모르는 토큰은 그대로 둔다. */
  unmask(text: string): string {
    return unmask(text, this.tokenToValue);
  }

  get mapping(): Readonly<Record<string, string>> {
    return this.tokenToValue;
  }

  /**
   * 이미 PII로 판정된 값(이번 텍스트의 매치 + 세션의 이전 메시지에서 나온 값)이 텍스트의 다른 곳에도
   * 나오면, 그 위치도 같은 타입의 매치로 추가한다. 앞뒤에 숫자가 붙어 패턴에 안 맞는 출현도 가린다.
   * (Rust `propagate_known_values`와 같은 규칙. cargo-fuzz가 찾은 누출, SECURITY.md 참고)
   */
  private propagate(text: string, matches: PiiMatch[]): PiiMatch[] {
    const known = new Map<string, string>();
    for (const [key] of this.valueToToken) {
      const i = key.indexOf('|');
      known.set(key.slice(i + 1), key.slice(0, i));
    }
    for (const m of matches) if (!known.has(m.matched_text)) known.set(m.matched_text, m.entity_type);

    const candidates: PiiMatch[] = [];
    for (const [value, entity_type] of known) {
      if ([...value].length < PROPAGATE_MIN_CHARS) continue;
      for (let pos = text.indexOf(value); pos !== -1; pos = text.indexOf(value, pos + 1)) {
        candidates.push({ entity_type, start: pos, end: pos + value.length, matched_text: value, confidence: 1, source: 'propagated' });
      }
    }
    if (candidates.length === 0) return matches;
    candidates.sort((a, b) => a.start - b.start || b.end - a.end);
    const kept = [...matches];
    for (const c of candidates) {
      if (kept.every((k) => c.end <= k.start || k.end <= c.start)) kept.push(c);
    }
    return kept.sort((a, b) => a.start - b.start);
  }

  private tokenFor(m: PiiMatch): string {
    const key = `${m.entity_type}|${m.matched_text}`;
    let token = this.valueToToken.get(key);
    if (!token) {
      const n = (this.counters.get(m.entity_type) ?? 0) + 1;
      this.counters.set(m.entity_type, n);
      token = `\${${m.entity_type}_${String(n).padStart(3, '0')}}`;
      this.valueToToken.set(key, token);
      this.tokenToValue[token] = m.matched_text;
    }
    return token;
  }
}

/** 텍스트 하나만 마스킹할 때 쓰는 단축 함수 (데모 엔드포인트, 테스트용). */
export function mask(text: string, matches: PiiMatch[]): MaskResult {
  const session = new MaskingSession();
  const out = session.mask(text, matches);
  return { text: out, mapping: { ...session.mapping }, matches };
}

/** 토큰을 원본으로 복원. 한 번의 스캔으로 치환해서 복원된 값이 다시 치환되는 일이 없다. */
export function unmask(text: string, mapping: Readonly<Record<string, string>>): string {
  if (Object.keys(mapping).length === 0) return text;
  return text.replace(/\$\{[A-Z0-9_]+_\d{3,}\}/g, (tok) =>
    Object.prototype.hasOwnProperty.call(mapping, tok) ? mapping[tok] : tok,
  );
}
