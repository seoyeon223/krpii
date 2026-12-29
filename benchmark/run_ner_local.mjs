// 내장 이름·주소 모델(newmean-ai/pii small) 예측 생성 + Stage 1과 병합.
// 게이트웨이의 detection.ts를 그대로 묶어서 부른다 (balanced 모드, NER 서버 없음).
//
//   (cd krpii-gateway && npm run build:wasm && npm run build:ner)
//   node benchmark/run_ner_local.mjs [dataset.jsonl] [out.jsonl]

import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const gw = join(here, '..', 'krpii-gateway');
const esbuild = createRequire(join(gw, 'package.json'))('esbuild');
const { outputFiles } = await esbuild.build({
  stdin: {
    contents: `export { detectPii } from './src/lib/detection';
      export { registerStage1Wasm } from './src/lib/stage1';
      export { registerLocalNer } from './src/lib/ner-local';
      export { createRedactor } from './src/ner-model/sdk.js';`,
    resolveDir: gw,
  },
  bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'error',
});
const lib = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
const read = (p) => readFileSync(join(gw, 'src', p));
lib.registerStage1Wasm(read('wasm/krpii_detect_bg.wasm'));
lib.registerLocalNer({
  createRedactor: lib.createRedactor,
  model: read('ner-model/model.bin'),
  tokenizer: read('ner-model/tokenizer.bin'),
  wasm: new WebAssembly.Module(read('ner-model/engine.wasm')),
});

const inPath = process.argv[2] ?? join(here, 'data', 'dataset.jsonl');
const outPath = process.argv[3] ?? join(here, 'results', 'preds_stage1_ner_local.jsonl');
const docs = readFileSync(inPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
await lib.detectPii('워밍업 문장입니다.', 'balanced', {});

const lines = [];
const times = [];
for (const [i, d] of docs.entries()) {
  const t0 = performance.now();
  const preds = await lib.detectPii(d.text, 'balanced', {});
  times.push(performance.now() - t0);
  // score.py와 같은 단위(코드 포인트)로 바꾼다
  const cp = (u) => [...d.text.slice(0, u)].length;
  lines.push(JSON.stringify({ id: d.id ?? i, preds: preds.map((p) => ({ type: p.entity_type, start: cp(p.start), end: cp(p.end) })), ...(process.env.BENCH_MS && { ms: +times.at(-1).toFixed(3) }) }));
}
writeFileSync(outPath, lines.join('\n') + '\n');
times.sort((a, b) => a - b);
const q = (p) => times[Math.min(times.length - 1, Math.floor(p * times.length))].toFixed(1);
const chars = docs.reduce((s, d) => s + d.text.length, 0);
console.log('ner local done', { docs: docs.length, p50_ms: q(0.5), p95_ms: q(0.95), ms_per_char: (times.reduce((a, b) => a + b, 0) / chars).toFixed(2) });
