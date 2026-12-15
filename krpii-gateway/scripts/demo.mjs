#!/usr/bin/env node
/**
 * 마스킹 → LLM → 복원 흐름을 터미널에서 보여주는 오프라인 데모.
 * 실제 LLM 대신 토큰을 그대로 되돌려주는 mock 응답을 쓴다 (API 키 불필요).
 * 탐지·마스킹·복원은 게이트웨이와 같은 krpii-detect WASM이 한다.
 *
 *   npm run build:wasm && node scripts/demo.mjs
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const wasmDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'wasm');
const { initSync, mask_text, unmask_text } = await import(pathToFileURL(join(wasmDir, 'krpii_detect.js')).href);
initSync({ module: readFileSync(join(wasmDir, 'krpii_detect_bg.wasm')) });

const c = { dim: '\x1b[2m', b: '\x1b[1m', red: '\x1b[31m', grn: '\x1b[32m', yel: '\x1b[33m', cyan: '\x1b[36m', x: '\x1b[0m' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hl = (s, color) => s.replace(/\$\{[A-Z_]+_\d{3}\}/g, (t) => `${color}${t}${c.x}`);

const prompt =
  '환자 주민번호 800101-1000008, 연락처 010-2345-6789 입니다. ' +
  '카드 4532-0151-1283-0366 결제 취소 안내문을 써줘.';

console.log(`${c.b}① 사용자 앱이 보낸 프롬프트${c.x}`);
console.log(`   ${prompt.replace(/(800101-1000008|010-2345-6789|4532-0151-1283-0366)/g, `${c.red}$1${c.x}`)}\n`);
await sleep(1200);

const { text: masked, mapping } = JSON.parse(mask_text(prompt));
console.log(`${c.b}② 게이트웨이 → LLM ${c.dim}(원문 PII는 게이트웨이 밖으로 나가지 않음)${c.x}`);
console.log(`   ${hl(masked, c.yel)}\n`);
await sleep(1200);

const llm =
  '본인 확인(${RRN_001}) 완료. 카드 ${CREDIT_CARD_001} 결제 취소가 접수되었으며, ' +
  '결과는 ${PHONE_MOBILE_001}로 안내드립니다.';
console.log(`${c.b}③ LLM 응답 ${c.dim}(mock — 토큰을 그대로 사용)${c.x}`);
console.log(`   ${hl(llm, c.yel)}\n`);
await sleep(1200);

console.log(`${c.b}④ 게이트웨이가 복원해서 사용자 앱에 반환${c.x}`);
console.log(`   ${c.grn}${unmask_text(llm, JSON.stringify(mapping))}${c.x}\n`);
console.log(`${c.dim}   매핑 ${Object.keys(mapping).length}건은 이 요청의 메모리에만 있다가 응답과 함께 사라짐${c.x}`);
