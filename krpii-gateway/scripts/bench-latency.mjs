#!/usr/bin/env node
/**
 * 게이트웨이가 더하는 지연을 잰다. 빌드한 서버를 실제 프로세스로 띄우고, 같은 문서를 목 LLM에 직접 보낸 시간과
 * 게이트웨이를 거쳐 보낸 시간을 번갈아 잰 뒤 둘의 차이를 낸다.
 *   npm run build:wasm && npm run build:node && node scripts/bench-latency.mjs [dataset.jsonl] [요청 수]
 *
 * 관리자 서비스 자리에도 목 서버를 둔다. 키·정책 확인과 요청 기록 전송(1초마다)은 설치본과 같은 코드로 돈다.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Agent, createServer, request } from 'node:http';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';

const KEYS = { fast: `kp_${'a'.repeat(32)}`, balanced: `kp_${'b'.repeat(32)}` };
const SERVICE_KEY = 'k'.repeat(48);

if (!isMainThread) {
  // 목 LLM과 목 관리자 서비스. 재는 쪽과 스레드를 나눠 서로 기다리게 하지 않는다
  const config = JSON.stringify({
    keys: Object.entries(KEYS).map(([mode, key]) => ({
      id: mode, key_hash: createHash('sha256').update(key).digest('hex'), team_id: 't', upstream: 'openai', detection_mode: mode, ner_fail_open: false,
    })),
    policies: { t: {} }, // 모든 유형 마스킹: 탐지·치환·복원을 다 거친다
  });
  const answer = JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: '확인했습니다.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 5 } });
  let logged = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url === '/internal/config') return res.end(config);
    if (req.url === '/internal/request-logs') {
      logged += JSON.parse(raw).length ?? 0;
      return res.end('{"rejected":[]}');
    }
    if (req.url === '/logged') return res.end(String(logged));
    res.end(answer);
  }).listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
} else {
  const root = join(fileURLToPath(import.meta.url), '..', '..');
  const data = process.argv[2] ?? join(root, '..', 'benchmark', 'data', 'dataset.jsonl');
  const n = Number(process.argv[3] ?? 1000);
  const texts = readFileSync(data, 'utf8').trim().split('\n').map((l) => JSON.parse(l).text);
  const assets = process.env.KRPII_ASSETS_DIR || join(root, 'src');
  const dir = mkdtempSync(join(tmpdir(), 'krpii-bench-'));
  writeFileSync(join(dir, 'openai_api_key'), 'sk-mock');
  writeFileSync(join(dir, 'internal_service_key'), SERVICE_KEY);

  const mock = new Worker(fileURLToPath(import.meta.url));
  const [mockPort] = await once(mock, 'message');
  const port = 20_000 + (process.pid % 20_000);
  const preload = `data:text/javascript,${encodeURIComponent(
    `const real = fetch; globalThis.fetch = (u, i) => String(u).startsWith('https://') ? real('http://127.0.0.1:${mockPort}/llm', i) : real(u, i);`,
  )}`;
  const server = spawn(process.execPath, ['--import', preload, join(root, 'dist/server.js')], {
    cwd: dir, stdio: ['ignore', 'ignore', 'inherit'],
    env: { PATH: process.env.PATH, PORT: String(port), KRPII_ADMIN_URL: `http://127.0.0.1:${mockPort}`, KRPII_SECRETS_DIR: dir, KRPII_DATA_DIR: dir, KRPII_ASSETS_DIR: assets, KRPII_RATE_LIMIT_PER_MINUTE: '1000000' },
  });

  const agent = new Agent({ keepAlive: true });
  /** 본문을 끝까지 받은 시간(ms)과 상태 코드 */
  const post = (toPort, key, text) =>
    new Promise((resolve, reject) => {
      const body = JSON.stringify({ model: 'bench', messages: [{ role: 'user', content: text }] });
      const t0 = performance.now();
      const req = request({ agent, host: '127.0.0.1', port: toPort, path: '/v1/chat/completions', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: `Bearer ${key}` } }, (res) => {
        res.resume().on('end', () => (res.statusCode === 200 ? resolve(performance.now() - t0) : reject(new Error(`응답 ${res.statusCode}`))));
      });
      req.on('error', reject).end(body);
    });
  const q = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))].toFixed(1);

  try {
    for (let i = 0; i < 150; i++) {
      if (await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const chars = texts.slice(0, n).reduce((s, t) => s + t.length, 0) / Math.min(n, texts.length);
    console.log(`${cpus()[0].model}, 코어 ${cpus().length}개, Node ${process.version}, ${process.platform}\n`);
    console.log('| 모드 | 글 길이 | 동시 요청 | 요청 수 | 직접 p50 / p95 | 게이트웨이 p50 / p95 | 추가 지연 p50 | 추가 지연 p95 |\n|---|---|---|---|---|---|---|---|');
    const modes = ['fast', ...(existsSync(join(assets, 'ner-model/model.bin')) ? ['balanced'] : [])];
    for (const mode of modes) {
      for (let i = 0; i < 50; i++) await post(port, KEYS[mode], `워밍업 ${i}번 문장입니다`);
      // 마지막 줄은 긴 글. 모델 검사 시간은 글자 수에 비례한다
      for (const [parallel, count, length] of [[1, n, 0], [10, n, 0], [1, Math.ceil(n / 20), 1000]]) {
        const direct = [], through = [], added = [];
        let next = 0;
        // 같은 문서가 다시 나오면 balanced는 저장해 둔 결과를 쓰므로(ner-cache), 실행마다 다른 문장을 붙인다
        const worker = async () => {
          while (next < count) {
            const i = next++;
            let text = `접수 ${parallel}-${length}-${i}. ${texts[i % texts.length]}`;
            for (let k = 1; text.length < length; k++) text += ` ${texts[(i * 20 + k) % texts.length]}`;
            const d = await post(mockPort, '-', text);
            const g = await post(port, KEYS[mode], text);
            direct.push(d); through.push(g); added.push(g - d);
          }
        };
        await Promise.all(Array.from({ length: parallel }, worker));
        console.log(`| ${mode} | ${length ? `약 ${length}자` : `평균 ${Math.round(chars)}자`} | ${parallel} | ${count} | ${q(direct, 0.5)} / ${q(direct, 0.95)}ms | ${q(through, 0.5)} / ${q(through, 0.95)}ms | ${q(added, 0.5)}ms | **${q(added, 0.95)}ms** |`);
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
    console.log(`\n요청 기록 ${await (await fetch(`http://127.0.0.1:${mockPort}/logged`)).text()}건이 관리자 서비스로 전송됨`);
  } finally {
    server.kill('SIGKILL');
    await mock.terminate();
    agent.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
}
