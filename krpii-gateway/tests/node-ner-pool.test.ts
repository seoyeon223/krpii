/** 모델 워커 풀. 실제 모델 대신 명령을 흉내 내는 워커를 쓴다 (실제 모델은 scripts/smoke-node.mjs). */
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NerPool } from '../src/platform/node-ner-pool';

// 텍스트가 곧 명령: wait:<ms>, error, crash. 그 밖에는 스레드 번호를 label로 돌려준다
const FAKE = `
  const { parentPort: p, threadId } = require('node:worker_threads');
  p.on('message', ({ text }) => {
    if (text === 'crash') process.exit(3);
    if (text === 'error') return p.postMessage({ error: 'model error' });
    const ms = text.startsWith('wait:') ? Number(text.slice(5)) : 0;
    setTimeout(() => p.postMessage({ spans: [{ start: 0, end: text.length, label: String(threadId) }] }), ms);
  });
  p.postMessage({ ready: true });`;
const fake = () => new Worker(FAKE, { eval: true });

let pool: NerPool;
beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(async () => {
  await pool?.close();
  vi.restoreAllMocks();
});
const start = async (threads: number, maxQueue = 100, spawn = fake) => (pool = await NerPool.start({ spawn, threads, maxQueue }));

describe('NerPool', () => {
  it('결과가 요청한 텍스트와 짝이 맞고, 여러 스레드에 나눠 맡긴다', async () => {
    await start(2);
    const texts = Array.from({ length: 20 }, (_, i) => 'x'.repeat(i + 1));
    const out = await Promise.all(texts.map((t) => pool.detect(t)));
    expect(out.map(([s]) => s.end)).toEqual(texts.map((t) => t.length));
    expect(new Set(out.map(([s]) => s.label)).size).toBe(2);
  });

  it('한 스레드가 오래 걸려도 다른 스레드가 처리한다', async () => {
    await start(2);
    let slowDone = false;
    const slow = pool.detect('wait:500').then(() => (slowDone = true));
    await pool.detect('a');
    await pool.detect('b');
    expect(slowDone).toBe(false);
    await slow;
  });

  it('모델 오류는 그 작업만 실패시킨다', async () => {
    await start(1);
    const bad = pool.detect('error');
    const good = pool.detect('ok');
    await expect(bad).rejects.toThrow('model error');
    expect(await good).toHaveLength(1);
  });

  it('스레드가 죽으면 하던 작업은 실패하고, 다음 작업에서 다시 띄운다', async () => {
    const spawn = vi.fn(fake);
    await start(1, 100, spawn);
    await expect(pool.detect('crash')).rejects.toThrow('code 3');
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(await pool.detect('ok')).toHaveLength(1);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('마지막 스레드가 죽으면 기다리던 작업도 끝낸다 (멈춰 있지 않는다)', async () => {
    await start(1);
    const results = await Promise.allSettled([pool.detect('crash'), pool.detect('a'), pool.detect('b')]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
  });

  it('대기열이 차면 바로 거부하고, 비면 다시 받는다', async () => {
    await start(1, 1);
    const running = pool.detect('wait:50');
    const waiting = pool.detect('a');
    await expect(pool.detect('b')).rejects.toThrow('queue is full');
    await Promise.all([running, waiting]);
    expect(await pool.detect('c')).toHaveLength(1);
  });

  it('모델을 올리지 못하면 시작이 실패한다', async () => {
    const broken = () => new Worker("throw new Error('no model')", { eval: true });
    await expect(NerPool.start({ spawn: broken, threads: 2, maxQueue: 1 })).rejects.toThrow('no model');
  });
});
