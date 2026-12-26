/** 텍스트·CSV 읽기와 쓰기 */
import { buildTable } from './table';
import type { Doc, RawSpan, Table, Unit } from './types';

/** 한국어 윈도우 프로그램이 만든 파일은 아직 CP949가 많다. TextDecoder의 euc-kr은 CP949까지 읽는다 */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('euc-kr').decode(bytes);
  }
}

const encode = (s: string) => new TextEncoder().encode(s);
export const fileNameUnit = (name: string): Unit => ({ text: name.replace(/\.[^.]*$/, '').normalize('NFC'), deep: true, place: '파일 이름', found: [] });

// 카카오톡 내보내기: PC "[이름] [오후 3:12] 내용", 휴대폰 "2026년 1월 2일 오후 3:12, 이름 : 내용"
const KAKAO = [
  /^\[([^\]\n]{1,40})\] \[(?:오전|오후|AM|PM)? ?\d{1,2}:\d{2}(?: ?[AP]M)?\] /dgm,
  /^\d{4}[년.] ?\d{1,2}[월.] ?\d{1,2}[일.]? (?:오전|오후) \d{1,2}:\d{2}, ([^:\n]{1,40}?) : /dgm,
  /^(?:\d{4}[년.] ?\d{1,2}[월.] ?\d{1,2}[일.]? (?:오전|오후) \d{1,2}:\d{2}, )?([^\s,][^,\n]{0,39}?)님(?:이 (?:들어왔|나갔)|과 카카오톡 대화)/dgm,
];

export function kakaoSpeakers(text: string): RawSpan[] {
  return KAKAO.flatMap((re) => [...text.matchAll(re)].map((m) => ({ start: m.indices![1][0], end: m.indices![1][1], type: 'PERSON' })));
}

const CHUNK_CHARS = 800;

export function openText(name: string, text: string): Doc {
  // 줄 경계에서만 나눈다. 한 줄 안의 개인정보가 두 덩어리로 갈리지 않게
  const units: Unit[] = [];
  let chunk = '';
  const flush = () => {
    if (!chunk) return;
    const preset = kakaoSpeakers(chunk);
    units.push({ text: chunk, deep: true, found: [], ...(preset.length ? { preset } : {}) });
    chunk = '';
  };
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    if (chunk.length + line.length > CHUNK_CHARS) flush();
    chunk += line;
  }
  flush();
  const ext = /\.[^.]+$/.exec(name)?.[0] ?? '.txt';
  return {
    kind: 'text', name, nameUnit: fileNameUnit(name), units, tables: [], notes: [],
    build: (texts) => ({ bytes: encode(texts.join('')), ext, mime: 'text/plain', notes: [] }),
  };
}

interface CsvCell {
  raw: string;
  value: string;
}

export function parseCsv(text: string, delimiter: string): Array<{ cells: CsvCell[]; eol: string }> {
  const rows: Array<{ cells: CsvCell[]; eol: string }> = [];
  let cells: CsvCell[] = [];
  let i = 0;
  while (i <= text.length) {
    const start = i;
    let value = '';
    if (text[i] === '"') {
      i++;
      while (i < text.length) {
        if (text[i] === '"') {
          if (text[i + 1] !== '"') break;
          i++;
        }
        value += text[i++];
      }
      i++; // 닫는 따옴표
    }
    const rest = i;
    while (i < text.length && text[i] !== delimiter && text[i] !== '\n' && text[i] !== '\r') i++;
    value += text.slice(Math.min(rest, text.length), i);
    cells.push({ raw: text.slice(start, i), value });
    if (text[i] === delimiter) {
      i++;
      continue;
    }
    const eol = text[i] === '\r' && text[i + 1] === '\n' ? '\r\n' : (text[i] ?? '');
    rows.push({ cells, eol });
    cells = [];
    i += eol.length || 1;
    if (i >= text.length) break; // 마지막 줄바꿈 뒤에 빈 행을 만들지 않는다
  }
  return rows;
}

function guessDelimiter(text: string): string {
  const head = text.slice(0, 5000).split(/\r?\n/).slice(0, 10).join('\n').replace(/"[^"]*"/g, '');
  return [',', '\t', ';', '|'].map((d) => [d, head.split(d).length] as const).sort((a, b) => b[1] - a[1])[0][0];
}

export function openCsv(name: string, text: string): Doc {
  const delimiter = guessDelimiter(text);
  const grid = parseCsv(text, delimiter);
  const units: Unit[] = [];
  const rows: Table['rows'] = grid.map((row, index) => ({
    index,
    cells: new Map(row.cells.map((c, i) => {
      const u: Unit = { text: c.value, deep: true, found: [] };
      units.push(u);
      return [i, u];
    })),
  }));
  const quote = (v: string) => (/["\r\n]/.test(v) || v.includes(delimiter) ? `"${v.replaceAll('"', '""')}"` : v);
  return {
    kind: 'csv', name, nameUnit: fileNameUnit(name), units, notes: [],
    tables: [buildTable('', rows)],
    build: (texts) => {
      let i = 0;
      // 바뀌지 않은 칸은 원문 표기(따옴표 등)를 그대로 쓴다
      const body = grid.map((r) => r.cells.map((c) => (texts[i++] === c.value ? c.raw : quote(texts[i - 1]))).join(delimiter) + r.eol).join('');
      // BOM이 없으면 엑셀이 UTF-8 한글을 깨뜨린다
      return { bytes: encode(`\ufeff${body}`), ext: /\.[^.]+$/.exec(name)?.[0] ?? '.csv', mime: 'text/csv', notes: [] };
    },
  };
}
