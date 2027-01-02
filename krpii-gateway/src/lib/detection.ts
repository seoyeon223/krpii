/**
 * PII 탐지 파이프라인 — Stage 1 (Rust/WASM 정규식+체크섬) + Stage 2 (한국어 NER, 선택)
 *
 * 모드별 동작:
 *   fast      : Stage 1만. 탐지 과정에서 텍스트가 게이트웨이(Worker) 밖으로 나가지 않는다.
 *   balanced  : Stage 1 + Stage 2. Stage 1이 찾은 PII를 같은 길이의 '#'로 지운 텍스트를 아래 중 하나로 검사한다.
 *                 - NER_SERVICE_URL이 있으면 NER 서버로 보낸다 (SECURITY.md "NER 서버 위치" 참고)
 *                 - 없고 내장 모델이 등록됐으면(src/index.builtin-ner.ts) Worker 안에서 검사한다
 *                 - 둘 다 없으면 설정 누락으로 보고 요청을 거부한다
 *   thorough  : balanced와 동일하게 동작한다.
 *
 * NER 장애 시 (balanced/thorough):
 *   기본은 NerUnavailableError를 던져 요청을 거부한다 (fail-closed). 그대로 진행하면 이름·주소가
 *   가려지지 않은 채 LLM으로 넘어가기 때문이다. 가상키에 ner_fail_open=true를 둔 경우에만
 *   Stage 1 결과로 진행한다 (가용성 우선, 부분 fail-open).
 *
 * Stage 3(LLM 폴백)을 두지 않은 이유:
 *   PII를 찾으려고 원문을 외부 LLM에 보내면, 막으려던 유출을 탐지 단계에서 일으키게 된다.
 *   같은 신뢰 경계 안의 로컬 모델이 아니라면 넣지 않는다. (SECURITY.md "Stage 3" 참고)
 */

import type { Env, PiiMatch, Policy } from '../types';
import { detectLocalNer, hasLocalNer } from './ner-local';
import { strengthOf } from './policy';
import { redactSpans } from './redact';
import { detectStage1 } from './stage1';
import { stripZeroWidth } from './zero-width';

export { redactSpans };

export type DetectionMode = 'fast' | 'balanced' | 'thorough';

export interface DetectOptions {
  /** NER 실패 시 Stage 1 결과로 진행 (기본 false: 예외를 던져 요청을 막는다) */
  nerFailOpen?: boolean;
  /** 내장 모델 결과를 재사용할 범위 (가상키 ID). 없으면 매번 검사한다 (lib/ner-cache.ts) */
  cacheScope?: string;
  /** 겹치는 결과를 정리할 때 더 강한 동작의 유형을 남긴다 (lib/policy.ts) */
  policy?: Policy;
}

/** balanced 모드에서 NER 서버를 쓸 수 없을 때. 핸들러는 503으로 응답한다. */
export class NerUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`NER service unavailable: ${String(cause)}`, { cause });
    this.name = 'NerUnavailableError';
  }
}

function onNerFailure(err: unknown, opts: DetectOptions): PiiMatch[] {
  if (!opts.nerFailOpen) throw new NerUnavailableError(err);
  console.error('NER service failed, degrading to Stage 1 (ner_fail_open):', String(err));
  return [];
}

export async function detectPii(
  text: string,
  mode: DetectionMode,
  env: Env,
  opts: DetectOptions = {},
): Promise<PiiMatch[]> {
  // Stage 1: 정규식 + 체크섬 (필수, 실패하면 예외 → 요청 실패)
  const stage1 = detectStage1(text);

  if (mode === 'fast') {
    return stage1;
  }

  // Stage 2: 한국어 NER (이름, 주소, 기관). 장애 시 기본은 요청 거부 (onNerFailure)
  // 데이터 최소화: Stage 1이 이미 찾은 번호류는 NER 서버로 보내지 않는다.
  // 같은 길이로 치환하므로 NER이 돌려준 오프셋은 원문에 그대로 쓸 수 있다.
  const red = redactSpans(text, stage1);
  const stage2 = await (
    useLocalNer(env) ? detectLocalNer([red], env, opts.cacheScope).then((r) => r[0]) : detectStage2NER(red, env)
  ).catch((err) => onNerFailure(err, opts));

  return mergeMatches([...stage1, ...stage2], opts.policy);
}

/** NER 서버 주소가 있으면 서버가 우선 (이미 서버를 쓰는 배포의 동작을 바꾸지 않는다) */
function useLocalNer(env: Env): boolean {
  return !env.NER_SERVICE_URL && hasLocalNer();
}

/**
 * Stage 2: 외부 NER 서비스 호출 (krpii-ner, FastAPI + KoELECTRA).
 * 5초 타임아웃.
 */
async function detectStage2NER(original: string, env: Env): Promise<PiiMatch[]> {
  const { text, restore } = stripZeroWidth(original);
  if (!env.NER_SERVICE_URL) throw new Error('NER_SERVICE_URL not configured');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    const res = await fetch(`${env.NER_SERVICE_URL}/detect`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': env.NER_API_KEY ?? '',
      },
      body: JSON.stringify({ text }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`NER ${res.status}`);
    const data = (await res.json()) as { matches: PiiMatch[] };
    return restore(alignNerMatches(text, data.matches));
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * NER 서버(Python)의 오프셋은 코드 포인트 단위, JS 문자열은 UTF-16 단위다.
 * 이모지처럼 BMP 밖 문자가 앞에 있으면 그대로 쓸 때 위치가 밀려서 이름 일부가 가려지지 않고 나간다.
 * 코드 포인트 → UTF-16으로 바꾸고, 바꾼 위치의 글자가 matched_text와 다르면 버린다.
 */
export function alignNerMatches(text: string, matches: PiiMatch[]): PiiMatch[] {
  const cpToU16: number[] = [];
  let u = 0;
  for (const ch of text) {
    cpToU16.push(u);
    u += ch.length;
  }
  cpToU16.push(u);
  const out: PiiMatch[] = [];
  for (const m of matches) {
    const start = cpToU16[m.start];
    const end = cpToU16[m.end];
    if (start === undefined || end === undefined || start >= end) continue;
    if (text.slice(start, end) !== m.matched_text) continue;
    out.push({ ...m, start, end, source: 'ner' });
  }
  return out;
}

/** NER 한 번 호출에 담을 최대 길이 (NER 서버 제한 100,000자 아래로 여유). */
const NER_BATCH_CHARS = 90_000;
const NER_JOIN = '\n\n';

/**
 * 요청 본문의 여러 텍스트를 한꺼번에 탐지한다.
 *   - Stage 1은 텍스트마다 (Worker 안에서, 빠름)
 *   - Stage 2(NER)는 `deep`인 텍스트만, 빈 줄로 이어 붙여 **요청당 한 번** 호출한다.
 *     도구 인자 JSON의 값 하나하나마다 NER을 부르면 요청 하나가 수백 번의 네트워크 호출이 된다.
 * 결과는 각 텍스트 기준 오프셋. 이어 붙인 경계를 넘는 NER 매치는 버린다.
 */
export async function detectMany(
  items: Array<{ text: string; deep: boolean }>,
  mode: DetectionMode,
  env: Env,
  opts: DetectOptions = {},
): Promise<PiiMatch[][]> {
  const stage1 = items.map((it) => detectStage1(it.text));
  if (mode === 'fast') return stage1;

  if (useLocalNer(env)) {
    const deep = items.flatMap((it, i) => (it.deep && it.text.trim().length >= 2 ? [i] : []));
    const found = await detectLocalNer(deep.map((i) => redactSpans(items[i].text, stage1[i])), env, opts.cacheScope).catch((err) => {
      onNerFailure(err, opts);
      return [];
    });
    const local = new Map(deep.map((i, k) => [i, found[k] ?? []]));
    return items.map((_, i) => mergeMatches([...stage1[i], ...(local.get(i) ?? [])], opts.policy));
  }

  // 이어 붙일 묶음 만들기 (Stage 1이 찾은 영역은 '#'로 지운 텍스트)
  type Part = { idx: number; offset: number };
  const batches: Array<{ text: string; parts: Part[] }> = [];
  let cur = { text: '', parts: [] as Part[] };
  items.forEach((it, idx) => {
    if (!it.deep || it.text.trim().length < 2) return;
    const red = redactSpans(it.text, stage1[idx]);
    if (cur.text.length > 0 && cur.text.length + NER_JOIN.length + red.length > NER_BATCH_CHARS) {
      batches.push(cur);
      cur = { text: '', parts: [] };
    }
    if (cur.text.length > 0) cur.text += NER_JOIN;
    cur.parts.push({ idx, offset: cur.text.length });
    cur.text += red; // 한 텍스트가 한도를 넘으면 NER 서버가 거절 → 아래 onNerFailure (기본: 요청 거부)
  });
  if (cur.parts.length > 0) batches.push(cur);

  const stage2: PiiMatch[][] = items.map(() => []);
  await Promise.all(
    batches.map(async (b) => {
      const found = await detectStage2NER(b.text, env).catch((err) => onNerFailure(err, opts));
      for (const m of found) {
        const part = b.parts.find((p) => p.offset <= m.start && m.end <= p.offset + items[p.idx].text.length);
        if (!part) continue; // 경계를 넘는 매치
        stage2[part.idx].push({ ...m, start: m.start - part.offset, end: m.end - part.offset });
      }
    }),
  );
  return items.map((_, i) => mergeMatches([...stage1[i], ...stage2[i]], opts.policy));
}

/**
 * 중복 영역 해소 + 우선순위 기반 병합.
 * 겹치면 정책이 강한 쪽, 같으면 신뢰도가 높은 쪽, 같으면 regex > ner (체크섬이 있는 stage1이 더 신뢰).
 */
export function mergeMatches(matches: PiiMatch[], policy?: Policy): PiiMatch[] {
  if (matches.length < 2) return matches;

  const sorted = [...matches].sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    const s = strengthOf(policy, b.entity_type) - strengthOf(policy, a.entity_type);
    if (s !== 0) return s;
    if (a.confidence !== b.confidence) return b.confidence - a.confidence;
    return sourcePriority(a.source) - sourcePriority(b.source);
  });

  const kept: PiiMatch[] = [];
  for (const m of sorted) {
    const last = kept[kept.length - 1];
    if (last && m.start < last.end) {
      const s = strengthOf(policy, m.entity_type) - strengthOf(policy, last.entity_type);
      if (s > 0 || (s === 0 && m.confidence > last.confidence)) {
        kept[kept.length - 1] = m;
      }
    } else {
      kept.push(m);
    }
  }
  return kept;
}

function sourcePriority(s: PiiMatch['source']): number {
  return s === 'regex' ? 0 : 1;
}
