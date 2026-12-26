/**
 * 가상키 일일 예산 (daily_budget_microcents) 집행.
 *
 * 단위: microcent = 1/1,000,000 cent = 1/100,000,000 USD.
 *   토큰 1개 비용(microcent) = (USD / 100만 토큰) × 100
 *
 * 흐름 (하드 한도):
 *   1) 업스트림 호출 전 (handlers): 이 요청의 최대 비용을 계산해 Durable Object에 예약한다.
 *      오늘 사용액 + 진행 중인 예약 + 이번 예약이 한도를 넘으면 429로 거부한다.
 *   2) 응답 후 (lib/audit.ts): 응답의 usage로 실제 비용을 계산해 정산한다. 예약은 풀린다.
 *      usage를 알 수 없으면(스트림 중단 등) 예약액 전체를 사용한 것으로 본다.
 *      업스트림이 오류로 응답했으면 0으로 정산한다.
 *   확인과 증가는 Durable Object 안에서 한 번에 일어나서(lib/budget-counter.ts) 동시 요청에도
 *   합산이 빠지지 않고, 진행 중인 요청 때문에 한도를 넘지 않는다.
 *
 * 최대 비용 (estimateMaxCostMicrocents):
 *   - 입력: 보낼 본문의 UTF-8 바이트 수 + 여유분. 토큰 하나는 1바이트 이상이므로 바이트 수가 상한이다.
 *   - 출력: 요청의 최대 출력 토큰. OpenAI·Gemini 요청에 값이 없으면 예산이 있는 키에 한해
 *     max_completion_tokens를 기본값으로 넣어 상한을 만든다. n(응답 개수)만큼 곱한다.
 *
 * 남는 한계:
 *   - 비용은 가격표(KRPII_PRICING)로 계산한 추정치다. 모르는 모델은 비싼 기본 단가로 계산한다.
 *   - 실제 비용이 예약액보다 크면(위 상한 가정이 깨지면) 그만큼 넘을 수 있다.
 *   - 정산 전에 Worker가 끝나면 예약이 그날 끝까지 남는다 (한도가 일찍 닫히는 쪽).
 */

import type { Env, Upstream, VirtualKey } from '../types';
import type { BudgetOp, BudgetState, ReserveResult } from './budget-counter';

/** [입력, 출력] USD / 100만 토큰 */
export type Price = [number, number];

/** 가격표가 없거나 맞는 모델이 없을 때 쓰는 단가. 일부러 비싸게 잡는다. */
export const FALLBACK_PRICE: Price = [15, 75];

/** 하루 경계는 한국 시간(KST, UTC+9) 자정 */
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

export function budgetDay(now = Date.now()): string {
  return new Date(now + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * KRPII_PRICING (JSON): {"gpt-4o-mini": [0.15, 0.6], "claude-": [3, 15], "*": [15, 75]}
 * 키는 모델 이름 접두사. 가장 긴 접두사가 이긴다. "*"는 기본값.
 */
export function parsePricing(raw: string | undefined): Record<string, Price> {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, Price> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (
        Array.isArray(v) &&
        v.length === 2 &&
        v.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0)
      ) {
        out[k] = [v[0], v[1]];
      }
    }
    return out;
  } catch {
    console.error('KRPII_PRICING is not valid JSON; using fallback price');
    return {};
  }
}

export function priceFor(model: string | null, table: Record<string, Price>): Price {
  let best: Price | undefined;
  let bestLen = -1;
  if (model) {
    for (const [prefix, price] of Object.entries(table)) {
      if (prefix !== '*' && model.startsWith(prefix) && prefix.length > bestLen) {
        best = price;
        bestLen = prefix.length;
      }
    }
  }
  return best ?? table['*'] ?? FALLBACK_PRICE;
}

export function estimateCostMicrocents(
  model: string | null,
  tokensIn: number | undefined,
  tokensOut: number | undefined,
  env: Pick<Env, 'KRPII_PRICING'>,
): number | null {
  if (tokensIn === undefined && tokensOut === undefined) return null;
  const [pin, pout] = priceFor(model, parsePricing(env.KRPII_PRICING));
  return Math.ceil((tokensIn ?? 0) * pin * 100 + (tokensOut ?? 0) * pout * 100);
}

/** 입력 상한에 더하는 여유 토큰. 제공자가 붙이는 시스템 프롬프트(도구 사용 안내 등)를 덮는다. */
export const RESERVE_INPUT_OVERHEAD_TOKENS = 2000;
/** 최대 출력 토큰이 요청에 없을 때 쓰는 값 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

export function hasBudget(vk: VirtualKey): boolean {
  return vk.daily_budget_microcents !== null && vk.daily_budget_microcents !== undefined;
}

function defaultMaxOutput(env: Pick<Env, 'KRPII_DEFAULT_MAX_OUTPUT_TOKENS'>): number {
  const n = Number(env.KRPII_DEFAULT_MAX_OUTPUT_TOKENS);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_OUTPUT_TOKENS;
}

function positiveInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined;
}

/**
 * 요청의 최대 출력 토큰을 정하고, OpenAI·Gemini 요청에 값이 없으면 본문에 넣는다 (예산이 있는 키만 호출).
 * 반환값은 이 요청이 만들 수 있는 출력 토큰의 상한 (응답 개수 n 반영).
 */
export function capOutputTokens(
  upstream: Upstream,
  body: Record<string, unknown>,
  env: Pick<Env, 'KRPII_DEFAULT_MAX_OUTPUT_TOKENS'>,
): number {
  if (upstream === 'anthropic') {
    // Anthropic은 max_tokens가 필수다. 없으면 업스트림이 400으로 거절하므로 기본값으로 예약만 한다.
    return positiveInt(body.max_tokens) ?? defaultMaxOutput(env);
  }
  let max = positiveInt(body.max_completion_tokens) ?? positiveInt(body.max_tokens);
  if (max === undefined) {
    max = defaultMaxOutput(env);
    body.max_completion_tokens = max;
  }
  const n = positiveInt(body.n) ?? 1;
  return max * n;
}

/** 이 요청의 최대 비용 (microcent). sentBody는 업스트림에 보낼 (마스킹된) 본문 */
export function estimateMaxCostMicrocents(
  model: string | null,
  sentBody: unknown,
  maxOutputTokens: number,
  env: Pick<Env, 'KRPII_PRICING'>,
): number {
  const inputBytes = new TextEncoder().encode(JSON.stringify(sentBody)).length;
  const [pin, pout] = priceFor(model, parsePricing(env.KRPII_PRICING));
  return Math.ceil((inputBytes + RESERVE_INPUT_OVERHEAD_TOKENS) * pin * 100 + maxOutputTokens * pout * 100);
}

export interface BudgetReservation {
  vkeyId: string;
  day: string;
  amount: number;
}

export class BudgetUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetUnavailableError';
  }
}

async function callCounter(env: Env, vkeyId: string, op: BudgetOp): Promise<any> {
  if (!env.BUDGET) throw new BudgetUnavailableError('BUDGET Durable Object binding is not configured');
  const stub = env.BUDGET.get(env.BUDGET.idFromName(vkeyId));
  const res = await stub.fetch('https://budget/op', { method: 'POST', body: JSON.stringify(op) });
  if (!res.ok) throw new BudgetUnavailableError(`budget counter responded ${res.status}`);
  return res.json();
}

/**
 * 최대 비용을 예약한다. 한도를 넘으면 null.
 * 카운터에 닿지 못하면 BudgetUnavailableError (호출하는 쪽은 요청을 거부한다: fail-closed).
 */
export async function reserveBudget(
  env: Env,
  vk: VirtualKey,
  amount: number,
  now = Date.now(),
): Promise<BudgetReservation | null> {
  const r = (await callCounter(env, vk.id, {
    op: 'reserve',
    day: budgetDay(now),
    amount,
    limit: vk.daily_budget_microcents ?? 0,
  })) as ReserveResult;
  return r.ok ? { vkeyId: vk.id, day: r.day, amount } : null;
}

/** 예약을 풀고 실제 비용을 더한다 */
export async function settleBudget(env: Env, reservation: BudgetReservation, actual: number): Promise<void> {
  await callCounter(env, reservation.vkeyId, {
    op: 'settle',
    day: reservation.day,
    reserved: reservation.amount,
    actual: Math.max(0, Math.ceil(actual)),
  });
}

/** 오늘 상태 (테스트·운영 확인용) */
export async function getBudgetState(env: Env, vkeyId: string, now = Date.now()): Promise<BudgetState> {
  return (await callCounter(env, vkeyId, { op: 'get', day: budgetDay(now) })) as BudgetState;
}
