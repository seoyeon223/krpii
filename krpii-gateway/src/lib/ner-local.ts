/**
 * Stage 2 — 내장 이름·주소 모델 (models/krpii-ner-ko: newmean-ai/pii large를 한국어 문장으로 추가 학습).
 *
 * Worker 안에서 돌기 때문에 balanced 모드에서도 탐지 중 텍스트가 Worker 밖으로 나가지 않는다.
 * 준비: `npm run build:ner` → src/ner-model/ (모델 15.5MB, 토크나이저 0.8MB).
 * src/index.builtin-ner.ts로 배포할 때만 등록된다. 기본 진입점(src/index.ts)에는 모델이 들어가지 않는다.
 *
 * 비용: 텍스트 길이에 비례하는 CPU 시간 (로컬 workerd 실측 약 0.85ms/자). 무료 요금제의 요청당 10ms로는
 * 돌지 않는다. 너무 긴 요청이 CPU 한도에 걸려 죽지 않도록 길이를 먼저 확인한다 (NerInputTooLongError).
 */

import type { Env, PiiMatch } from '../types';
import { detectDomainPatterns } from './domain-rules';
import { isLikelyCommonWord, minNameMargin } from './name-filter';
import { clearNerCache, getCached, nerCacheKey, putCached } from './ner-cache';
import { redactSpans } from './redact';
import { stripZeroWidth } from './zero-width';

/** SDK(src/ner-model/sdk.js)에서 쓰는 부분만 */
export interface LocalRedactor {
  detect(text: string): Promise<NerSpan[]>;
}

export interface NerSpan {
  start: number;
  end: number;
  label: string;
}

export interface LocalNerSource {
  createRedactor(options: Record<string, unknown>): Promise<LocalRedactor>;
  model: ArrayBuffer | Uint8Array;
  tokenizer: ArrayBuffer | Uint8Array;
  wasm: WebAssembly.Module;
}

/** 요청 하나에서 내장 모델로 검사할 최대 글자 수. 기본 CPU 한도 30초의 약 2/3에 해당 */
export const DEFAULT_MAX_CHARS = 24_000;

export class NerInputTooLongError extends Error {
  constructor(readonly length: number, readonly max: number) {
    super(`NER input too long: ${length} > ${max}`);
    this.name = 'NerInputTooLongError';
  }
}

let registered: (() => Promise<LocalRedactor>) | null = null;
let loading: Promise<LocalRedactor> | null = null;

/** 모델 파일을 주면 이 스레드에서 돌린다 (Workers). 설치형은 워커 스레드 풀을 만드는 함수를 준다 */
export function registerLocalNer(source: LocalNerSource | (() => Promise<LocalRedactor>) | null): void {
  registered = typeof source === 'object' && source ? () => createLocalRedactor(source) : source;
  loading = null;
  clearNerCache(); // 다른 모델의 결과를 쓰지 않는다
}

export function hasLocalNer(): boolean {
  return registered !== null;
}

/**
 * 모델은 isolate마다 한 번만 올린다. 네트워크·스토리지 I/O가 없는 Promise라서 여러 요청이 함께 기다려도 된다
 * (Workers는 한 요청의 I/O를 다른 요청이 기다리는 것을 막는다. 그래서 Response 대신 단순 객체를 돌려준다).
 */
function load(): Promise<LocalRedactor> {
  if (loading) return loading;
  if (!registered) return Promise.reject(new Error('built-in NER model is not registered'));
  loading = registered().catch((err) => {
    loading = null; // 다음 요청에서 다시 시도
    throw err;
  });
  return loading;
}

export function createLocalRedactor({ createRedactor, model, tokenizer, wasm }: LocalNerSource): Promise<LocalRedactor> {
  return createRedactor({
    size: 'large',
    labels: ['PERSON', 'ADDRESS'],
    acceptSpan: (text: string, s: { start: number; end: number; label: string }, margin: number) =>
      s.label !== 'PERSON' || margin >= minNameMargin(text, s.start, s.end),
    strictShortNames: true,
    cache: false,
    verify: false, // SHA-256은 빌드할 때 확인한다 (scripts/build-ner.mjs)
    modelUrl: 'bundled/',
    fetch: async (url: string) => ({
      ok: true,
      headers: { get: () => null },
      body: null,
      arrayBuffer: async () => (url.endsWith('.json') ? tokenizer : model),
    }),
    wasmModule: wasm,
  });
}

function maxChars(env: Env): number {
  const n = Number(env.KRPII_NER_MAX_CHARS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_CHARS;
}

/** 모델은 확률을 주지 않는다. Stage 1(체크섬·형식)과 겹치면 Stage 1이 이기도록 낮은 값을 쓴다 */
const MODEL_CONFIDENCE = 0.8;

/** 모델이 가끔 주소로 찾는 금액 ("701,100원") */
const AMOUNT = /^\s*\d[\d,.]*\s*원?\s*$/;

/**
 * `texts`는 Stage 1이 찾은 영역을 '#'로 지운 텍스트. 결과는 각 텍스트의 UTF-16 오프셋.
 * `cacheScope`(가상키 ID)를 주면 같은 텍스트를 다시 검사하지 않는다 (lib/ner-cache.ts).
 */
export async function detectLocalNer(texts: string[], env: Env, cacheScope?: string): Promise<PiiMatch[][]> {
  // 재사용할 수 있는 텍스트도 길이에 넣는다. 빼면 isolate가 바뀔 때마다 같은 요청이 됐다 안 됐다 한다
  const total = texts.reduce((n, t) => n + t.length, 0);
  const max = maxChars(env);
  if (total > max) throw new NerInputTooLongError(total, max);
  const scope = env.KRPII_NER_CACHE === 'off' ? undefined : cacheScope;
  const out: PiiMatch[][] = [];
  for (const text of texts) {
    const key = scope === undefined ? null : await nerCacheKey(scope, text);
    let matches = key === null ? undefined : getCached(key, text);
    if (!matches) {
      matches = await detectOne(text);
      if (key !== null) putCached(key, matches);
    }
    out.push(matches);
  }
  return out;
}

async function detectOne(raw: string): Promise<PiiMatch[]> {
  const model = await load();
  const { text: original, restore } = stripZeroWidth(raw);
  // 규칙으로 찾은 번호를 먼저 지우면 모델 결과와 겹치지 않는다
  const domain = detectDomainPatterns(original);
  const text = redactSpans(original, domain);
  const found: PiiMatch[] = [];
  for (const s of await model.detect(text)) {
    if (s.label === 'PERSON' && isLikelyCommonWord(text, s.start, s.end)) continue;
    if (s.label === 'ADDRESS' && AMOUNT.test(text.slice(s.start, s.end))) continue;
    for (const [start, end] of outsideRedacted(text, s.start, s.end)) {
      found.push({
        entity_type: s.label,
        start,
        end,
        matched_text: text.slice(start, end),
        confidence: MODEL_CONFIDENCE,
        source: 'ner',
      });
    }
  }
  return restore([...domain, ...found]);
}

/**
 * 모델이 찾은 범위에서 Stage 1이 지운 '#' 구간을 뺀 조각들.
 * 그대로 병합하면 "주소 ### 동호수"처럼 번호를 품은 범위가 Stage 1 매치로 통째로 바뀌어 나머지가 샌다.
 */
export function outsideRedacted(text: string, start: number, end: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const add = (from: number, to: number) => {
    const piece = text.slice(from, to);
    if (!/[\p{L}\p{N}]/u.test(piece)) return;
    const lead = piece.length - piece.trimStart().length;
    out.push([from + lead, from + piece.trimEnd().length]);
  };
  let pos = start;
  for (const m of text.slice(start, end).matchAll(/#{2,}/g)) {
    add(pos, start + m.index);
    pos = start + m.index + m[0].length;
  }
  add(pos, end);
  return out;
}
