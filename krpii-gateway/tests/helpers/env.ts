/** 핸들러 테스트용 메모리 환경 (KV·D1 mock, 가상키 발급). 업스트림은 각 테스트에서 fetch를 stub한다. */
import { encryptEnvelope } from '../../src/lib/crypto';
import type { Env, VirtualKey } from '../../src/types';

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

export async function makeEnv(
  extra: Array<[string, string, 'openai' | 'anthropic']> = [],
  opts: {
    block_on_pii?: boolean;
    daily_budget_microcents?: number | null;
    demoLimiter?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  } = {},
): Promise<Env> {
  const master = b64(crypto.getRandomValues(new Uint8Array(32)));
  const keys = new MemoryKV();
  const tenants: Array<[string, string, 'openai' | 'anthropic']> = [
    ['kp_victim', 'user-victim', 'openai'],
    ['kp_attacker', 'user-attacker', 'openai'],
    ...extra,
  ];
  for (const [vk, user, upstream] of tenants) {
    const meta: VirtualKey = {
      id: vk,
      user_id: user,
      upstream,
      encrypted_real_key: await encryptEnvelope(`sk-real-${user}`, master),
      detection_mode: 'fast',
      block_on_pii: opts.block_on_pii ?? false,
      daily_budget_microcents: opts.daily_budget_microcents ?? null,
      status: 'active',
    };
    await keys.put(`vkey:${vk}`, JSON.stringify(meta));
  }
  const noopDb = {
    prepare: () => ({ bind: () => ({ run: async () => ({}) }) }),
  };
  return {
    KEYS_KV: keys as unknown as KVNamespace,
    AUDIT_DB: noopDb as unknown as D1Database,
    RATE_LIMITER: { limit: async () => ({ success: true }) },
    DEMO_RATE_LIMITER: opts.demoLimiter ?? { limit: async () => ({ success: true }) },
    KRPII_VERSION: 'test',
    NER_SERVICE_URL: 'http://ner.invalid',
    DEFAULT_DETECTION_MODE: 'fast',
    KRPII_MASTER_KEY: master,
    NER_API_KEY: 'x',
  } as Env;
}

