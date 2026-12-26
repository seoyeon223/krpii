#!/usr/bin/env node
/**
 * 내장 이름·주소 모델 준비 → src/ner-model/ (git에 넣지 않음)
 * 모델은 models/krpii-ner-ko (newmean-ai/pii large를 한국어 문장으로 추가 학습), 엔진·토크나이저는 newmean-ai/pii.
 *
 *   npm run build:ner
 *   NER_MODEL_DIR=/path node scripts/build-ner.mjs   # 미리 받은 파일 사용 (오프라인·사내망)
 *
 * SDK를 그대로 import하지 않는 이유: SDK는 base64로 품은 WASM을 실행 중에 컴파일하는데,
 * Cloudflare Workers는 실행 중 WASM 컴파일을 막는다. 그래서 WASM을 파일로 꺼내 배포 때 컴파일되게 하고,
 * SDK에서 그 한 곳만 바꾼다. 바꿀 자리를 정확히 한 번 찾지 못하면 실패한다 (SDK 버전은 정확히 고정).
 *
 * 모델은 아래 MODEL, 토크나이저는 SDK에 적힌 크기·SHA-256과 비교한다. 실행 중에는 다시 비교하지 않는다.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SIZE = 'large';
/** 모델을 바꾸면 함께 바꾼다 (ner-train/README.md) */
const MODEL = {
  path: 'models/krpii-ner-ko/model_q4e.onnx',
  bytes: 15492704,
  sha256: '428ade7bfbb959443752882e21f6e16a5ec01ef538c7961b64d43851019abb73',
};
const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'node_modules/@newmean-ai/pii/dist');
const out = join(root, 'src/ner-model');
mkdirSync(out, { recursive: true });

const { MODEL_FILES, MODEL_VERSION } = await import(new URL('../node_modules/@newmean-ai/pii/dist/index.js', import.meta.url).href);

function replaceOnce(src, from, to, what) {
  const n = src.split(from).length - 1;
  if (n !== 1) throw new Error(`SDK에서 바꿀 자리(${what})를 ${n}번 찾음. @newmean-ai/pii 버전을 확인하세요.`);
  return src.replace(from, () => to);
}
const find = (prefix) => {
  const hits = readdirSync(dist).filter((f) => f.startsWith(prefix) && f.endsWith('.js'));
  if (hits.length !== 1) throw new Error(`SDK 파일 ${prefix}*.js 를 ${hits.length}개 찾음`);
  return hits[0];
};
const read = (f) => readFileSync(join(dist, f), 'utf8').replace(/\n\/\/# sourceMappingURL=.*\s*$/, '\n');
const HEADER = '// 자동 생성 (scripts/build-ner.mjs). @newmean-ai/pii (Apache-2.0, newmean.ai)를 Workers에서 돌도록 고친 사본.\n';

// 1) 엔진 WASM을 파일로 꺼낸다
const { WASM } = await import(new URL(`../node_modules/@newmean-ai/pii/dist/${find('wasm-simd-')}`, import.meta.url).href);
writeFileSync(join(out, 'engine.wasm'), Buffer.from(WASM, 'base64'));

// 2) 엔진: 실행 중 컴파일 대신, 이미 컴파일된 모듈을 options.wasmModule로 받는다
const builtin = find('builtin-');
let engine = read(builtin);
engine = replaceOnce(engine, /const relaxed = .*;\n.*await import\(.*\n.*WebAssembly\.instantiate\(.*\n/.exec(engine)?.[0] ?? '\0',
  'const instance = new WebAssembly.Instance(options.wasmModule, {});\n', 'WASM 초기화');
writeFileSync(join(out, 'engine.js'), HEADER + engine);

// 3) SDK 본체: 내장 엔진만 쓰고 onnxruntime 경로는 없앤다
const chunk = /from "\.\/(chunk-[\w]+\.js)"/.exec(read('index.js'))?.[1];
if (!chunk) throw new Error('SDK 본체 파일을 찾지 못함');
let sdk = read(chunk);
sdk = replaceOnce(sdk, /const engine = engineName === "builtin" \? .*;\n/.exec(sdk)?.[0] ?? '\0',
  'const engine = await createBuiltinEngine(modelFile.bytes, TAGS.length, options);\n', '엔진 선택');
// 찾은 범위마다 확신 정도(이름표 점수 - O 점수의 최댓값)를 계산해 options.acceptSpan이 버릴지 정하게 한다 (lib/ner-local.ts)
sdk = replaceOnce(sdk, 'const spans = decodeSpans(text, enc, tags, TAGS);\n',
  'const spans = acceptByMargin(text, decodeSpans(text, enc, tags, TAGS), enc, windows, logits, options.acceptSpan);\n', '범위 만들기');
sdk += `
function acceptByMargin(text, spans, enc, windows, logits, accept) {
  if (!accept) return spans;
  const n = TAGS.length;
  const margin = new Float32Array(enc.ids.length).fill(-Infinity);
  windows.forEach((w, k) => {
    for (let j = 0; j < w.ids.length - 2; j++) {
      const base = (j + 1) * n;
      let best = -Infinity;
      for (let t = 1; t < n; t++) best = Math.max(best, logits[k][base + t]);
      margin[w.start + j] = Math.max(margin[w.start + j], best - logits[k][base]);
    }
  });
  return spans.filter((s) => {
    let m = -Infinity;
    enc.offsets.forEach(([a, b], i) => { if (a < s.end && b > s.start) m = Math.max(m, margin[i]); });
    return accept(text, s, m);
  });
}
`;
writeFileSync(join(out, 'sdk.js'), `${HEADER}import { createBuiltinEngine } from "./engine.js";\n${sdk}`);
writeFileSync(join(out, 'sdk.d.ts'), "import type { LocalNerSource } from '../lib/ner-local';\nexport declare const createRedactor: LocalNerSource['createRedactor'];\n");
for (const f of ['LICENSE', 'NOTICE']) copyFileSync(join(dist, '..', f), join(out, f));
copyFileSync(join(root, 'models/krpii-ner-ko/NOTICE.md'), join(out, 'MODEL-NOTICE.md'));

// 4) 모델과 토크나이저 (확장자 .bin → wrangler가 ArrayBuffer로 묶는다)
const base = `https://huggingface.co/newmean-ai/pii-${SIZE}/resolve/v${MODEL_VERSION}/`;
const readIfExists = (path) => {
  try {
    return readFileSync(path);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
};
const sha = (b) => createHash('sha256').update(b).digest('hex');
for (const [name, path, pin] of [
  ['model.bin', join(root, MODEL.path), MODEL],
  ['tokenizer.bin', 'tokenizer.web.json', MODEL_FILES[SIZE].tokenizer],
]) {
  const target = join(out, name);
  const ok = (b) => b !== null && b.length === pin.bytes && sha(b) === pin.sha256;
  if (ok(readIfExists(target))) continue;
  let bytes;
  if (name === 'model.bin') {
    bytes = readFileSync(path);
  } else if (process.env.NER_MODEL_DIR) {
    bytes = readFileSync(join(process.env.NER_MODEL_DIR, path));
  } else {
    const res = await fetch(base + path);
    if (!res.ok) throw new Error(`${base + path}: HTTP ${res.status}`);
    bytes = Buffer.from(await res.arrayBuffer());
  }
  if (!ok(bytes)) throw new Error(`${path}: 크기 또는 SHA-256이 고정값과 다름`);
  // 중간에 끊겨도 반쯤 쓴 파일이 남지 않게, 다 쓴 뒤 이름을 바꾼다
  writeFileSync(`${target}.tmp`, bytes);
  renameSync(`${target}.tmp`, target);
}
console.log(`ner model ready: ${MODEL.path} → src/ner-model/`);
