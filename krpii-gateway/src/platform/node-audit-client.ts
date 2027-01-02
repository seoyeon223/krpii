/**
 * 요청 기록을 관리자 서비스로 보낸다 (설치형).
 *
 * 먼저 디스크(outbox/)에 쓰고 뒤에서 묶어 보낸다. 응답은 기다리지 않고, 관리자 서비스가 멈추거나 게이트웨이가
 * 죽어도 기록이 남는다. 관리자 서비스가 저장했다고 답한 뒤에만 지운다. 답을 못 받으면 같은 것을 다시 보내며,
 * 받는 쪽이 request_id로 한 번만 저장한다.
 *
 *   current.jsonl        지금 쓰는 파일
 *   <시각>-<id>.jsonl    보내는 중인 파일
 *   rejected.jsonl       관리자 서비스가 거부한 기록. 지우지 않으므로 직접 확인해야 한다
 *
 * outbox는 게이트웨이 프로세스마다 따로 둔다.
 */

import { appendFile, mkdir, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { AuditEvent, AuditSink } from '../types';

export interface AuditClientOptions {
  url: string;
  serviceKey: string;
  dir: string;
  intervalMs?: number;
  fetch?: typeof fetch;
}

const FETCH_TIMEOUT_MS = 5000;
/** 관리자 서비스는 한 번에 1,000건까지 받는다 */
const BATCH = 500;
const INT_MAX = 2 ** 31 - 1;
const SEGMENT = /^\d+-[0-9a-f-]+\.jsonl$/;

/** 숫자가 아니면 null. usage는 LLM 응답에서 온 값이라 글이 들어 있을 수도 있다 */
const int = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? Math.min(v as number, INT_MAX) : null);

/** 저장할 항목만 골라 담는다. 팀과 제공자는 관리자 서비스가 키에서 찾는다 */
export function toRequestLog(e: AuditEvent) {
  return {
    request_id: e.request_id,
    occurred_at_ms: e.ts,
    virtual_key_id: e.virtual_key_id,
    model: e.model,
    pii_counts: Object.fromEntries(e.pii_summary.map((p) => [p.type, Math.min(p.count, 1_000_000)])),
    status: e.status,
    blocked_reason: e.blocked_reason,
    latency_ms: int(e.latency_ms) ?? 0, // 시계가 뒤로 가면 음수가 된다
    tokens_in: int(e.tokens_in),
    tokens_out: int(e.tokens_out),
  };
}

export class AdminAuditSink implements AuditSink {
  private files: Promise<unknown> = Promise.resolve();
  private sending: Promise<void> | null = null;
  private failing = false;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly fetch: typeof fetch;
  private readonly current: string;

  constructor(private readonly opts: AuditClientOptions) {
    this.fetch = opts.fetch ?? globalThis.fetch;
    this.current = join(opts.dir, 'current.jsonl');
  }

  async start(): Promise<void> {
    await mkdir(this.opts.dir, { recursive: true, mode: 0o700 });
    const loop = () => {
      if (this.stopped) return;
      this.timer = setTimeout(() => void this.flush().then(loop), this.opts.intervalMs ?? 1000).unref();
    };
    loop();
  }

  /** 마지막으로 한 번 보내 본다. 실패하면 디스크에 남아 다음에 시작할 때 보낸다 */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.sending;
    await this.flush();
  }

  /** 디스크에 쓰지 못하면 예외 → 그 요청은 500. 기록 없이 응답하지 않는다 */
  write(event: AuditEvent): Promise<void> {
    // 줄바꿈을 앞에 둔다. 앞 기록이 쓰다 말았어도(디스크 부족, 강제 종료) 이 기록과 이어 붙지 않는다
    const line = '\n' + JSON.stringify(toRequestLog(event));
    return this.locked(() => appendFile(this.current, line, { mode: 0o600 }));
  }

  flush(): Promise<void> {
    this.sending ??= this.send().finally(() => (this.sending = null));
    return this.sending;
  }

  /** 쓰기와 이름 바꾸기를 하나씩 한다. 보내는 파일에 새 기록이 들어가면 함께 지워진다 */
  private locked<T>(task: () => Promise<T>): Promise<T> {
    const run = this.files.then(task);
    this.files = run.catch(() => undefined);
    return run;
  }

  private async send(): Promise<void> {
    try {
      let segments = await this.segments();
      if (segments.length === 0) {
        await this.locked(async () => {
          if (await size(this.current)) await rename(this.current, join(this.opts.dir, `${Date.now()}-${randomUUID()}.jsonl`));
        });
        segments = await this.segments();
      }
      for (const name of segments) await this.sendSegment(join(this.opts.dir, name));
      if (this.failing && segments.length) {
        console.log('request log delivery recovered');
        this.failing = false;
      }
    } catch (err) {
      if (!this.failing) console.error('request log delivery failed, keeping records on disk:', String(err));
      this.failing = true;
    }
  }

  private async segments(): Promise<string[]> {
    return (await readdir(this.opts.dir)).filter((f) => SEGMENT.test(f)).sort();
  }

  private async sendSegment(path: string): Promise<void> {
    const lines = (await readFile(path, 'utf8')).split('\n').filter(Boolean);
    const rejected: string[] = [];
    for (let i = 0; i < lines.length; i += BATCH) {
      const batch = lines.slice(i, i + BATCH);
      // 쓰다 만 줄은 null로 보내 거부된 것으로 돌려받는다
      const bad = await this.post(batch.map(parse));
      rejected.push(...bad.map((n) => batch[n]));
    }
    if (rejected.length) {
      await appendFile(join(this.opts.dir, 'rejected.jsonl'), rejected.join('\n') + '\n', { mode: 0o600 });
      console.error(`${rejected.length} request logs were rejected by the admin service, see outbox/rejected.jsonl`);
    }
    await unlink(path);
  }

  private async post(rows: unknown[]): Promise<number[]> {
    const res = await this.fetch(`${this.opts.url}/internal/request-logs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.opts.serviceKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(rows),
      redirect: 'error', // 서비스 키를 다른 곳에 보내지 않는다
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`admin service responded ${res.status}`);
    }
    const { rejected } = (await res.json()) as { rejected?: unknown };
    if (!Array.isArray(rejected) || !rejected.every((n) => Number.isInteger(n) && n >= 0 && n < rows.length)) {
      throw new Error('invalid response');
    }
    return rejected;
  }
}

function parse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

async function size(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
}
