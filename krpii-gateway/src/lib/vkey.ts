/**
 * 가상키 조회 키.
 *
 * 원본 가상키(kp_...)는 발급할 때 한 번만 보여주고 어디에도 저장하지 않는다.
 * KV에는 SHA-256 해시로 찾는 레코드만 두고, 감사 로그·예산·rate limit·NER 캐시는 별도 ID(vk_...)를 쓴다.
 *
 * 비밀번호와 달리 가상키는 122비트 무작위 값이라 추측 대입이 불가능하다. 느린 해시나 솔트가 필요 없다.
 * scripts/create-vkey.mjs가 같은 계산을 한다 (tests/create-vkey.test.ts가 일치를 확인).
 */
export async function virtualKeyKvName(rawKey: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rawKey)));
  return `vkey:${Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}
