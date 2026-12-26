import { canonicalType } from './kinds';
import { inferColumns } from './table';
import { Masking, type Choices } from './masking';
import { decodeText, openCsv, openText } from './textfile';
import { FileError, type Detector, type Doc, type RawSpan, type Unit } from './types';
import { findLeftovers, openXlsx } from './xlsx';

export const MAX_BYTES = 50 * 1024 * 1024;

export function openFile(name: string, bytes: Uint8Array): Doc {
  const ext = /\.([^.]+)$/.exec(name.toLowerCase())?.[1] ?? '';
  if (bytes.length > MAX_BYTES) throw new FileError('50MB가 넘는 파일은 아직 처리하지 못합니다. 파일을 나눠서 넣어 주세요.');
  if (ext === 'xlsx') return openXlsx(name, bytes);
  if (ext === 'csv' || ext === 'tsv') return openCsv(name, decodeText(bytes));
  if (['txt', 'md', 'log'].includes(ext)) return openText(name, decodeText(bytes));
  if (['xls', 'xlsm', 'xlsb'].includes(ext)) {
    throw new FileError(`.${ext} 파일은 아직 처리하지 못합니다. 엑셀에서 "다른 이름으로 저장 → Excel 통합 문서(.xlsx)"로 바꿔서 넣어 주세요.`);
  }
  throw new FileError('지금은 엑셀(.xlsx), CSV, 텍스트(.txt) 파일만 처리합니다.');
}

/** 모델이 이름에 붙여서 찾는 관계·직함. 떼지 않으면 "배우자 김서연"과 "김서연"이 다른 사람이 된다 */
const ROLE = /^(?:배우자|남편|아내|어머니|아버지|모친|부친|자녀|아들|딸|보호자|담당자?|고객|회원|환자|대표|팀장|과장|부장|차장|대리)\s+(?=[가-힣]{2})/;
/** 흔한 성으로 시작하는 석 자 이상. 머리글 줄에서는 이 모양만 이름으로 믿는다 */
const FULL_NAME = /^[김이박최정강조윤장임한오서신권황안송전홍유고문양손배백허남심노하곽성차주우구민류나진지엄채원천방공현함변염여추도소석선설마길연위표명기반왕금옥육인맹제모탁국어은편용][가-힣]{2,3}$/;

/** 주문·고객 표에 흔한데 모델이 이름으로 잘못 보는 말. 일반적인 단어는 게이트웨이의 name-filter.ts에 있다 */
const NOT_NAMES = new Set(['부재', '문앞', '경비실', '택배', '배송', '재방문', '단골', '신규']);

function refine(u: Unit, spans: RawSpan[]): RawSpan[] {
  return spans.flatMap((s) => {
    if (s.type !== 'PERSON') return [s];
    const value = u.text.slice(s.start, s.end);
    if (NOT_NAMES.has(value)) return [];
    if (u.title && !FULL_NAME.test(value)) return [];
    return [{ ...s, start: s.start + (ROLE.exec(value)?.[0].length ?? 0) }];
  });
}

const worthDeep = (text: string) => /[가-힣]|[A-Za-z]{2}/.test(text);

export async function analyze(doc: Doc, detector: Detector, onProgress?: (ratio: number) => void, signal?: AbortSignal): Promise<void> {
  // 같은 내용의 칸은 한 번만 검사한다
  const groups = new Map<string, { prefix: string; text: string; deep: boolean; units: Unit[] }>();
  for (const u of [...doc.units, doc.nameUnit]) {
    if (u.label || u.whole || u.column?.rule || u.text.trim().length < 2) continue;
    const prefix = u.context ? `${u.context}: ` : '';
    const deep = u.deep && worthDeep(u.text);
    const key = `${deep}|${prefix}|${u.text}`;
    const g = groups.get(key);
    if (g) g.units.push(u);
    else groups.set(key, { prefix, text: u.text, deep, units: [u] });
  }
  const list = [...groups.values()];
  const found = await detector(list.map((g) => ({ text: g.prefix + g.text, deep: g.deep })), onProgress, signal);
  if (found.length !== list.length || found.some((f) => !f)) throw new Error('검사 결과가 빠졌습니다');
  list.forEach((g, i) => {
    const spans = found[i].flatMap((s): RawSpan[] => {
      const start = Math.max(0, s.start - g.prefix.length);
      const end = s.end - g.prefix.length;
      return end > start ? [{ start, end, type: canonicalType(s.type) }] : [];
    });
    for (const u of g.units) u.found = refine(u, spans);
  });
  for (const t of doc.tables) inferColumns(t);
}

/** 파일 이름은 밑줄로 이어져 있어 모델이 잘 못 읽지만, 본문에서 찾은 값이 여기에도 적용된다 */
export const allUnits = (doc: Doc): Unit[] => [...doc.units, doc.nameUnit];

export interface Exported {
  name: string;
  bytes: Uint8Array;
  mime: string;
  notes: string[];
  /** 가리기로 했는데 결과 파일 어딘가에 남은 값. 비어 있어야 정상이다 */
  leftovers: string[];
}

export function exportDoc(doc: Doc, choices: Choices): Exported {
  const masking = new Masking(allUnits(doc), choices);
  const texts = doc.units.map((u) => masking.render(u));
  const out = doc.build(texts);
  const base = masking.render(doc.nameUnit).replace(/[\\/:*?"<>|●]+/g, '').trim() || '파일';
  const values = new Set<string>();
  for (const [u, pieces] of masking.pieces) for (const p of pieces) if (p.masked) values.add(u.text.slice(p.start, p.end));
  // 사용자가 그대로 두기로 한 칸에 있는 같은 값은 남아 있는 것이 맞다
  const leftovers = doc.kind === 'xlsx' ? findLeftovers(out.bytes, values).filter((v) => !texts.some((t) => t.includes(v))) : [];
  return { name: `${base}_가림${out.ext}`, bytes: out.bytes, mime: out.mime, notes: out.notes, leftovers };
}
