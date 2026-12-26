/**
 * 내장 모델 결과 재사용.
 *
 * 채팅 클라이언트는 매 요청에 대화 기록 전체를 다시 보낸다. 같은 메시지를 매번 모델로 검사하면
 * 검사량이 대화 길이의 제곱으로 늘어난다. 그래서 텍스트별 결과를 isolate 메모리에 잠시 둔다.
 *
 * 남기는 것은 HMAC-SHA256 값과 찾은 위치·유형뿐이다. 텍스트와 찾은 값은 남기지 않는다.
 *   - HMAC 키는 isolate마다 새로 만들고 밖으로 내보내지 않는다. 메모리 밖에서는 해시로 텍스트를 추측해 볼 수 없다.
 *   - 가상키마다 따로 쓴다. 섞으면 응답 시간으로 다른 사용자가 같은 글을 보냈는지 알 수 있다.
 *   - KV·D1·Cache API에 쓰지 않는다. isolate가 바뀌면 다시 검사할 뿐이고 결과는 같다.
 */

import type { PiiMatch } from '../types';

type Position = Pick<PiiMatch, 'entity_type' | 'start' | 'end' | 'confidence'>;

/** 메모리 상한. 넘으면 가장 오래 쓰지 않은 것부터 지운다 */
export const MAX_ENTRIES = 2_000;
export const MAX_POSITIONS = 20_000;

const entries = new Map<string, Position[]>(); // Map은 넣은 순서를 지킨다 → 앞쪽이 가장 오래된 것
let positions = 0;
let hmacKey: CryptoKey | null = null;

export function clearNerCache(): void {
  entries.clear();
  positions = 0;
  hmacKey = null;
}

export function nerCacheSnapshot(): string {
  return JSON.stringify([...entries]);
}

export async function nerCacheKey(scope: string, text: string): Promise<string> {
  // Workers는 전역에서 난수를 만들 수 없어서 첫 요청 때 만든다. 다른 요청의 Promise를 기다리지 않도록
  // 완성된 키만 공유한다 (첫 요청 몇 개가 겹치면 키가 바뀌어 재사용을 놓칠 뿐이다)
  hmacKey ??= await crypto.subtle.importKey(
    'raw',
    crypto.getRandomValues(new Uint8Array(32)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const data = new TextEncoder().encode(`${scope.length}:${scope}${text.length}:${text}`);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, data));
  return btoa(String.fromCharCode(...mac));
}

/** `text`는 키를 만들 때 쓴 것과 같아야 한다 (matched_text를 여기서 다시 잘라 낸다) */
export function getCached(key: string, text: string): PiiMatch[] | undefined {
  const hit = entries.get(key);
  if (!hit) return undefined;
  entries.delete(key);
  entries.set(key, hit); // 최근에 쓴 것으로
  return hit.map((p) => ({ ...p, matched_text: text.slice(p.start, p.end), source: 'ner' }));
}

export function putCached(key: string, matches: PiiMatch[]): void {
  if (matches.length > MAX_POSITIONS) return;
  remove(key);
  entries.set(
    key,
    matches.map(({ entity_type, start, end, confidence }) => ({ entity_type, start, end, confidence })),
  );
  positions += matches.length;
  for (const oldest of entries.keys()) {
    if (entries.size <= MAX_ENTRIES && positions <= MAX_POSITIONS) break;
    remove(oldest);
  }
}

function remove(key: string): void {
  positions -= entries.get(key)?.length ?? 0;
  entries.delete(key);
}
