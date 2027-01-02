/**
 * 이름·주소 모델을 워커 스레드에서 돌리는 풀 (설치형).
 *
 * 모델 추론은 글자 수에 비례해 CPU를 쓰는 동기 작업이다. 메인 스레드에서 돌리면 긴 글 하나를 검사하는 동안
 * (10,000자에 약 3초) 다른 모든 요청이 멈춘다. 스레드마다 모델을 하나씩 올리고 한 번에 텍스트 하나를 맡긴다.
 *
 * 실패는 모두 예외로 끝난다. 호출하는 쪽(lib/detection.ts)이 요청을 막는다 (fail-closed).
 */

import type { Worker } from 'node:worker_threads';
import type { LocalRedactor, NerSpan } from '../lib/ner-local';

/** 메인 → 워커 */
export interface NerJobMessage {
  text: string;
}
/** 워커 → 메인. ready는 모델을 다 올렸을 때 한 번 */
export type NerWorkerMessage = { ready: true } | { spans: NerSpan[] } | { error: string };

export interface NerPoolOptions {
  spawn: () => Worker;
  threads: number;
  /** 빈 스레드를 기다리는 작업의 최대 수. 넘으면 바로 거부한다 */
  maxQueue: number;
}

interface Job {
  text: string;
  resolve(spans: NerSpan[]): void;
  reject(err: Error): void;
}

interface Slot {
  worker: Worker | null;
  ready: boolean;
  job: Job | null;
}

export class NerPool implements LocalRedactor {
  private readonly slots: Slot[];
  private readonly queue: Job[] = [];
  private closed = false;

  private constructor(private readonly opts: NerPoolOptions) {
    this.slots = Array.from({ length: opts.threads }, () => ({ worker: null, ready: false, job: null }));
  }

  /** 모든 스레드가 모델을 올릴 때까지 기다린다. 하나라도 실패하면 예외 (서버를 시작하지 않는다) */
  static async start(opts: NerPoolOptions): Promise<NerPool> {
    const pool = new NerPool(opts);
    try {
      await Promise.all(pool.slots.map((s) => pool.launch(s)));
    } catch (err) {
      await pool.close();
      throw err;
    }
    return pool;
  }

  detect(text: string): Promise<NerSpan[]> {
    if (this.closed) return Promise.reject(new Error('NER pool is closed'));
    return new Promise((resolve, reject) => {
      if (this.queue.length >= this.opts.maxQueue && !this.slots.some((s) => s.ready && !s.job)) {
        reject(new Error(`NER queue is full (${this.opts.maxQueue} waiting)`));
        return;
      }
      this.queue.push({ text, resolve, reject });
      // 죽은 스레드는 다음 작업이 올 때 다시 띄운다. 바로 띄우면 계속 실패할 때 무한히 반복한다
      for (const s of this.slots) if (!s.worker) this.launch(s).catch(() => {});
      this.dispatch();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(this.slots.map((s) => s.worker?.terminate()));
  }

  private launch(slot: Slot): Promise<void> {
    return new Promise((resolve, reject) => {
      const worker = this.opts.spawn();
      slot.worker = worker;
      slot.ready = false;
      let gone = false;
      const die = (err: Error) => {
        if (gone) return; // error 다음에 exit이 또 온다
        gone = true;
        const job = slot.job;
        slot.worker = null;
        slot.ready = false;
        slot.job = null;
        void worker.terminate();
        if (!this.closed) console.error('NER worker stopped:', err.message);
        job?.reject(err);
        reject(err);
        // 남은 스레드가 없으면 기다리던 작업도 처리할 수 없다
        if (this.slots.every((s) => !s.worker)) for (const q of this.queue.splice(0)) q.reject(err);
      };
      worker.on('message', (msg: NerWorkerMessage) => {
        if (gone) return;
        if ('ready' in msg) {
          slot.ready = true;
          resolve();
        } else {
          const job = slot.job;
          slot.job = null;
          if ('error' in msg) job?.reject(new Error(msg.error));
          else job?.resolve(msg.spans);
        }
        this.dispatch();
      });
      worker.on('error', (err) => die(err instanceof Error ? err : new Error(String(err))));
      worker.on('exit', (code) => die(new Error(`NER worker exited with code ${code}`)));
    });
  }

  private dispatch(): void {
    for (const slot of this.slots) {
      if (!slot.worker || !slot.ready || slot.job) continue;
      const job = this.queue.shift();
      if (!job) return;
      slot.job = job;
      slot.worker.postMessage({ text: job.text } satisfies NerJobMessage);
    }
  }
}
