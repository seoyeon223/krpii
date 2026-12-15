/**
 * 봉투 암호화 (Envelope Encryption).
 *
 * 절차:
 *   1) 매번 새 데이터 키(DEK) 생성 (32바이트 랜덤)
 *   2) DEK로 평문을 AES-256-GCM 암호화
 *   3) Master Key(KEK)로 DEK를 AES-256-GCM 암호화
 *   4) [encrypted_dek, dek_iv, ciphertext_iv, ciphertext] 결합 → base64
 *
 * 장점:
 *   - Master Key가 KV/DB에 절대 평문 저장 X (env secret)
 *   - 같은 평문도 매번 다른 ciphertext (IV 다름)
 *   - Master Key 회전 시 DEK만 다시 암호화하면 됨 (모든 데이터 재암호화 불필요)
 */

const KEK_VERSION = 0x01; // 키 회전 대비

async function importMasterKey(masterKeyB64: string): Promise<CryptoKey> {
  const raw = base64Decode(masterKeyB64);
  if (raw.length !== 32) {
    throw new Error('Master key must be 32 bytes (base64-decoded)');
  }
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptEnvelope(
  plaintext: string,
  masterKeyB64: string,
): Promise<string> {
  const masterKey = await importMasterKey(masterKeyB64);

  // 1) 새 DEK 생성
  const dek = (await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt'],
  )) as CryptoKey;
  const dekRaw = new Uint8Array((await crypto.subtle.exportKey('raw', dek)) as ArrayBuffer);

  // 2) DEK를 KEK로 암호화
  const dekIv = crypto.getRandomValues(new Uint8Array(12));
  const encryptedDek = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: dekIv }, masterKey, dekRaw),
  );

  // 3) 평문을 DEK로 암호화
  const ctIv = crypto.getRandomValues(new Uint8Array(12));
  const encoder = new TextEncoder();
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: ctIv }, dek, encoder.encode(plaintext)),
  );

  // 4) 결합: [version(1) | dek_iv(12) | encrypted_dek_len(2) | encrypted_dek | ct_iv(12) | ciphertext]
  const buf = new Uint8Array(1 + 12 + 2 + encryptedDek.length + 12 + ciphertext.length);
  let offset = 0;
  buf[offset++] = KEK_VERSION;
  buf.set(dekIv, offset); offset += 12;
  buf[offset++] = (encryptedDek.length >> 8) & 0xff;
  buf[offset++] = encryptedDek.length & 0xff;
  buf.set(encryptedDek, offset); offset += encryptedDek.length;
  buf.set(ctIv, offset); offset += 12;
  buf.set(ciphertext, offset);

  return base64Encode(buf);
}

export async function decryptEnvelope(
  payloadB64: string,
  masterKeyB64: string,
): Promise<string> {
  const masterKey = await importMasterKey(masterKeyB64);
  const buf = base64Decode(payloadB64);

  let offset = 0;
  const version = buf[offset++];
  if (version !== KEK_VERSION) {
    throw new Error(`Unsupported KEK version: ${version}`);
  }
  const dekIv = buf.slice(offset, offset + 12); offset += 12;
  const dekLen = (buf[offset++] << 8) | buf[offset++];
  const encryptedDek = buf.slice(offset, offset + dekLen); offset += dekLen;
  const ctIv = buf.slice(offset, offset + 12); offset += 12;
  const ciphertext = buf.slice(offset);

  // DEK 복호화
  const dekRaw = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: dekIv }, masterKey, encryptedDek),
  );
  const dek = await crypto.subtle.importKey('raw', dekRaw, 'AES-GCM', false, [
    'decrypt',
  ]);

  // 평문 복호화
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: ctIv },
    dek,
    ciphertext,
  );
  return new TextDecoder().decode(plaintext);
}

// ───── base64 헬퍼 ─────
function base64Encode(buf: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
  return btoa(bin);
}

function base64Decode(s: string): Uint8Array {
  const bin = atob(s);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf;
}
