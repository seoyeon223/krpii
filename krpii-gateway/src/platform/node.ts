/**
 * Node(설치형) 구현.
 *
 *   가상키·정책  KRPII_ADMIN_URL이 있으면 관리자 서비스 (node-admin-client.ts). 없으면 아래 파일
 *                JSON 파일 ({ "vkey:<SHA-256>": VirtualKey }). 요청마다 다시 읽어 폐기가 바로 반영된다
 *   감사 로그    KRPII_ADMIN_URL이 있으면 관리자 서비스 (node-audit-client.ts). 없으면 JSON Lines 파일
 *   실제 LLM 키  시크릿 디렉터리의 파일. 제공자마다 하나 (Docker 시크릿)
 *   rate limit   프로세스 메모리. 게이트웨이를 여러 개 띄우면 프로세스마다 따로 센다
 *   일일 예산    지원하지 않음. 예산이 있는 키는 503 (lib/guards.ts)
 *   데모 경로    두지 않음. 데모 키가 공개돼 있어서 사내 서버에는 맞지 않는다
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';
import type { AuditSink, Env, KeyStore, RateLimiter, Upstream, UpstreamKeys, VirtualKey } from '../types';

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT';

/** 파일이 없으면 등록된 키가 없는 것으로 본다. 깨진 파일은 예외 → 500 (요청을 통과시키지 않는다) */
export function fileKeyStore(path: string): KeyStore {
  return {
    async find(name) {
      let raw: string;
      try {
        raw = await readFile(path, 'utf8');
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
      const all = JSON.parse(raw) as Record<string, VirtualKey>;
      return Object.hasOwn(all, name) ? all[name] : null;
    },
  };
}

export function fileAuditSink(path: string): AuditSink {
  return {
    async write(event) {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, JSON.stringify(event) + '\n', { mode: 0o600 });
    },
  };
}

/** 고정 구간 카운터. 구간이 바뀌면 통째로 비우므로 메모리가 쌓이지 않는다 */
export function memoryRateLimiter(limit: number, periodMs = 60_000, now: () => number = Date.now): RateLimiter {
  let window = -1;
  let counts = new Map<string, number>();
  return {
    async limit({ key }) {
      const current = Math.floor(now() / periodMs);
      if (current !== window) {
        window = current;
        counts = new Map();
      }
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return { success: n <= limit };
    },
  };
}

export function readSecret(dir: string, name: string): string | undefined {
  try {
    return readFileSync(join(dir, name), 'utf8').trim() || undefined;
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
}

/** 시작할 때 한 번 읽는다. 키를 바꾸면 다시 시작해야 한다 */
export function secretFileKeys(dir: string): UpstreamKeys & { available: Upstream[] } {
  const keys = new Map<Upstream, string>();
  for (const upstream of ['openai', 'anthropic', 'gemini'] as const) {
    const value = readSecret(dir, `${upstream}_api_key`);
    // 키가 아닌 것이 들어가면 요청마다 원인 모를 500이나 401이 된다. 시작할 때 알린다 (값은 쓰지 않는다)
    if (value && /[^!-~]/.test(value)) throw new Error(`secret file ${upstream}_api_key is not an API key (contains spaces or other invalid characters)`);
    if (value) keys.set(upstream, value);
  }
  return {
    available: [...keys.keys()],
    async get(vk) {
      const key = keys.get(vk.upstream);
      if (!key) throw new Error(`secret file ${vk.upstream}_api_key is missing or empty`);
      return key;
    },
  };
}

export interface NodeSettings {
  host: string;
  port: number;
  keysFile: string;
  auditFile: string;
  /** 관리자 서비스로 보낼 기록을 잠시 두는 곳 */
  outboxDir: string;
  secretsDir: string;
  rateLimitPerMinute: number;
  /** 이름·주소 모델을 돌릴 스레드 수 */
  nerThreads: number;
  admin: { url: string; pollMs: number; maxStaleMs: number } | null;
}

function positiveInt(name: string, raw: string | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`${name} must be an integer between 1 and ${max}`);
  return n;
}

export function readSettings(vars: NodeJS.ProcessEnv): NodeSettings {
  const dataDir = vars.KRPII_DATA_DIR || 'data';
  return {
    host: vars.HOST || '127.0.0.1',
    port: positiveInt('PORT', vars.PORT, 8787, 65535),
    keysFile: join(dataDir, 'keys.json'),
    auditFile: join(dataDir, 'audit.jsonl'),
    outboxDir: join(dataDir, 'outbox'),
    secretsDir: vars.KRPII_SECRETS_DIR || '/run/secrets',
    rateLimitPerMinute: positiveInt('KRPII_RATE_LIMIT_PER_MINUTE', vars.KRPII_RATE_LIMIT_PER_MINUTE, 60),
    // 코어 하나는 요청 처리에 남긴다
    nerThreads: positiveInt('KRPII_NER_THREADS', vars.KRPII_NER_THREADS, Math.min(4, Math.max(1, availableParallelism() - 1)), 64),
    admin: vars.KRPII_ADMIN_URL
      ? {
          url: vars.KRPII_ADMIN_URL.replace(/\/+$/, ''),
          // 정책 변경은 30초 안에 반영돼야 한다 (주기 + 응답 제한 5초)
          pollMs: 1000 * positiveInt('KRPII_POLICY_POLL_SECONDS', vars.KRPII_POLICY_POLL_SECONDS, 10, 20),
          // 줄일 수만 있다
          maxStaleMs: 1000 * positiveInt('KRPII_POLICY_MAX_STALE_SECONDS', vars.KRPII_POLICY_MAX_STALE_SECONDS, 300, 300),
        }
      : null,
  };
}

export function nodeEnv(vars: NodeJS.ProcessEnv, s: NodeSettings, upstreamKeys: UpstreamKeys, keys: KeyStore, audit: AuditSink): Env {
  return {
    KRPII_VERSION: vars.KRPII_VERSION || 'dev',
    NER_SERVICE_URL: vars.NER_SERVICE_URL || undefined,
    NER_API_KEY: readSecret(s.secretsDir, 'ner_api_key'),
    KRPII_NER_MAX_CHARS: vars.KRPII_NER_MAX_CHARS,
    KRPII_NER_CACHE: vars.KRPII_NER_CACHE,
    KRPII_PRICING: vars.KRPII_PRICING,
    KRPII_DEFAULT_MAX_OUTPUT_TOKENS: vars.KRPII_DEFAULT_MAX_OUTPUT_TOKENS,
    keys,
    upstreamKeys,
    audit,
    rateLimiter: memoryRateLimiter(s.rateLimitPerMinute),
  };
}

/** 응답 뒤에 끝나는 작업(스트림 감사 기록)을 모아, 종료할 때 기다린다 */
export function backgroundTasks() {
  const pending = new Set<Promise<void>>();
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      const tracked: Promise<void> = p.then(
        () => undefined,
        (err) => console.error('background task failed', err),
      ).finally(() => pending.delete(tracked));
      pending.add(tracked);
    },
    passThroughOnException() {},
    props: {},
  };
  return { ctx, idle: async () => void (await Promise.all(pending)) };
}
