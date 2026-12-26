/**
 * 탐지 워커 묶음.
 *
 * 워커를 blob으로 만드는 이유(?worker&inline): blob 워커는 페이지의 CSP를 물려받는다. 별도 파일로 띄우면
 * 헤더를 못 바꾸는 GitHub Pages에서는 워커에 CSP가 적용되지 않는다. 모델은 메인 스레드가 받아 넘긴다.
 */
import engineUrl from '@gateway/ner-model/engine.wasm?url';
import modelUrl from '@gateway/ner-model/model.bin?url';
import tokenizerUrl from '@gateway/ner-model/tokenizer.bin?url';
import stage1Url from '@gateway/wasm/krpii_detect_bg.wasm?url';
import type { Detector } from './core/types';
import type { EngineAssets } from './engine';
import DetectWorker from './worker?worker&inline';

const BATCH_CHARS = 600;

/** 한 파일 버전(scripts/standalone.mjs)은 같은 이름의 태그 안에 base64로 품고 있다 */
async function asset(name: keyof EngineAssets, url: string): Promise<Uint8Array> {
  const embedded = document.getElementById(`asset-${name}`)?.textContent;
  if (embedded) return Uint8Array.from(atob(embedded), (c) => c.charCodeAt(0));
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

class Client {
  private readonly worker = new DetectWorker();
  private readonly waiting = new Map<number, { resolve(v: any): void; reject(e: Error): void }>();
  private seq = 0;

  constructor() {
    this.worker.onmessage = (e) => {
      const w = this.waiting.get(e.data.id);
      this.waiting.delete(e.data.id);
      if (e.data.error) w?.reject(new Error(e.data.error));
      else w?.resolve(e.data.result);
    };
    this.worker.onerror = (e) => {
      for (const w of this.waiting.values()) w.reject(new Error(e.message || 'worker error'));
      this.waiting.clear();
    };
  }

  call(body: object): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.worker.postMessage({ id, ...body });
    });
  }
}

export async function createDetector(): Promise<Detector> {
  const [stage1, engine, model, tokenizer] = await Promise.all([
    asset('stage1', stage1Url),
    asset('engine', engineUrl),
    asset('model', modelUrl),
    asset('tokenizer', tokenizerUrl),
  ]);
  // 컴파일은 여기서 한 번만 하고 워커에는 완성된 모듈을 넘긴다. 워커가 메시지로 받은 바이트를 코드로 바꾸지 않는다
  const init: EngineAssets = {
    stage1: await WebAssembly.compile(stage1 as BufferSource),
    engine: await WebAssembly.compile(engine as BufferSource),
    model,
    tokenizer,
  };
  const size = Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 2) - 1));
  const clients = Array.from({ length: size }, () => new Client());
  await Promise.all(clients.map((c) => c.call({ init })));

  return async (items, onProgress, signal) => {
    const batches: number[][] = [];
    let chars = Infinity;
    items.forEach((it, i) => {
      if (chars + it.text.length > BATCH_CHARS) {
        batches.push([]);
        chars = 0;
      }
      batches[batches.length - 1].push(i);
      chars += it.text.length;
    });
    const total = items.reduce((n, it) => n + it.text.length, 0) || 1;
    const out = new Array(items.length);
    let next = 0;
    let done = 0;
    // 하나라도 실패하면 전체를 실패로 돌린다. 일부만 검사한 파일을 내려받게 하지 않는다
    await Promise.all(
      clients.map(async (c) => {
        while (next < batches.length) {
          signal?.throwIfAborted();
          const batch = batches[next++];
          const found = await c.call({ items: batch.map((i) => items[i]) });
          batch.forEach((i, k) => (out[i] = found[k]));
          done += batch.reduce((n, i) => n + items[i].text.length, 0);
          onProgress?.(done / total);
        }
      }),
    );
    signal?.throwIfAborted();
    return out;
  };
}
