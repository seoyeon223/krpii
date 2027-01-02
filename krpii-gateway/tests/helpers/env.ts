/** 핸들러 테스트용 메모리 환경 (KV·D1 mock, 가상키 발급). 업스트림은 각 테스트에서 fetch를 stub한다. */
import { BudgetCounter } from '../../src/lib/budget-counter';
import { encryptEnvelope } from '../../src/lib/crypto';
import { virtualKeyKvName } from '../../src/lib/vkey';
import { cloudflareEnv, type CloudflareBindings } from '../../src/platform/cloudflare';
import type { Env, Upstream, VirtualKey } from '../../src/types';

function b64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export class MemoryKV {
  store = new Map<string, string>();
  async get(key: string, type?: 'json') {
    const v = this.store.get(key);
    if (v === undefined) return null;
    return type === 'json' ? JSON.parse(v) : v;
  }
  async put(key: string, value: string, _opts?: unknown) {
    this.store.set(key, value);
  }
  async delete(key: string) {
    this.store.delete(key);
  }
}

/**
 * Durable Object 네임스페이스 대역. 이름마다 BudgetCounter 인스턴스 하나를 메모리 저장소로 만든다.
 * 실제 DO처럼 생성자의 blockConcurrencyWhile이 끝난 뒤에만 요청을 넘긴다.
 */
export class MemoryBudgetNamespace {
  objects = new Map<string, { instance: BudgetCounter; ready: Promise<unknown>; store: Map<string, unknown> }>();
  fetchCount = 0;
  idFromName(name: string) {
    return name;
  }
  get(id: string) {
    let obj = this.objects.get(id);
    if (!obj) {
      const store = new Map<string, unknown>();
      let ready: Promise<unknown> = Promise.resolve();
      const state = {
        storage: {
          get: async <T>(k: string) => store.get(k) as T | undefined,
          put: async <T>(k: string, v: T) => {
            store.set(k, structuredClone(v));
          },
        },
        blockConcurrencyWhile: <T>(fn: () => Promise<T>) => {
          const p = fn();
          ready = p;
          return p;
        },
      };
      const instance = new BudgetCounter(state);
      obj = { instance, ready, store };
      this.objects.set(id, obj);
    }
    const target = obj;
    return {
      fetch: async (url: string, init?: RequestInit) => {
        this.fetchCount++;
        await target.ready;
        return target.instance.fetch(new Request(url, init));
      },
    };
  }
}

/** 바인딩과 앱 환경을 함께 둔다. 바인딩을 바꾸면 앱에도 반영된다 (구현이 호출할 때 읽는다) */
export type TestEnv = Env & CloudflareBindings;

/** 테스트용 가상키(kp_x)의 ID(vk_x). 실제 발급에서는 서로 무관한 무작위 값이다 */
export const vkeyId = (key: string) => key.replace(/^kp_/, 'vk_');

export async function makeEnv(
  extra: Array<[string, string, Upstream]> = [],
  opts: {
    block_on_pii?: boolean;
    daily_budget_microcents?: number | null;
    detection_mode?: 'fast' | 'balanced' | 'thorough';
    ner_fail_open?: boolean;
    /** false면 BUDGET 바인딩을 두지 않는다 (설정 누락 상황) */
    budgetBinding?: boolean;
    demoLimiter?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  } = {},
): Promise<TestEnv> {
  const master = b64(crypto.getRandomValues(new Uint8Array(32)));
  const keys = new MemoryKV();
  const tenants: Array<[string, string, Upstream]> = [
    ['kp_victim', 'user-victim', 'openai'],
    ['kp_attacker', 'user-attacker', 'openai'],
    ...extra,
  ];
  for (const [vk, user, upstream] of tenants) {
    const meta: VirtualKey = {
      id: vkeyId(vk),
      user_id: user,
      upstream,
      encrypted_real_key: await encryptEnvelope(`sk-real-${user}`, master),
      detection_mode: opts.detection_mode ?? 'fast',
      block_on_pii: opts.block_on_pii ?? false,
      ...(opts.ner_fail_open !== undefined ? { ner_fail_open: opts.ner_fail_open } : {}),
      daily_budget_microcents: opts.daily_budget_microcents ?? null,
      status: 'active',
    };
    await keys.put(await virtualKeyKvName(vk), JSON.stringify(meta));
  }
  const noopDb = {
    prepare: () => ({ bind: () => ({ run: async () => ({}) }) }),
  };
  const bindings: CloudflareBindings = {
    KEYS_KV: keys as unknown as KVNamespace,
    AUDIT_DB: noopDb as unknown as D1Database,
    RATE_LIMITER: { limit: async () => ({ success: true }) },
    DEMO_RATE_LIMITER: opts.demoLimiter ?? { limit: async () => ({ success: true }) },
    ...(opts.budgetBinding === false ? {} : { BUDGET: new MemoryBudgetNamespace() as unknown as DurableObjectNamespace }),
    KRPII_VERSION: 'test',
    NER_SERVICE_URL: 'http://ner.invalid',
    KRPII_MASTER_KEY: master,
    NER_API_KEY: 'x',
  };
  return Object.assign(bindings, cloudflareEnv(bindings));
}

