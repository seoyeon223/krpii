// 단순 정규식 기준선: 체크섬, 주변 키워드, 정규화 없이 형식만 본다.
// 흔히 쓰는 패턴을 모은 것으로, 시험 결과를 보고 고치지 않았다.
//
//   node benchmark/run_regex.mjs 문장.jsonl 예측.jsonl
import { readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

const PATTERNS = [
  ['RRN', /(?<!\d)\d{6}[- ]?[1-4]\d{6}(?!\d)/g],
  ['ARN', /(?<!\d)\d{6}[- ]?[5-8]\d{6}(?!\d)/g],
  ['CREDIT_CARD', /(?<!\d)\d{4}[- ]?\d{4}[- ]?\d{4}[- ]?\d{4}(?!\d)/g],
  ['PHONE', /(?<!\d)0\d{1,2}[-. ]?\d{3,4}[-. ]?\d{4}(?!\d)/g],
  ['BRN', /(?<!\d)\d{3}-\d{2}-\d{5}(?!\d)/g],
  ['DRIVER_LICENSE', /(?<!\d)\d{2}-\d{2}-\d{6}-\d{2}(?!\d)/g],
  ['BANK_ACCOUNT', /(?<!\d)\d{2,6}-\d{2,6}-\d{2,7}(?:-\d{1,3})?(?!\d)/g],
  ['PASSPORT', /(?<![A-Za-z0-9])[A-Z](?:\d{8}|\d{3}[A-Z]\d{4})(?!\d)/g],
  ['EMAIL', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
  // 호칭 앞의 성씨 + 두 글자
  ['PERSON', /(?<![가-힣])[김이박최정강조윤장임한오서신권황안송류전홍고문양손배백허유남심노하곽성차주우구민진지엄채원천방공현함변염여추도소석선설마길][가-힣]{2}(?=\s?(?:님|씨|고객|환자|과장|대리|부장|팀장|사원))/g],
  // 시·도 또는 시·군·구 + 도로명 + 번호
  ['ADDRESS', /(?:[가-힣]{1,5}(?:특별시|광역시|시|도|군|구)?\s){1,3}[가-힣0-9]{1,10}(?:로|길)\s?\d{1,4}(?:-\d{1,4})?(?:,?\s?\d{1,4}동)?(?:\s?\d{1,4}호)?/g],
];

const docs = readFileSync(process.argv[2], 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const detect = (text) => PATTERNS.flatMap(([type, re]) => [...text.matchAll(re)].map((m) => ({ type, start: m.index, end: m.index + m[0].length })));
for (let i = 0; i < 20; i++) detect(docs[i % docs.length].text);
writeFileSync(process.argv[3], docs.map((d) => {
  const t0 = performance.now();
  const found = detect(d.text);
  const ms = performance.now() - t0;
  const cp = (u) => [...d.text.slice(0, u)].length;
  return JSON.stringify({ id: d.id, preds: found.map((p) => ({ ...p, start: cp(p.start), end: cp(p.end) })), ms: +ms.toFixed(4) });
}).join('\n') + '\n');
console.log('regex done');
