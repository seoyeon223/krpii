import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import app from '../src/app';
import { decryptEnvelope } from '../src/lib/crypto';
import { virtualKeyKvName } from '../src/lib/vkey';
// @ts-expect-error — 순수 JS 스크립트
import { createVirtualKey } from '../scripts/create-vkey.mjs';
import { makeEnv, type MemoryKV } from './helpers/env';
import { initStage1ForTests } from './helpers/wasm';

const master = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
const issue = () => createVirtualKey({ realKey: 'sk-test-123', masterKey: master, upstream: 'openai', userId: 'u1' });

beforeAll(initStage1ForTests);
afterEach(() => vi.unstubAllGlobals());

describe('scripts/create-vkey.mjs', () => {
  it('발급한 키를 게이트웨이(crypto.ts)가 복호화할 수 있다', async () => {
    const { key, record } = await issue();
    expect(key).toMatch(/^kp_[0-9a-f]{32}$/);
    expect(record.encrypted_real_key).not.toContain('sk-test-123');
    expect(await decryptEnvelope(record.encrypted_real_key, master)).toBe('sk-test-123');
  });

  it('KV에 넣는 이름과 값에 원본 가상키가 없다', async () => {
    const { key, kv_name, record } = await issue();
    expect(kv_name).toBe(await virtualKeyKvName(key));
    expect(kv_name).toMatch(/^vkey:[0-9a-f]{64}$/);
    expect(record.id).toMatch(/^vk_[0-9a-f]{32}$/);
    expect(kv_name + JSON.stringify(record)).not.toContain(key.slice(3));
  });

  it('발급한 키로 인증되고, 감사 로그와 rate limit에는 ID만 남는다', async () => {
    const { key, kv_name, record } = await issue();
    const env = await makeEnv();
    env.KRPII_MASTER_KEY = master;
    const kv = env.KEYS_KV as unknown as MemoryKV;
    await kv.put(kv_name, JSON.stringify(record));
    const rows: unknown[][] = [];
    env.AUDIT_DB = {
      prepare: () => ({ bind: (...a: unknown[]) => ({ run: async () => void rows.push(a) }) }),
    } as unknown as D1Database;
    const limited: string[] = [];
    env.RATE_LIMITER = { limit: async (o) => (limited.push(o.key), { success: true }) };
    vi.stubGlobal('fetch', async () => Response.json({ choices: [{ index: 0, message: { content: 'ok' } }] }));
    const call = (bearer: string) =>
      app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }] }),
      }, env);

    expect((await call(key)).status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(record.id);
    expect(JSON.stringify(rows)).not.toContain(key);
    expect(limited).toEqual([record.id]);

    // 저장된 값(해시, ID)을 알아도 키로 쓸 수 없다
    expect((await call(kv_name.slice(5))).status).toBe(401);
    expect((await call(`kp_${kv_name.slice(5)}`)).status).toBe(401);
    expect((await call(record.id)).status).toBe(401);
  });

  it('예전 형식(원본 키가 KV 이름)으로 저장된 키는 거부한다', async () => {
    const env = await makeEnv();
    const { record } = await issue();
    await (env.KEYS_KV as unknown as MemoryKV).put('vkey:kp_legacy', JSON.stringify({ ...record, id: 'kp_legacy' }));
    const res = await app.request('/v1/models', { headers: { Authorization: 'Bearer kp_legacy' } }, env);
    expect(res.status).toBe(401);
  });
});
