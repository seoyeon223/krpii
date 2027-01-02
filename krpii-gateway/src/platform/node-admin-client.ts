/**
 * 관리자 서비스의 내부 API에서 가상키와 팀 정책을 받아 온다 (설치형).
 *
 * 전체를 주기적으로 받아 메모리에 두고 쓴다. 요청마다 부르지 않으므로 지연이 없고, 정책 변경과 키 폐기가
 * 한 주기(기본 10초) 안에 반영된다.
 *
 * 마지막으로 받은 지 maxStale(기본이자 최대 5분)을 넘으면 모든 요청을 막는다. 그사이 폐기된 키나 강해진
 * 정책을 모른 채 계속 통과시키지 않기 위해서다. 아직 한 번도 받지 못했을 때도 막는다.
 */

import type { KeyStore, Policy, VirtualKey } from '../types';
import { KeyStoreUnavailableError } from '../types';

export interface AdminClientOptions {
  url: string;
  serviceKey: string;
  pollMs: number;
  maxStaleMs: number;
  fetch?: typeof fetch;
  /** 시계를 바꿔도 흔들리지 않는 시간 (ms) */
  now?: () => number;
}

const FETCH_TIMEOUT_MS = 5000;
const UPSTREAMS = new Set(['openai', 'anthropic', 'gemini']);
const MODES = new Set(['fast', 'balanced']);
const ACTIONS = new Set(['allow', 'mask', 'block']);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * 응답 전체를 확인한 뒤에만 바꾼다. 일부만 맞는 응답을 쓰면 정책이 빠진 팀이 기본값(마스킹)으로 약해진다.
 * 오류 메시지에 값을 넣지 않는다.
 */
export function parseConfig(raw: unknown): Map<string, VirtualKey> {
  if (!isObj(raw) || !isObj(raw.policies) || !Array.isArray(raw.keys)) throw new Error('invalid config: shape');
  const policies = new Map<string, Policy>();
  for (const [team, p] of Object.entries(raw.policies)) {
    if (!isObj(p) || !Object.values(p).every((a) => ACTIONS.has(a as string))) throw new Error('invalid config: policy');
    policies.set(team, p as Policy);
  }
  const keys = new Map<string, VirtualKey>();
  for (const k of raw.keys) {
    if (!isObj(k) || typeof k.key_hash !== 'string' || !/^[0-9a-f]{64}$/.test(k.key_hash)) throw new Error('invalid config: key');
    const policy = policies.get(k.team_id as string);
    if (!policy) throw new Error('invalid config: key without team policy');
    if (typeof k.id !== 'string' || !UPSTREAMS.has(k.upstream as string) || !MODES.has(k.detection_mode as string)) {
      throw new Error('invalid config: key');
    }
    keys.set(`vkey:${k.key_hash}`, {
      id: k.id,
      user_id: k.team_id as string,
      upstream: k.upstream as VirtualKey['upstream'],
      detection_mode: k.detection_mode as VirtualKey['detection_mode'],
      ner_fail_open: k.ner_fail_open === true,
      block_on_pii: false,
      policy,
      daily_budget_microcents: null,
      status: 'active',
    });
  }
  return keys;
}

export class AdminKeyStore implements KeyStore {
  private keys: Map<string, VirtualKey> | null = null;
  private etag: string | null = null;
  private syncedAt = Number.NEGATIVE_INFINITY;
  private failing = false;
  private timer: NodeJS.Timeout | undefined;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly opts: AdminClientOptions) {
    this.fetch = opts.fetch ?? globalThis.fetch;
    this.now = opts.now ?? (() => performance.now());
  }

  /** 첫 번째 시도를 마치면 돌아온다. 실패해도 계속 시도하고, 그동안 요청은 막힌다 */
  async start(): Promise<void> {
    await this.sync();
    const loop = () => {
      this.timer = setTimeout(() => void this.sync().then(loop), this.opts.pollMs).unref();
    };
    loop();
  }

  stop(): void {
    clearTimeout(this.timer);
  }

  async find(name: string): Promise<VirtualKey | null> {
    if (!this.keys || this.now() - this.syncedAt > this.opts.maxStaleMs) throw new KeyStoreUnavailableError();
    return this.keys.get(name) ?? null;
  }

  async sync(): Promise<void> {
    // 응답을 만든 뒤에 바뀐 내용은 모르므로, 받은 때가 아니라 요청한 때부터 센다
    const startedAt = this.now();
    try {
      const res = await this.fetch(`${this.opts.url}/internal/config`, {
        headers: {
          Authorization: `Bearer ${this.opts.serviceKey}`,
          ...(this.etag ? { 'If-None-Match': this.etag } : {}),
        },
        redirect: 'error', // 서비스 키를 다른 곳에 보내지 않는다
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (res.status === 304 && this.keys) {
        await res.body?.cancel();
      } else if (res.status === 200) {
        this.keys = parseConfig(await res.json());
        this.etag = res.headers.get('etag');
      } else {
        await res.body?.cancel();
        throw new Error(`admin service responded ${res.status}`);
      }
      this.syncedAt = startedAt;
      if (this.failing) console.log('policy sync recovered');
      this.failing = false;
    } catch (err) {
      // 끊긴 동안 같은 로그를 계속 남기지 않는다
      if (!this.failing) console.error('policy sync failed, using the last copy until it expires:', String(err));
      this.failing = true;
    }
  }
}
