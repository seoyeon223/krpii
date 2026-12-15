import { describe, expect, it } from 'vitest';
import { decryptEnvelope } from '../src/lib/crypto';
// @ts-expect-error — 순수 JS 스크립트
import { createVirtualKey } from '../scripts/create-vkey.mjs';

describe('scripts/create-vkey.mjs', () => {
  it('발급한 키를 게이트웨이(crypto.ts)가 복호화할 수 있다', async () => {
    const master = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
    const vk = await createVirtualKey({ realKey: 'sk-test-123', masterKey: master, upstream: 'openai', userId: 'u1' });
    expect(vk.id).toMatch(/^kp_[0-9a-f]{32}$/);
    expect(vk.encrypted_real_key).not.toContain('sk-test-123');
    expect(await decryptEnvelope(vk.encrypted_real_key, master)).toBe('sk-test-123');
  });
});
