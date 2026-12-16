/**
 * 가상키 일일 예산 (daily_budget_microcents) 집행.
 *
 * 단위: microcent = 1/1,000,000 cent = 1/100,000,000 USD.
 *   토큰 1개 비용(microcent) = (USD / 100만 토큰) × 100
 *
 * 흐름:
 *   - 요청 전 (middleware/auth.ts): 오늘 누적 사용액 ≥ 예산이면 429로 거부
 *   - 응답 후 (lib/audit.ts): 응답의 usage로 비용을 추정해 누적
 *
 * 한계 (SECURITY.md T6):
 *   - 소프트 한도다. 이미 시작된 요청은 끝까지 처리하므로 마지막 요청만큼 넘을 수 있고,
 *     KV는 원자적 증가를 지원하지 않아 동시에 끝난 요청끼리 합산이 일부 빠질 수 있다.
 *   - 비용은 추정치다. 가격표는 KRPII_PRICING으로 넣고, 모르는 모델은 비싼 기본 단가로 계산한다
 *     (과대 추정 = 예산이 일찍 닫힘 = 안전한 쪽).
 */

import type { Env, VirtualKey } from '../types';

/** [입력, 출력] USD / 100만 토큰 */
export type Price = [number, number];

/** 가격표가 없거나 맞는 모델이 없을 때 쓰는 단가. 일부러 비싸게 잡는다. */
export const FALLBACK_PRICE: Price = [15, 75];

/** 하루 경계는 한국 시간(KST, UTC+9) 자정 */
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

export function budgetDay(now = Date.now()): string {
  return new Date(now + KST_OFFSET_MS).toISOString().slice(0, 10);
}

export function spendKey(vkeyId: string, now = Date.now()): string {
  return `spend:${vkeyId}:${budgetDay(now)}`;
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

export async function getDailySpend(env: Env, vkeyId: string, now = Date.now()): Promise<number> {
  const v = await env.KEYS_KV.get(spendKey(vkeyId, now));
  const n = v === null ? 0 : Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** 예산이 있고 이미 다 썼으면 true */
export async function isOverBudget(env: Env, vk: VirtualKey, now = Date.now()): Promise<boolean> {
  if (vk.daily_budget_microcents === null || vk.daily_budget_microcents === undefined) return false;
  return (await getDailySpend(env, vk.id, now)) >= vk.daily_budget_microcents;
}

export async function recordSpend(
  env: Env,
  vk: VirtualKey,
  costMicrocents: number,
  now = Date.now(),
): Promise<void> {
  if (vk.daily_budget_microcents === null || vk.daily_budget_microcents === undefined) return;
  if (!(costMicrocents > 0)) return;
  const current = await getDailySpend(env, vk.id, now);
  // 다음 날 키는 쓰지 않으므로 이틀 뒤 자동 만료
  await env.KEYS_KV.put(spendKey(vk.id, now), String(current + costMicrocents), {
    expirationTtl: 2 * 24 * 60 * 60,
  });
}
