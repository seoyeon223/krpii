#!/usr/bin/env node
/**
 * dist/를 파일 하나(dist/krpii-offline.html)로 합친다. 내려받아 두 번 누르면 인터넷 없이 열린다.
 * 스크립트·스타일은 해시로만 허용하고 connect-src를 막아서, 이 파일은 어디로도 요청을 보낼 수 없다.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const dist = new URL('../dist/', import.meta.url);
const read = (p) => readFileSync(new URL(p, dist));
const assets = readdirSync(new URL('assets/', dist));
const one = (re) => {
  const hits = assets.filter((f) => re.test(f));
  if (hits.length !== 1) throw new Error(`${re}: ${hits.length}개 (${hits})`);
  return read(`assets/${hits[0]}`);
};
const hash = (s) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;
function replaceOnce(src, re, to) {
  if ((src.match(new RegExp(re, 'g')) ?? []).length !== 1) throw new Error(`${re}: 정확히 한 번 있어야 함`);
  return src.replace(re, () => to);
}

const js = one(/^index-.*\.js$/).toString().replaceAll('</script', '<\\/script');
const css = one(/^index-.*\.css$/).toString();
const embedded = Object.entries({ stage1: /^krpii_detect_bg-.*\.wasm$/, engine: /^engine-.*\.wasm$/, model: /^model-.*\.bin$/, tokenizer: /^tokenizer-.*\.bin$/ })
  .map(([name, re]) => `<script type="text/plain" id="asset-${name}">${one(re).toString('base64')}</script>`)
  .join('\n');
const notices = ['krpii-ner-ko-NOTICE', 'newmean-pii-LICENSE', 'newmean-pii-NOTICE'].map((f) => read(`${f}.txt`).toString()).join('\n\n').replaceAll('--', '- -');

let html = read('index.html').toString();
html = replaceOnce(html, /<script type="module"[^>]*><\/script>/, '');
html = replaceOnce(html, /<link rel="stylesheet"[^>]*>/, `<style>${css}</style>`);
html = replaceOnce(html, /content="default-src[^"]*"/,
  `content="default-src 'none'; script-src ${hash(js)} 'wasm-unsafe-eval'; worker-src blob:; style-src ${hash(css)}; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'"`);
html = replaceOnce(html, /<\/body>/, `${embedded}\n<script type="module">${js}</script>\n</body>`);
html += `\n<!-- 이름·주소 모델과 엔진의 고지\n${notices}\n-->\n`;
writeFileSync(new URL('krpii-offline.html', dist), html);
console.log(`dist/krpii-offline.html ${(html.length / 1e6).toFixed(1)}MB`);
