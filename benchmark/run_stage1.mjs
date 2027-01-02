// Stage 1 (krpii-detect Rust → WASM) 예측 생성.
// 게이트웨이가 배포하는 것과 같은 WASM 산출물(krpii-gateway/src/wasm)을 그대로 호출한다.
//
//   (cd krpii-gateway && npm run build:wasm)
//   node benchmark/run_stage1.mjs [dataset.jsonl] [out.jsonl]

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const here = dirname(fileURLToPath(import.meta.url));
const wasmDir = join(here, '..', 'krpii-gateway', 'src', 'wasm');
const { initSync, detect_text } = await import(
  new URL(`file:///${join(wasmDir, 'krpii_detect.js').replace(/\\/g, '/')}`).href
);
initSync({ module: readFileSync(join(wasmDir, 'krpii_detect_bg.wasm')) });

const inPath = process.argv[2] ?? join(here, 'data', 'dataset.jsonl');
const outPath = process.argv[3] ?? join(here, 'results', 'preds_stage1.jsonl');
const docs = readFileSync(inPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

// 워밍업 (인스턴스화/정규식 컴파일 비용 제외)
for (let i = 0; i < 20; i++) detect_text(docs[i % docs.length].text);

const lines = [];
const times = [];
for (const d of docs) {
  const t0 = performance.now();
  const preds = JSON.parse(detect_text(d.text));
  times.push(performance.now() - t0);
  lines.push(
    JSON.stringify({
      id: d.id,
      preds: preds.map((p) => ({ type: p.entity_type, start: p.start, end: p.end })),
      ...(process.env.BENCH_MS && { ms: +times.at(-1).toFixed(4) }), // 매번 달라지므로 저장소의 결과에는 넣지 않는다
    }),
  );
}
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, lines.join('\n') + '\n');

times.sort((a, b) => a - b);
const q = (p) => times[Math.min(times.length - 1, Math.floor(p * times.length))].toFixed(3);
const avgLen = docs.reduce((s, d) => s + d.text.length, 0) / docs.length;
const latency = { docs: docs.length, avg_chars: Math.round(avgLen), p50_ms: q(0.5), p95_ms: q(0.95), p99_ms: q(0.99) };
writeFileSync(join(dirname(outPath), 'latency_stage1.json'), JSON.stringify(latency, null, 2) + '\n');
console.log('stage1 done', latency);
