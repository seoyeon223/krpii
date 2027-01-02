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
 * 사용자가 이름을 정하는 자리(`tool_use.input`, `arguments`, `metadata`) 안에서는 아래 예외를 쓰지 않는다.
 * 인자 이름이 우연히 `id`나 `name`이어도 프로토콜 식별자가 아니라 값이기 때문이다.
 *
 * 검사하지 않는 것 (응답 헤더 `X-KrPII-Unscanned`로 알린다):
 *   - base64 이미지·PDF·오디오, base64 `data:` URL — 텍스트가 아니다.
 *     정해진 필드에 있고 값 전체가 base64 모양일 때만 건너뛴다. `data:`로 시작하는 글은 검사한다.
 *   - `thinking` 블록 — 서명(signature)이 붙어 있어 고치면 API가 거절한다.
 *     모델이 만든 내용이고 응답 복원도 하지 않으므로 원본 PII가 들어 있지 않다.
 *   - Gemini `thought_signature` — 모델이 암호화해 준 값이라 한 글자라도 바뀌면 다음 요청이 거절된다.
 *     `extra_content.google` 안에 있고 값 전체가 서명 모양일 때만 건너뛴다.
 */

import type { Env, PiiMatch } from '../types';
import { detectMany, type DetectionMode, type DetectOptions } from './detection';
import type { MaskingSession } from './masking';
import { actionFor } from './policy';

/** 값이 아니라 프로토콜 식별자인 키 — API가 정한 자리에서, 값이 객체나 배열이 아닐 때만 검사하지 않는다 */
const SKIP_KEYS = new Set([
  'type', 'role', 'id', 'tool_use_id', 'tool_call_id', 'model', 'media_type', 'signature',
  'cache_control', 'stop_reason', 'stop_sequence', 'index', 'stream', 'format', 'detail',
  'finish_reason', 'object', 'system_fingerprint',
]);

/** 안쪽 필드 이름을 사용자가 정하는 키. 이 안에서는 SKIP_KEYS 같은 프로토콜 예외를 쓰지 않는다 */
const FREE_FORM_KEYS = new Set(['input', 'arguments', 'metadata']);

/** `data:` URL이 들어가는 필드 (OpenAI `image_url.url`, `file.file_data` 등) */
const DATA_URL_KEYS = new Set(['url', 'image_url', 'file_data']);
const DATA_URL = /^data:([\w.+-]+\/[\w.+-]+)(?:;[\w.-]+=[\w.-]+)*;base64,[A-Za-z0-9+/\s]*={0,2}\s*$/;
const BASE64 = /^[A-Za-z0-9+/\s]+={0,2}\s*$/;
/** Gemini 서명 모양. 공백이 있거나 숫자뿐인 값(주민번호·카드번호 등)은 서명으로 보지 않는다 */
const THOUGHT_SIGNATURE = /^(?=.*[A-Za-z])[A-Za-z0-9+/_-]{16,}={0,2}$/;
const MEDIA_LABEL = /^[\w.+-]+(?:\/[\w.+-]+)?$/;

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

/** 검사할 수 없는 바이너리 값이면 그 종류를 돌려준다. 종류는 응답 헤더에 실리므로 형식이 맞는 값만 쓴다 */
function binaryKind(parent: Obj, key: string, value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (DATA_URL_KEYS.has(key)) {
    const m = DATA_URL.exec(value);
    if (m) return m[1];
  }
  if (key === 'data' && (parent.type === 'base64' || 'format' in parent) && BASE64.test(value)) {
    const kind = String(parent.media_type ?? parent.format);
    return MEDIA_LABEL.test(kind) ? kind : 'binary';
  }
  if (key === 'file_data' && BASE64.test(value)) return 'file';
  return null;
}

export function planBody(body: unknown): BodyPlan {
  const plan: BodyPlan = { leaves: [], finalize: [], unscanned: new Set() };
  if (!isObj(body)) return plan;
  for (const [k, v] of Object.entries(body)) visit(body, k, v, k === 'messages' || k === 'system', false, plan);
  return plan;
}

/** Gemini가 도구 호출·메시지에 붙이는 `extra_content: { google: { thought_signature } }`인지 */
function hasGeminiSignature(key: string, value: unknown): value is { google: Obj } {
  return (
    key === 'extra_content' &&
    isObj(value) &&
    isObj(value.google) &&
    typeof value.google.thought_signature === 'string' &&
    THOUGHT_SIGNATURE.test(value.google.thought_signature)
  );
}

function visit(
  parent: Obj | unknown[],
  key: string | number,
  value: unknown,
  deep: boolean,
  freeForm: boolean,
  plan: BodyPlan,
): void {
  const set = (v: unknown) => {
    (parent as Record<string | number, unknown>)[key] = v;
  };

  if (!freeForm && typeof key === 'string' && isObj(parent)) {
    if (SKIP_KEYS.has(key) && (typeof value !== 'object' || value === null)) return;
    // 메시지 작성자 이름(OpenAI messages[].name)은 검사, 도구 이름은 건너뜀
    if (key === 'name' && typeof value === 'string' && !('role' in parent)) return;
    if (parent.type === 'thinking' || parent.type === 'redacted_thinking') {
      plan.unscanned.add('thinking');
      return;
    }
    if (hasGeminiSignature(key, value)) {
      plan.unscanned.add('thought_signature');
      const { thought_signature: _signature, ...google } = value.google;
      // 서명만 빼고 나머지 필드는 그대로 검사한다. 가려진 값은 원래 객체에 써야 하므로 키별로 방문한다
      for (const [k, v] of Object.entries(value)) if (k !== 'google') visit(value, k, v, deep, false, plan);
      for (const [k, v] of Object.entries(google)) visit(value.google, k, v, deep, false, plan);
      return;
    }
    const bin = binaryKind(parent, key, value);
    if (bin) {
      plan.unscanned.add(bin);
      return;
    }
  }

  const inner = freeForm || (typeof key === 'string' && FREE_FORM_KEYS.has(key));

  if (typeof value === 'string') {
    if (key === 'arguments') {
      const parsed = tryParseJson(value);
      if (parsed !== undefined && typeof parsed === 'object' && parsed !== null) {
        const box = { v: parsed };
        const before = JSON.stringify(parsed);
        visit(box, 'v', parsed, deep, true, plan);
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
    value.forEach((v, i) => visit(value, i, v, deep, inner, plan));
  } else if (isObj(value)) {
    for (const [k, v] of Object.entries(value)) visit(value, k, v, deep, inner, plan);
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
  /** 찾은 것 전부 (정책이 허용한 유형 포함) */
  matches: PiiMatch[];
  /** 실제로 가린 것이 있는지. 있으면 응답에서 복원해야 한다 */
  masked: boolean;
  unscanned: string[];
}

/** 본문을 제자리에서 마스킹한다. 차단 여부는 호출하는 쪽이 `matches`를 보고 정한다. */
export async function maskRequestBody(
  body: unknown,
  session: MaskingSession,
  mode: DetectionMode,
  env: Env,
  opts: DetectOptions = {},
): Promise<MaskBodyResult> {
  const plan = planBody(body);
  // NER 장애 시 NerUnavailableError가 나면 본문은 아직 바뀌지 않은 상태다
  const found = await detectMany(plan.leaves, mode, env, opts);
  const toMask = found.map((ms) => ms.filter((m) => actionFor(opts.policy, m.entity_type) !== 'allow'));

  // 1) 본문 순서대로 값을 등록 → 토큰 번호가 본문 순서, 모든 값이 모든 텍스트에 전파됨
  toMask.forEach((ms) => session.register(ms));
  // 2) 마스킹
  plan.leaves.forEach((leaf, i) => {
    const masked = session.mask(leaf.text, toMask[i]);
    if (masked !== leaf.text) leaf.apply(masked);
  });
  // 3) arguments JSON 다시 직렬화
  plan.finalize.forEach((f) => f());

  return { matches: found.flat(), masked: toMask.some((ms) => ms.length > 0), unscanned: [...plan.unscanned].sort() };
}

/**
 * 응답 본문의 모든 문자열에서 이 세션의 토큰을 복원한다 (텍스트, 도구 호출 인자 포함).
 * thinking 블록은 복원하지 않는다: 서명 때문에 클라이언트가 다음 턴에 그대로 돌려보내는데,
 * 요청 쪽에서 thinking은 검사하지 않으므로 복원된 원본이 그대로 업스트림에 간다.
 * 도구 인자 안쪽은 요청 쪽과 같은 이유로 예외 없이 복원한다.
 */
export function unmaskResponseBody(value: unknown, session: MaskingSession, freeForm = false): unknown {
  if (typeof value === 'string') return session.unmask(value);
  if (Array.isArray(value)) return value.map((v) => unmaskResponseBody(v, session, freeForm));
  if (!isObj(value)) return value;
  if (!freeForm && (value.type === 'thinking' || value.type === 'redacted_thinking')) return value;
  const out: Obj = {};
  for (const [k, v] of Object.entries(value)) {
    if (!freeForm && k === 'signature') {
      out[k] = v;
    } else if (k === 'arguments' && typeof v === 'string') {
      const parsed = tryParseJson(v);
      if (parsed !== undefined && typeof parsed === 'object' && parsed !== null) {
        const restored = JSON.stringify(unmaskResponseBody(parsed, session, true));
        out[k] = restored === JSON.stringify(parsed) ? v : restored; // 바뀐 게 없으면 원래 문자열 그대로
      } else {
        out[k] = session.unmask(v);
      }
    } else {
      out[k] = unmaskResponseBody(v, session, freeForm || FREE_FORM_KEYS.has(k));
    }
  }
  return out;
}
