#!/usr/bin/env node
/**
 * 설치형 점검: 빌드한 서버(dist/server.js)를 실제 프로세스로 띄우고 목 LLM 서버로 요청을 끝까지 보낸다.
 *   npm run build:wasm && npm run build:node && node scripts/smoke-node.mjs
 * 실제 LLM은 부르지 않는다. 서버 프로세스의 fetch만 목 서버로 돌린다.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(import.meta.url), '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'krpii-smoke-'));
const secrets = join(dir, 'run-secrets');
mkdirSync(secrets);
for (const p of ['openai', 'anthropic', 'gemini']) writeFileSync(join(secrets, `${p}_api_key`), `real-${p}\n`);

const RRN = '800101-1000008';
const NAME = '반석태';
const assets = process.env.KRPII_ASSETS_DIR || join(root, 'src');
const hasModel = existsSync(join(assets, 'ner-model/model.bin'));
const seen = [];
let holdStream = false;
const mock = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : null;
  seen.push({ target: req.headers['x-smoke-target'], auth: req.headers.authorization ?? req.headers['x-api-key'], raw });
  if (body?.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"index":0,"delta":{"content":"안녕"}}]}\n\n');
    setTimeout(() => res.end('data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4}}\n\ndata: [DONE]\n\n'), holdStream ? 500 : 0);
    return;
  }
  const text = `확인: ${body?.messages?.[0]?.content}`;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(req.headers['x-smoke-target']?.includes('anthropic')
    ? { type: 'message', role: 'assistant', content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } }
    : { choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));

const preload = `data:text/javascript,${encodeURIComponent(
  `const real = fetch; globalThis.fetch = (u, i) => real('http://127.0.0.1:${mock.address().port}/', { ...i, headers: { ...i?.headers, 'x-smoke-target': String(u) } });`,
)}`;
const server = spawn(process.execPath, ['--import', preload, join(root, 'dist/server.js')], {
  cwd: dir,
  env: { PATH: process.env.PATH, PORT: String(20_000 + (process.pid % 20_000)), KRPII_DATA_DIR: dir, KRPII_SECRETS_DIR: secrets, KRPII_ASSETS_DIR: assets },
});
let logs = '';
const exited = new Promise((r) => server.once('exit', (code) => r(code)));
server.stdout.on('data', (d) => (logs += d));
server.stderr.on('data', (d) => (logs += d));

const keysFile = join(dir, 'keys.json');
const issue = (...args) =>
  execFileSync(process.execPath, [join(root, 'scripts/create-vkey.mjs'), '--keys-file', keysFile, ...args], { encoding: 'utf8' }).trim();

try {
  for (let i = 0; i < 100 && !logs.includes('name/address'); i++) await new Promise((r) => setTimeout(r, 100));
  const base = logs.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert(base, `서버가 시작되지 않음\n${logs}`);
  const ask = (path, key, body) =>
    fetch(base + path, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', max_tokens: 10, ...body }),
    });
  const prompt = [{ role: 'user', content: `고객 ${NAME}님 ${RRN}` }];

  // 1) 세 제공자: 마스킹 → 전송 → 복원
  for (const [upstream, path] of [['openai', '/v1/chat/completions'], ['gemini', '/v1/chat/completions'], ['anthropic', '/v1/messages']]) {
    const key = issue('--upstream', upstream);
    const res = await ask(path, key, { messages: prompt });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert(text.includes(RRN), `${upstream}: 복원되지 않음`);
    const last = seen.at(-1);
    assert(last.raw.includes('${RRN_001}') && !last.raw.includes(RRN), `${upstream}: 마스킹되지 않음`);
    assert(last.auth.endsWith(`real-${upstream}`), `${upstream}: 다른 키로 보냄`);
  }

  // 2) balanced: 모델이 있으면 이름을 가리고, 없으면 막는다
  const balanced = await ask('/v1/chat/completions', issue('--mode', 'balanced'), { messages: prompt });
  await balanced.text();
  assert.equal(balanced.status, hasModel ? 200 : 503);
  if (hasModel) assert(!seen.at(-1).raw.includes(NAME), 'balanced: 이름이 가려지지 않음');

  // 2-1) 긴 글을 검사하는 동안에도 다른 요청이 멈추지 않는다 (모델은 워커 스레드에서 돈다)
  if (hasModel) {
    const long = Array.from({ length: 200 }, (_, i) => `고객 문의 ${i}번 배송 일정을 확인해 주세요.`).join(' ');
    let done = false;
    const start = performance.now();
    const slow = ask('/v1/chat/completions', issue('--mode', 'balanced'), { messages: [{ role: 'user', content: long }] }).then(async (r) => {
      await r.text();
      done = true;
      return { status: r.status, ms: performance.now() - start };
    });
    let worst = 0;
    while (!done) {
      const t = performance.now();
      await (await fetch(`${base}/health`)).text();
      worst = Math.max(worst, performance.now() - t);
      await new Promise((r) => setTimeout(r, 10));
    }
    const { status, ms } = await slow;
    assert.equal(status, 200);
    console.log(`긴 글 ${long.length}자 검사 ${ms.toFixed(0)}ms, 그동안 다른 요청 최대 ${worst.toFixed(0)}ms`);
    assert(worst < ms / 2, '긴 글을 검사하는 동안 다른 요청이 멈춤');
  }

  // 3) 폐기한 키는 다시 시작하지 않아도 바로 거부된다
  const key = issue();
  const stream = { stream: true, messages: [{ role: 'user', content: '안녕' }] };
  assert((await (await ask('/v1/chat/completions', key, stream)).text()).includes('[DONE]'));
  const before = readFileSync(keysFile, 'utf8');
  const revoked = JSON.parse(before);
  for (const r of Object.values(revoked)) r.status = 'revoked';
  writeFileSync(keysFile, JSON.stringify(revoked));
  assert.equal((await ask('/v1/chat/completions', key, stream)).status, 403);
  writeFileSync(keysFile, before);

  // 4) SIGTERM: 진행 중인 스트림을 끝내고 기록한 뒤 종료한다
  holdStream = true;
  const inflight = await ask('/v1/chat/completions', key, stream);
  server.kill('SIGTERM');
  assert((await inflight.text()).includes('[DONE]'), '종료할 때 스트림이 끊김');
  assert.equal(await exited, 0);

  // 5) 감사 로그와 서버 로그에 원문도 키도 없다
  const audit = readFileSync(join(dir, 'audit.jsonl'), 'utf8');
  const rows = audit.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, hasModel ? 7 : 6);
  assert.equal(rows.at(-1).tokens_out, 4);
  for (const secret of [RRN, NAME, key, 'real-']) assert(!(audit + logs).includes(secret), `기록에 남음: ${secret}`);
  console.log(`설치형 점검 통과 (이름·주소 모델: ${hasModel ? '있음' : '없음'})`);
} catch (err) {
  console.error(logs);
  throw err;
} finally {
  server.kill('SIGKILL');
  mock.close();
  mock.closeAllConnections();
  rmSync(dir, { recursive: true, force: true });
}
