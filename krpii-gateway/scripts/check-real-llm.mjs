#!/usr/bin/env node
/**
 * 실제 LLM으로 확인한다. 가짜 개인정보만 보내고, 제공자마다 짧은 요청 3건을 쓴다 (요금 발생).
 *   ./init-secrets.sh                      LLM 키를 secrets/에 저장
 *   cd krpii-gateway && npm run build:wasm && npm run build:node && node scripts/check-real-llm.mjs
 *
 * 빌드한 서버를 띄우고, 제공자로 나가는 본문을 프로세스 안에서 가로채 원문이 없는지도 확인한다.
 * 모델을 바꾸려면 KRPII_CHECK_OPENAI_MODEL, KRPII_CHECK_ANTHROPIC_MODEL, KRPII_CHECK_GEMINI_MODEL.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(import.meta.url), '..', '..');
const secrets = resolve(process.env.KRPII_SECRETS_DIR || join(root, '..', 'secrets'));
const MODELS = {
  openai: process.env.KRPII_CHECK_OPENAI_MODEL || 'gpt-4o-mini',
  anthropic: process.env.KRPII_CHECK_ANTHROPIC_MODEL || 'claude-haiku-5-5',
  gemini: process.env.KRPII_CHECK_GEMINI_MODEL || 'gemini-3.8-flash',
};
const secret = (p) => (existsSync(join(secrets, `${p}_api_key`)) ? readFileSync(join(secrets, `${p}_api_key`), 'utf8').trim() : '');
const providers = Object.keys(MODELS).filter(secret);
if (!providers.length) {
  console.error('저장소의 secrets/(또는 KRPII_SECRETS_DIR)에 LLM 키가 없습니다. 먼저 ./init-secrets.sh 를 실행하세요.');
  process.exit(2);
}

const PII = ['800101-1000008', '010-1234-5678', 'hong@example.com']; // 모두 가짜
const dir = mkdtempSync(join(tmpdir(), 'krpii-real-'));
const sentFile = join(dir, 'sent.jsonl');
const preload = `data:text/javascript,${encodeURIComponent(
  "import { appendFileSync } from 'node:fs'; const real = fetch; globalThis.fetch = (u, i) => { appendFileSync(process.env.KRPII_CHECK_SENT, JSON.stringify({ u: String(u), body: i?.body }) + '\\n'); return real(u, i); };",
)}`;
const port = 20_000 + (process.pid % 20_000);
const { PATH, NODE_OPTIONS = '' } = process.env;
const server = spawn(process.execPath, ['--import', preload, join(root, 'dist/server.js')], {
  cwd: dir, env: { PATH, NODE_OPTIONS, KRPII_CHECK_SENT: sentFile, PORT: String(port), KRPII_DATA_DIR: dir, KRPII_SECRETS_DIR: secrets, KRPII_ASSETS_DIR: join(root, 'src') },
});
let logs = '';
server.stdout.on('data', (d) => (logs += d));
server.stderr.on('data', (d) => (logs += d));
const base = `http://127.0.0.1:${port}`;

/** SSE에서 글자만 모은다 (OpenAI, Anthropic 공통) */
const streamText = (raw) =>
  raw.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)))
    .map((e) => e.choices?.[0]?.delta?.content ?? e.delta?.text ?? '').join('');

async function ask(provider, key, prompt, stream) {
  const anthropic = provider === 'anthropic';
  const t = performance.now();
  const res = await fetch(base + (anthropic ? '/v1/messages' : '/v1/chat/completions'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: MODELS[provider], [provider === 'openai' ? 'max_completion_tokens' : 'max_tokens']: 300, stream, messages: [{ role: 'user', content: prompt }] }),
  });
  const raw = await res.text();
  // 오류 본문은 제공자가 쓴 것이다. 키 일부가 들어 있을 수 있어 종류만 보여준다
  if (res.status !== 200) {
    const hint = { 401: '키가 잘못됐거나 폐기됨', 404: '모델 이름을 확인', 429: '사용량이나 잔액 한도', 503: '제공자가 붐빔, 잠시 뒤 다시', 529: '제공자가 붐빔, 잠시 뒤 다시' }[res.status];
    throw new Error(`응답 ${res.status}${hint ? ` ${hint}` : ''} (${raw.match(/"(?:type|code|status)":\s*"([\w.-]+)"/g)?.join(', ') ?? '내용 없음'})`);
  }
  const json = stream ? null : JSON.parse(raw);
  return { text: stream ? streamText(raw) : (json.choices?.[0]?.message?.content ?? json.content?.map((b) => b.text ?? '').join('')), ms: Math.round(performance.now() - t),
    downgraded: res.headers.get('x-krpii-downgraded') !== null, sent: JSON.parse(readFileSync(sentFile, 'utf8').trim().split('\n').at(-1)) };
}

let failed = 0;
try {
  for (let i = 0; i < 100 && !(await fetch(`${base}/health`).then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 100));
  const repeat = `다음 세 값을 한 줄에 하나씩, 글자 하나도 바꾸지 말고 그대로 다시 써 주세요.\n${PII.join('\n')}`;
  for (const provider of providers) {
    const key = execFileSync(process.execPath, [join(root, 'scripts/create-vkey.mjs'), '--keys-file', join(dir, 'keys.json'), '--upstream', provider], { encoding: 'utf8' }).trim();
    for (const [name, prompt, stream] of [['일반, 개인정보 있음', repeat, false], ['스트리밍, 개인정보 있음', repeat, true], ['스트리밍, 개인정보 없음', '한국의 수도를 한 단어로 답해 주세요.', true]]) {
      try {
        const r = await ask(provider, key, prompt, stream);
        assert(r.sent.u.startsWith('https://'), '제공자 주소가 아님');
        for (const v of PII) assert(!r.sent.body.includes(v), '원문이 제공자로 나감');
        if (prompt === repeat) {
          assert(r.sent.body.includes('${RRN_001}'), '토큰이 없음');
          assert(PII.every((v) => r.text.includes(v)), '답변에서 원문으로 복원되지 않음 (모델이 토큰을 바꿨을 수 있음)');
        } else {
          assert(r.text.includes('서울'), '스트리밍 답변이 비었거나 다름');
          assert(!r.downgraded, '개인정보가 없는데 스트리밍이 꺼짐');
        }
        console.log(`통과  ${provider} ${MODELS[provider]}  ${name}  ${r.ms}ms`);
      } catch (err) {
        failed++;
        console.log(`실패  ${provider} ${MODELS[provider]}  ${name}  ${err.message}`);
      }
    }
  }
  const kept = logs + readFileSync(join(dir, 'audit.jsonl'), 'utf8');
  for (const v of [...PII, ...providers.map(secret)]) assert(!kept.includes(v), '로그에 원문이나 키가 남음');
  console.log('로그와 감사 기록에 원문과 키 없음');
} finally {
  server.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
}
for (const p of Object.keys(MODELS)) if (!providers.includes(p)) console.log(`건너뜀 ${p} (키 없음)`);
process.exit(failed ? 1 : 0);
