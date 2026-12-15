/**
 * 요청/응답 JSON 본문 전체를 훑어 PII를 마스킹·복원한다.
 *
 * v0.2.0까지는 `messages[].content`의 텍스트(와 Anthropic `system`)만 검사했다.
 * 그래서 다음 경로로 PII가 그대로 나갔다 (tests/tool-scan.test.ts가 재현):
 *   - Anthropic `tool_result` 블록 (DB 조회 결과 등 — 실무에서 PII가 가장 많이 실리는 곳)
 *   - Anthropic `tool_use.input`, OpenAI `tool_calls[].function.arguments` (이전 턴의 도구 호출 인자)
 *   - Anthropic `document` 블록의 텍스트
 *   - `metadata`, `tools[].description` 등 그 밖의 모든 필드
 *
 * 방식: 특정 필드를 골라 읽지 않고 본문 전체를 순회한다. API에 새 필드가 생겨도 빠지지 않게 하려는 것.
 *   - `messages`·`system` 아래 문자열 → 전체 탐지 (Stage 1 + NER)
 *   - 그 밖의 문자열·모든 숫자 → Stage 1만 (번호류. 도구 정의 문구에 NER을 돌리면 오탐만 늘어난다)
 *   - `arguments`(JSON 문자열) → 파싱해서 안쪽 값을 같은 규칙으로 검사한 뒤 다시 직렬화
 *   - 숫자 값 → 문자열로 보고 검사, 가려지면 토큰 문자열로 바뀐다 (`{"card": 4532015112830366}`)
 *
 * 검사하지 않는 것 (응답 헤더 `X-KrPII-Unscanned`로 알린다):
 *   - base64 이미지·PDF·오디오, `data:` URL — 텍스트가 아니다
 *   - `thinking` 블록 — 서명(signature)이 붙어 있어 고치면 API가 거절한다.
 *     모델이 만든 내용이고 응답 복원도 하지 않으므로 원본 PII가 들어 있지 않다.
 */

import type { Env, PiiMatch } from '../types';
import { detectMany, type DetectionMode } from './detection';
import type { MaskingSession } from './masking';

/** 값이 아니라 프로토콜 식별자인 키 — 검사하지 않는다 */
const SKIP_KEYS = new Set([
  'type', 'role', 'id', 'tool_use_id', 'tool_call_id', 'model', 'media_type', 'signature',
  'cache_control', 'stop_reason', 'stop_sequence', 'index', 'stream', 'format', 'detail',
  'finish_reason', 'object', 'system_fingerprint',
]);

interface Leaf {
  text: string;
  deep: boolean;
  apply(masked: string): void;
}

export interface BodyPlan {
  leaves: Leaf[];
  /** `arguments` JSON 문자열을 다시 직렬화하는 작업 (안쪽부터) */
  finalize: Array<() => void>;
  unscanned: Set<string>;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** 검사할 수 없는 바이너리 값이면 그 종류를 돌려준다 */
function binaryKind(parent: Obj, key: string, value: unknown): string | null {
  if (typeof value === 'string' && value.startsWith('data:')) {
    return value.slice(5, value.indexOf(';') > 0 ? value.indexOf(';') : 30) || 'data-url';
  }
  if (key === 'data' && (parent.type === 'base64' || 'format' in parent)) {
    return String(parent.media_type ?? parent.format ?? 'binary');
  }
  if (key === 'file_data') return 'file';
  return null;
}

export function planBody(body: unknown): BodyPlan {
  const plan: BodyPlan = { leaves: [], finalize: [], unscanned: new Set() };
  if (!isObj(body)) return plan;
  for (const [k, v] of Object.entries(body)) visit(body, k, v, k === 'messages' || k === 'system', plan);
  return plan;
}

function visit(parent: Obj | unknown[], key: string | number, value: unknown, deep: boolean, plan: BodyPlan): void {
  const set = (v: unknown) => {
    (parent as Record<string | number, unknown>)[key] = v;
  };

  if (typeof key === 'string' && isObj(parent)) {
    if (SKIP_KEYS.has(key)) return;
    // 메시지 작성자 이름(OpenAI messages[].name)은 검사, 도구 이름은 건너뜀
    if (key === 'name' && !('role' in parent)) return;
    if (parent.type === 'thinking' || parent.type === 'redacted_thinking') {
      plan.unscanned.add('thinking');
      return;
    }
    const bin = binaryKind(parent, key, value);
    if (bin) {
      plan.unscanned.add(bin);
      return;
    }
  }

  if (typeof value === 'string') {
    if (value.startsWith('data:')) {
      plan.unscanned.add(binaryKind({}, '', value) ?? 'data-url');
      return;
    }
    if (key === 'arguments') {
      const parsed = tryParseJson(value);
      if (parsed !== undefined && typeof parsed === 'object' && parsed !== null) {
        const box = { v: parsed };
        const before = JSON.stringify(parsed);
        visit(box, 'value', parsed, deep, plan); // 'value'는 SKIP_KEYS에 없음
        plan.finalize.push(() => {
          const after = JSON.stringify(box.v);
          if (after !== before) set(after);
        });
        return;
      }
    }
    if (value.length > 0) plan.leaves.push({ text: value, deep, apply: set });
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    plan.leaves.push({ text: String(value), deep: false, apply: set });
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => visit(value, i, v, deep, plan));
  } else if (isObj(value)) {
    for (const [k, v] of Object.entries(value)) visit(value, k, v, deep, plan);
  }
}

function tryParseJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

export interface MaskBodyResult {
  matches: PiiMatch[];
  unscanned: string[];
}

/** 본문을 제자리에서 마스킹한다. 차단 여부는 호출하는 쪽이 `matches`를 보고 정한다. */
export async function maskRequestBody(
  body: unknown,
  session: MaskingSession,
  mode: DetectionMode,
  env: Env,
): Promise<MaskBodyResult> {
  const plan = planBody(body);
  const found = await detectMany(plan.leaves, mode, env);

  // 1) 본문 순서대로 값을 등록 → 토큰 번호가 본문 순서, 모든 값이 모든 텍스트에 전파됨
  found.forEach((ms) => session.register(ms));
  // 2) 마스킹
  plan.leaves.forEach((leaf, i) => {
    const masked = session.mask(leaf.text, found[i]);
    if (masked !== leaf.text) leaf.apply(masked);
  });
  // 3) arguments JSON 다시 직렬화
  plan.finalize.forEach((f) => f());

  return { matches: found.flat(), unscanned: [...plan.unscanned].sort() };
}

/**
 * 응답 본문의 모든 문자열에서 이 세션의 토큰을 복원한다 (텍스트, 도구 호출 인자 포함).
 * thinking 블록은 복원하지 않는다: 서명 때문에 클라이언트가 다음 턴에 그대로 돌려보내는데,
 * 요청 쪽에서 thinking은 검사하지 않으므로 복원된 원본이 그대로 업스트림에 간다.
 */
export function unmaskResponseBody(value: unknown, session: MaskingSession): unknown {
  if (typeof value === 'string') return session.unmask(value);
  if (Array.isArray(value)) return value.map((v) => unmaskResponseBody(v, session));
  if (!isObj(value)) return value;
  if (value.type === 'thinking' || value.type === 'redacted_thinking') return value;
  const out: Obj = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'signature') {
      out[k] = v;
    } else if (k === 'arguments' && typeof v === 'string') {
      const parsed = tryParseJson(v);
      if (parsed !== undefined && typeof parsed === 'object' && parsed !== null) {
        const restored = JSON.stringify(unmaskResponseBody(parsed, session));
        out[k] = restored === JSON.stringify(parsed) ? v : restored; // 바뀐 게 없으면 원래 문자열 그대로
      } else {
        out[k] = session.unmask(v);
      }
    } else {
      out[k] = unmaskResponseBody(v, session);
    }
  }
  return out;
}
