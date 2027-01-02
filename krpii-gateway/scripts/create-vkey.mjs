#!/usr/bin/env node
/**
 * 가상키 발급 — 실제 LLM 키를 봉투 암호화해서 KEYS_KV에 넣을 JSON을 만든다.
 *
 *   KRPII_MASTER_KEY=<wrangler secret에 넣은 값> REAL_KEY=sk-... \
 *     node scripts/create-vkey.mjs --upstream openai --user me [--mode balanced] [--ner-fail-open] [--daily-budget-usd 5] > vkey.json
 *   npx wrangler kv key put --binding=KEYS_KV --remote \
 *     "$(node -p "require('./vkey.json').kv_name")" "$(node -p "JSON.stringify(require('./vkey.json').record)")"
 *   node -p "require('./vkey.json').key"   # kp_... 클라이언트에 줄 가상키
 *   rm vkey.json
 *
 * 설치형(Node)은 실제 LLM 키를 시크릿 파일로 받으므로 환경 변수 없이 키 파일에 바로 등록하고 가상키만 출력한다.
 *   node scripts/create-vkey.mjs --keys-file data/keys.json --upstream openai --user me
 *
 * 원본 가상키(key)는 이 출력에만 있다. KV에는 해시(kv_name)와 record만 넣는다 (src/lib/vkey.ts).
 *
 * --upstream: openai(기본), anthropic, gemini. REAL_KEY에는 해당 제공자의 API 키를 넣는다.
 *
 * --ner-fail-open: balanced 모드에서 NER 서버가 실패해도 Stage 1 결과로 진행한다(이름·주소가 가려지지 않은 채
 *   나갈 수 있음). 주지 않으면 NER 장애 시 503으로 막는다(기본).
 *
 * 암호화 포맷은 src/lib/crypto.ts(encryptEnvelope)와 동일하다.
 * tests/create-vkey.test.ts 가 crypto.ts의 decryptEnvelope로 복호화되는지 검증한다.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';

export async function encryptEnvelope(plaintext, masterKeyB64) {
  const raw = Buffer.from(masterKeyB64, 'base64');
  if (raw.length !== 32) throw new Error('KRPII_MASTER_KEY must be 32 bytes (base64)');
  const kek = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  const dekRaw = crypto.getRandomValues(new Uint8Array(32));
  const dek = await crypto.subtle.importKey('raw', dekRaw, 'AES-GCM', false, ['encrypt']);
  const dekIv = crypto.getRandomValues(new Uint8Array(12));
  const encDek = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: dekIv }, kek, dekRaw));
  const ctIv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: ctIv }, dek, new TextEncoder().encode(plaintext)),
  );
  // [version(1) | dek_iv(12) | enc_dek_len(2) | enc_dek | ct_iv(12) | ct]
  const out = Buffer.concat([
    Buffer.from([0x01]), dekIv, Buffer.from([encDek.length >> 8, encDek.length & 0xff]), encDek, ctIv, ct,
  ]);
  return out.toString('base64');
}

/** USD → microcent (1 USD = 100 cent = 100,000,000 microcent). 빈 값이면 null(무제한) */
export function usdToMicrocents(usd) {
  if (usd === undefined || usd === null || usd === '') return null;
  const n = Number(usd);
  if (!Number.isFinite(n) || n < 0) throw new Error('--daily-budget-usd 는 0 이상의 숫자');
  return Math.round(n * 100_000_000);
}

export async function createVirtualKey({ realKey, masterKey, upstream, userId, mode = 'fast', dailyBudgetMicrocents = null, nerFailOpen = false }) {
  const key = `kp_${crypto.randomUUID().replace(/-/g, '')}`;
  const record = {
    id: `vk_${crypto.randomUUID().replace(/-/g, '')}`, // 원본 키와 무관한 식별자
    user_id: userId,
    upstream,
    ...(realKey ? { encrypted_real_key: await encryptEnvelope(realKey, masterKey) } : {}),
    detection_mode: mode,
    block_on_pii: false,
    daily_budget_microcents: dailyBudgetMicrocents,
    ...(nerFailOpen ? { ner_fail_open: true } : {}),
    status: 'active',
  };
  return { key, kv_name: `vkey:${createHash('sha256').update(key).digest('hex')}`, record };
}

/** 키 파일에 추가한다. 게이트웨이가 쓰다 만 파일을 읽지 않도록 새로 써서 바꿔치기한다 */
export function addToKeysFile(path, { kv_name, record }) {
  const all = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  all[kv_name] = record;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('create-vkey.mjs')) {
  const { values } = parseArgs({
    options: {
      upstream: { type: 'string', default: 'openai' },
      user: { type: 'string', default: 'default-user' },
      mode: { type: 'string', default: 'fast' },
      'daily-budget-usd': { type: 'string' },
      'keys-file': { type: 'string' },
      'ner-fail-open': { type: 'boolean', default: false },
    },
  });
  const { KRPII_MASTER_KEY, REAL_KEY } = process.env;
  const keysFile = values['keys-file'];
  if (keysFile && values['daily-budget-usd']) {
    console.error('설치형은 일일 예산을 지원하지 않습니다 (예산이 있는 키는 503).');
    process.exit(1);
  }
  if (!keysFile && (!KRPII_MASTER_KEY || !REAL_KEY)) {
    console.error('KRPII_MASTER_KEY 와 REAL_KEY 환경변수가 필요합니다.');
    process.exit(1);
  }
  if (!['openai', 'anthropic', 'gemini'].includes(values.upstream)) {
    console.error('--upstream 은 openai, anthropic, gemini 중 하나');
    process.exit(1);
  }
  const vk = await createVirtualKey({
    realKey: keysFile ? undefined : REAL_KEY, masterKey: KRPII_MASTER_KEY, upstream: values.upstream, userId: values.user, mode: values.mode,
    dailyBudgetMicrocents: usdToMicrocents(values['daily-budget-usd']),
    nerFailOpen: values['ner-fail-open'],
  });
  if (keysFile) addToKeysFile(keysFile, vk);
  process.stdout.write((keysFile ? vk.key : JSON.stringify(vk)) + '\n');
}
