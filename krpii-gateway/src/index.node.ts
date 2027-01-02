/**
 * Node 진입점 (설치형).
 *
 *   npm run build:wasm && npm run build:node && npm run start:node
 *
 * 설정은 환경 변수로 받는다 (platform/node.ts readSettings, SETUP.md "내 서버에서 실행").
 * 이름·주소 모델은 src/ner-model/이 있을 때만 올린다. 없으면 balanced 키는 503을 받는다.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { serve } from '@hono/node-server';
import app from './app';
import { registerLocalNer, type LocalNerSource } from './lib/ner-local';
import { registerStage1Wasm } from './lib/stage1';
import { backgroundTasks, nodeEnv, readSettings, secretFileKeys } from './platform/node';

/** WASM·모델 파일 위치. 빌드 결과는 dist/에 있으므로 기본값은 ../src */
const assets = process.env.KRPII_ASSETS_DIR || join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

async function loadNer(): Promise<boolean> {
  const dir = join(assets, 'ner-model');
  if (!existsSync(join(dir, 'model.bin'))) return false;
  const { createRedactor } = (await import(/* @vite-ignore */ pathToFileURL(join(dir, 'sdk.js')).href)) as Pick<
    LocalNerSource,
    'createRedactor'
  >;
  // workers-types는 실행 중 컴파일을 막으려고 Module 생성자를 abstract로 둔다
  const Module = WebAssembly.Module as unknown as new (bytes: Uint8Array) => WebAssembly.Module;
  registerLocalNer({
    createRedactor,
    model: readFileSync(join(dir, 'model.bin')),
    tokenizer: readFileSync(join(dir, 'tokenizer.bin')),
    wasm: new Module(readFileSync(join(dir, 'engine.wasm'))),
  });
  return true;
}

const settings = readSettings(process.env);
const upstreamKeys = secretFileKeys(settings.secretsDir);
registerStage1Wasm(readFileSync(join(assets, 'wasm', 'krpii_detect_bg.wasm')));
const ner = process.env.NER_SERVICE_URL ? 'server' : (await loadNer()) ? 'built-in' : 'off';

const env = nodeEnv(process.env, settings, upstreamKeys);
const tasks = backgroundTasks();
const server = serve(
  { fetch: (req) => app.fetch(req, env, tasks.ctx), hostname: settings.host, port: settings.port },
  (info) => {
    console.log(`krpii-gateway listening on http://${settings.host}:${info.port}`);
    console.log(`upstream keys: ${upstreamKeys.available.join(', ') || 'none'} | name/address detection: ${ner}`);
  },
);

/** 진행 중인 요청과 감사 기록을 마치고 끝낸다. 10초가 지나면 그냥 끝낸다 */
function shutdown() {
  setTimeout(() => process.exit(1), 10_000).unref();
  server.close(() => void tasks.idle().then(() => process.exit(0)));
  // 응답을 마친 keep-alive 연결은 기다리지 않고 닫는다
  if ('closeIdleConnections' in server) setInterval(() => server.closeIdleConnections(), 100).unref();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
