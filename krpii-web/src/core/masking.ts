/** 탐지 결과와 사용자의 선택을 합쳐 무엇을 어떤 표시로 바꿀지 정한다. */
import { isPlaceholder, kindLabel } from './kinds';
import type { RawSpan, Unit } from './types';

export interface Choices {
  /** 가리지 않기로 한 값 (Finding.key) */
  kept: Set<string>;
  /** 사용자가 직접 더한 말 */
  words: string[];
  style: 'label' | 'block';
}

export interface Piece {
  start: number;
  end: number;
  key: string;
  label: string;
  masked: boolean;
}

export interface Finding {
  key: string;
  type: string;
  value: string;
  label: string;
  count: number;
  masked: boolean;
}

const HANGUL = /[가-힣]/;
const DIGIT_TYPES = new Set(['PHONE', 'RRN', 'ARN', 'BANK_ACCOUNT', 'CREDIT_CARD', 'BRN', 'CRN', 'DRIVER_LICENSE']);
const MIN_PROPAGATE = 6; // 게이트웨이(PROPAGATE_MIN_CHARS)와 같은 기준

/** 표기만 다른 같은 값(010-1234-5678 / 01012345678 / 엑셀이 0을 지운 1012345678)은 같은 표시를 받는다 */
function normalize(type: string, value: string): string {
  if (DIGIT_TYPES.has(type) && /\d/.test(value)) {
    const digits = value.normalize('NFKC').replace(/\D/g, '');
    return type === 'PHONE' ? digits.replace(/^0/, '') : digits;
  }
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}

const keyOf = (type: string, value: string) => `${type}|${normalize(type, value)}`;

/** span에서 이미 정해진 구간을 뺀 조각 */
function subtract(span: RawSpan, taken: RawSpan[]): RawSpan[] {
  let pieces = [span];
  for (const t of taken) {
    pieces = pieces.flatMap((p) => {
      if (t.end <= p.start || p.end <= t.start) return [p];
      return [{ ...p, end: t.start }, { ...p, start: t.end }].filter((q) => q.start < q.end);
    });
  }
  return pieces;
}

function trimSpan(text: string, s: RawSpan): RawSpan | null {
  const piece = text.slice(s.start, s.end);
  if (!/[\p{L}\p{N}]/u.test(piece)) return null;
  return { type: s.type, start: s.start + piece.length - piece.trimStart().length, end: s.start + piece.trimEnd().length };
}

/** 알려진 값을 한 번의 훑기로 찾는다. 값이 수천 개여도 글 길이에만 비례한다 */
class KnownValues {
  private readonly byPrefix = new Map<string, Array<{ value: string; type: string; wordStart: boolean }>>();
  private readonly seen = new Set<string>();

  add(value: string, type: string, wordStart: boolean): void {
    if (value.length < 2 || this.seen.has(value)) return;
    this.seen.add(value);
    const p = value.slice(0, 2);
    const list = this.byPrefix.get(p) ?? [];
    list.push({ value, type, wordStart });
    list.sort((a, b) => b.value.length - a.value.length);
    this.byPrefix.set(p, list);
  }

  find(text: string): RawSpan[] {
    const out: RawSpan[] = [];
    if (this.byPrefix.size === 0) return out;
    for (let i = 0; i < text.length - 1; i++) {
      for (const k of this.byPrefix.get(text.slice(i, i + 2)) ?? []) {
        if (!text.startsWith(k.value, i)) continue;
        if (k.wordStart && i > 0 && HANGUL.test(text[i - 1])) continue;
        out.push({ start: i, end: i + k.value.length, type: k.type });
        break;
      }
    }
    return out;
  }
}

export class Masking {
  readonly pieces = new Map<Unit, Piece[]>();
  readonly findings = new Map<string, Finding>();

  constructor(units: Unit[], private readonly choices: Choices) {
    const words = new KnownValues();
    for (const w of choices.words) words.add(w, 'WORD', false);

    const live = units.filter((u) => !u.label && u.column?.mode !== 'keep');
    const spansOf = new Map<Unit, RawSpan[]>();

    // 1) 확실한 것: 종류가 정해진 칸, 직접 더한 말, 형식으로 아는 이름
    const names = new KnownValues();
    for (const u of live) {
      const whole = this.wholeType(u);
      const spans: RawSpan[] = [];
      if (whole) {
        if (!isPlaceholder(u.text)) this.push(u.text, spans, { start: 0, end: u.text.length, type: whole });
      } else {
        for (const s of [...words.find(u.text), ...(u.preset ?? [])]) this.push(u.text, spans, s);
      }
      spansOf.set(u, spans);
      // 이름 열에 있던 이름은 비고나 메모에 다시 나와도 가린다. 모델 추측만으로는 퍼뜨리지 않는다
      for (const s of spans) {
        const value = u.text.slice(s.start, s.end);
        if (s.type === 'PERSON' && /^[가-힣]{3,5}$/.test(value)) names.add(value, 'PERSON', true);
      }
    }

    // 2) 확실한 이름을 먼저, 탐지 결과를 그다음에 놓는다
    const known = new KnownValues();
    const exact = new Map<string, string>();
    for (const u of live) {
      const spans = spansOf.get(u)!;
      if (!this.wholeType(u)) for (const s of [...names.find(u.text), ...u.found]) this.push(u.text, spans, s);
      for (const s of spans) {
        const value = u.text.slice(s.start, s.end);
        exact.set(value, s.type);
        if (!['PERSON', 'WORD', 'COLUMN'].includes(s.type) && value.length >= MIN_PROPAGATE) known.add(value, s.type, false);
      }
    }

    // 3) 같은 번호·주소의 다른 자리까지 더하고 표시를 매긴다
    const counters = new Map<string, number>();
    for (const u of live) {
      const spans = spansOf.get(u)!;
      // 필터 조건처럼 값 하나만 든 곳은 짧은 이름이라도 통째로 같으면 가린다
      const whole = u.place && !spans.length ? exact.get(u.text.trim()) : undefined;
      for (const s of whole ? [{ start: 0, end: u.text.length, type: whole }] : known.find(u.text)) this.push(u.text, spans, s);
      if (spans.length === 0) continue;
      spans.sort((x, y) => x.start - y.start);
      this.pieces.set(u, spans.map((s) => this.piece(u.text.slice(s.start, s.end), s, counters)));
    }
  }

  /** 칸 전체를 가릴 종류. 정해지지 않았으면 undefined */
  private wholeType(u: Unit): string | undefined {
    if (u.column?.mode === 'mask') return u.column.rule ?? 'COLUMN';
    return u.whole ?? u.column?.rule;
  }

  private push(text: string, spans: RawSpan[], s: RawSpan): void {
    for (const p of subtract(s, spans)) {
      const t = trimSpan(text, p);
      if (t) spans.push(t);
    }
  }

  private piece(value: string, s: RawSpan, counters: Map<string, number>): Piece {
    const key = keyOf(s.type, value);
    let f = this.findings.get(key);
    if (!f) {
      const name = kindLabel(s.type);
      const n = (counters.get(name) ?? 0) + 1;
      counters.set(name, n);
      f = {
        key,
        type: s.type,
        value,
        label: this.choices.style === 'label' ? `[${name}${n}]` : '●●●',
        count: 0,
        masked: !this.choices.kept.has(key),
      };
      this.findings.set(key, f);
    }
    f.count++;
    return { start: s.start, end: s.end, key, label: f.label, masked: f.masked };
  }

  render(u: Unit): string {
    let out = '';
    let pos = 0;
    for (const p of this.pieces.get(u) ?? []) {
      if (!p.masked) continue;
      out += u.text.slice(pos, p.start) + p.label;
      pos = p.end;
    }
    return out + u.text.slice(pos);
  }
}
