/** 이름·주소 모델을 올리고 텍스트를 하나씩 검사하는 워커 스레드 (platform/node-ner-pool.ts) */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import { createLocalRedactor, type LocalNerSource } from './lib/ner-local';
import type { NerJobMessage, NerWorkerMessage } from './platform/node-ner-pool';

const port = parentPort!;
const send = (msg: NerWorkerMessage) => port.postMessage(msg);

const { modelDir } = workerData as { modelDir: string };
const file = (name: string) => readFileSync(join(modelDir, name));
const { createRedactor } = (await import(/* @vite-ignore */ pathToFileURL(join(modelDir, 'sdk.js')).href)) as Pick<
  LocalNerSource,
  'createRedactor'
>;
// workers-types는 실행 중 컴파일을 막으려고 Module 생성자를 abstract로 둔다
const Module = WebAssembly.Module as unknown as new (bytes: Uint8Array) => WebAssembly.Module;
const model = await createLocalRedactor({
  createRedactor,
  model: file('model.bin'),
  tokenizer: file('tokenizer.bin'),
  wasm: new Module(file('engine.wasm')),
});

port.on('message', async ({ text }: NerJobMessage) => {
  try {
    const spans = await model.detect(text);
    send({ spans: spans.map(({ start, end, label }) => ({ start, end, label })) });
  } catch (err) {
    send({ error: err instanceof Error ? err.message : String(err) });
  }
});
send({ ready: true });
