/**
 * Node 진입점 (설치형).
 *
 *   npm run build:wasm && npm run build:node && npm run start:node
 *
 * 설정은 환경 변수로 받는다 (platform/node.ts readSettings, SETUP.md "내 서버에서 실행").
 * 이름·주소 모델은 src/ner-model/이 있을 때만 올린다. 없으면 balanced 키는 503을 받는다.
 * 모델은 워커 스레드에서 돈다 (platform/node-ner-pool.ts).
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { serve } from '@hono/node-server';
import app from './app';
import { registerLocalNer } from './lib/ner-local';
import { registerStage1Wasm } from './lib/stage1';
import { backgroundTasks, fileAuditSink, fileKeyStore, nodeEnv, readSecret, readSettings, secretFileKeys } from './platform/node';
import { AdminKeyStore } from './platform/node-admin-client';
import { AdminAuditSink } from './platform/node-audit-client';
import { NerPool } from './platform/node-ner-pool';
import type { AuditSink, KeyStore } from './types';

/** WASM·모델 파일 위치. 빌드 결과는 dist/에 있으므로 기본값은 ../src */
const assets = process.env.KRPII_ASSETS_DIR || join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

/** 기다리는 검사가 이보다 많으면 503. 끝없이 쌓여 메모리를 쓰고 모두가 늦어지는 것을 막는다 */
const NER_MAX_QUEUE = 100;

async function loadNer(threads: number): Promise<boolean> {
  const modelDir = join(assets, 'ner-model');
  if (!existsSync(join(modelDir, 'model.bin'))) return false;
  const script = new URL('./ner-worker.js', import.meta.url);
  const pool = await NerPool.start({
    spawn: () => new Worker(script, { workerData: { modelDir }, env: {} }),
    threads,
    maxQueue: NER_MAX_QUEUE,
  });
  registerLocalNer(async () => pool);
  return true;
}

const settings = readSettings(process.env);
const upstreamKeys = secretFileKeys(settings.secretsDir);
registerStage1Wasm(readFileSync(join(assets, 'wasm', 'krpii_detect_bg.wasm')));
const ner = process.env.NER_SERVICE_URL ? 'server' : (await loadNer(settings.nerThreads)) ? `built-in (${settings.nerThreads} threads)` : 'off';

async function openStores(): Promise<{ keys: KeyStore; audit: AuditSink; close: () => Promise<void> }> {
  if (!settings.admin) return { keys: fileKeyStore(settings.keysFile), audit: fileAuditSink(settings.auditFile), close: async () => {} };
  const serviceKey = readSecret(settings.secretsDir, 'internal_service_key');
  if (!serviceKey) throw new Error('KRPII_ADMIN_URL needs the secret file internal_service_key');
  const keys = new AdminKeyStore({ ...settings.admin, serviceKey });
  const audit = new AdminAuditSink({ url: settings.admin.url, serviceKey, dir: settings.outboxDir });
  await Promise.all([keys.start(), audit.start()]);
  return { keys, audit, close: () => audit.stop() };
}

const stores = await openStores();
const env = nodeEnv(process.env, settings, upstreamKeys, stores.keys, stores.audit);
const tasks = backgroundTasks();
const server = serve(
  { fetch: (req) => app.fetch(req, env, tasks.ctx), hostname: settings.host, port: settings.port },
  (info) => {
    console.log(`krpii-gateway listening on http://${settings.host}:${info.port}`);
    console.log(`upstream keys: ${upstreamKeys.available.join(', ') || 'none'} | keys: ${settings.admin ? 'admin service' : 'file'} | name/address detection: ${ner}`);
  },
);

/** 진행 중인 요청과 감사 기록을 마치고 끝낸다. 10초가 지나면 그냥 끝낸다 */
function shutdown() {
  setTimeout(() => process.exit(1), 10_000).unref();
  server.close(() => void tasks.idle().then(stores.close).then(() => process.exit(0)));
  // 응답을 마친 keep-alive 연결은 기다리지 않고 닫는다
  if ('closeIdleConnections' in server) setInterval(() => server.closeIdleConnections(), 100).unref();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
