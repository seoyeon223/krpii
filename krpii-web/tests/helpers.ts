import { readFileSync } from 'node:fs';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { analyze, exportDoc, openFile } from '../src/core/analyze';
import type { Choices } from '../src/core/masking';
import { detect, initEngine } from '../src/engine';

// jsdom의 URL은 file:을 다르게 다뤄서 경로 문자열을 쓴다. 준비: krpii-gateway에서 build:wasm, build:ner
const bin = (p: string) => new Uint8Array(readFileSync(`${process.cwd()}/../krpii-gateway/src/${p}`));

export const loadEngine = () =>
  initEngine({ stage1: new WebAssembly.Module(bin('wasm/krpii_detect_bg.wasm')), engine: new WebAssembly.Module(bin('ner-model/engine.wasm')), model: bin('ner-model/model.bin'), tokenizer: bin('ner-model/tokenizer.bin') });

export const defaults = (): Choices => ({ kept: new Set(), words: [], style: 'label' });

export async function run(name: string, content: string | Uint8Array, tweak?: (d: ReturnType<typeof openFile>, c: Choices) => void) {
  const doc = openFile(name, typeof content === 'string' ? strToU8(content) : content);
  await analyze(doc, detect);
  const choices = defaults();
  tweak?.(doc, choices);
  const out = exportDoc(doc, choices);
  return { doc, out, text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(out.bytes) };
}

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

/** 시트 하나짜리 최소 .xlsx */
export function makeXlsx(opts: { rows: string; strings?: string[]; afterRows?: string; sheetRels?: string; files?: Record<string, string>; workbook?: string; workbookRels?: string }): Uint8Array {
  const files: Record<string, string> = {
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/>${Object.keys(opts.files ?? {}).map((p) => `<Override PartName="/${p}" ContentType="x"/>`).join('')}</Types>`,
    '_rels/.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook ${NS}><sheets><sheet name="명단" sheetId="1" r:id="r1"/></sheets>${opts.workbook ?? ''}</workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="r2" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/>${opts.workbookRels ?? ''}</Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet ${NS}><sheetData>${opts.rows}</sheetData>${opts.afterRows ?? ''}</worksheet>`,
    'xl/sharedStrings.xml': `<sst ${NS}>${(opts.strings ?? []).map((s) => (s.startsWith('<') ? `<si>${s}</si>` : `<si><t>${s}</t></si>`)).join('')}</sst>`,
    ...opts.files,
  };
  if (opts.sheetRels) files['xl/worksheets/_rels/sheet1.xml.rels'] = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${opts.sheetRels}</Relationships>`;
  return zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])));
}

export const parts = (bytes: Uint8Array): Record<string, string> =>
  Object.fromEntries(Object.entries(unzipSync(bytes)).map(([k, v]) => [k, strFromU8(v)]));
