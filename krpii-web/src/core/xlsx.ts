/**
 * .xlsx를 서식 그대로 둔 채 글자만 바꾼다.
 *
 * 엑셀 라이브러리로 읽고 다시 쓰면 서식·차트가 사라지고, 화면에 안 보이는 곳의 개인정보도 놓치기 쉽다.
 * 그래서 압축을 풀어 XML을 직접 고친다. 셀 말고도 값이 남는 곳:
 *   - 공유 문자열 표: 셀을 고쳐도 원문이 그대로 남는다. 지운 셀의 예전 값도 있다 → 안 쓰는 항목을 비운다
 *   - 메모와 작성자, 문서 속성, 도형 글자, 차트 캐시, 필터 조건, 드롭다운 목록, 링크, 수식 속 글자 → 함께 검사한다
 *   - 피벗 캐시, 외부 통합 문서 캐시: 원본 데이터 사본 → 뺀다 (화면에 보이는 셀 값은 남는다)
 *   - 이미지, 첨부 개체: 검사할 수 없다 → 사용자에게 알린다
 * 만든 뒤에는 결과 파일 전체에서 가린 값이 남았는지 다시 찾는다 (findLeftovers).
 */
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { buildTable } from './table';
import { fileNameUnit } from './textfile';
import { FileError, type Doc, type Table, type Unit } from './types';

const MAX_UNZIPPED = 400 * 1024 * 1024;
const MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const kids = (el: Element, name?: string): Element[] => [...el.children].filter((c) => !name || c.localName === name);
const all = (root: Document | Element, name: string): Element[] => [...root.getElementsByTagNameNS('*', name)];

class Package {
  readonly files: Record<string, Uint8Array>;
  private readonly docs = new Map<string, Document>();
  private readonly dirty = new Set<string>();

  constructor(bytes: Uint8Array) {
    if (bytes[0] === 0xd0 && bytes[1] === 0xcf) {
      throw new FileError('암호가 걸린 엑셀 파일이거나 예전 형식(.xls)입니다. 암호를 풀고 .xlsx로 저장해서 넣어 주세요.');
    }
    let total = 0;
    try {
      this.files = unzipSync(bytes, {
        filter: (f) => {
          total += f.originalSize;
          if (total > MAX_UNZIPPED) throw new FileError('압축을 풀면 너무 큰 파일입니다. 시트를 나눠서 넣어 주세요.');
          return !f.name.endsWith('/');
        },
      });
    } catch (e) {
      if (e instanceof FileError) throw e;
      throw new FileError('엑셀 파일을 열지 못했습니다. 파일이 손상되지 않았는지 확인해 주세요.');
    }
  }

  paths(re: RegExp): string[] {
    return Object.keys(this.files).filter((p) => re.test(p)).sort();
  }

  xml(path: string): Document {
    let doc = this.docs.get(path);
    if (!doc) {
      if (!this.files[path]) throw new FileError(`엑셀 파일에 필요한 부분이 없습니다 (${path}).`);
      doc = new DOMParser().parseFromString(strFromU8(this.files[path]).replace(/^\ufeff/, ''), 'application/xml');
      if (doc.getElementsByTagName('parsererror').length) throw new FileError(`엑셀 파일을 읽지 못했습니다 (${path}).`);
      this.docs.set(path, doc);
    }
    return doc;
  }

  touch(path: string): void {
    this.dirty.add(path);
  }

  /** 파일을 빼고, 그 파일을 가리키는 관계와 형식 선언도 지운다 */
  drop(re: RegExp): void {
    const gone = new Set(this.paths(re));
    if (gone.size === 0) return;
    for (const p of gone) {
      delete this.files[p];
      this.docs.delete(p);
      this.dirty.delete(p);
    }
    for (const rels of this.paths(/\.rels$/)) {
      for (const r of all(this.xml(rels), 'Relationship')) {
        if (r.getAttribute('TargetMode') !== 'External' && gone.has(resolve(rels, r.getAttribute('Target') ?? ''))) {
          r.remove();
          this.touch(rels);
        }
      }
    }
    for (const o of all(this.xml('[Content_Types].xml'), 'Override')) {
      if (gone.has((o.getAttribute('PartName') ?? '').slice(1))) o.remove();
    }
    this.touch('[Content_Types].xml');
  }

  zip(): Uint8Array {
    for (const p of this.dirty) {
      const body = new XMLSerializer().serializeToString(this.docs.get(p)!).replace(/^<\?xml[^>]*\?>\s*/, '');
      this.files[p] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${body}`);
    }
    return zipSync(this.files, { level: 6 });
  }
}

/** 관계 파일 기준의 상대 경로 → 압축 안의 경로 */
function resolve(relsPath: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const parts = relsPath.replace(/_rels\/[^/]*$/, '').split('/').filter(Boolean);
  for (const s of target.split('/')) {
    if (s === '..') parts.pop();
    else if (s !== '.') parts.push(s);
  }
  return parts.join('/');
}

const relsOf = (path: string) => path.replace(/([^/]*)$/, '_rels/$1.rels');

/** <si>, <is>, 메모의 글자. 발음 표시(rPh)는 뺀다 */
const textNodes = (el: Element) => all(el, 't').filter((t) => t.parentElement?.localName !== 'rPh');
const unescapeX = (s: string) => s.replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
const readText = (el: Element) => unescapeX(textNodes(el).map((t) => t.textContent).join(''));

/** 여러 조각으로 나뉜 글자를 한 번에 바꾼다. 첫 조각에 모두 넣고 나머지는 비운다 */
function writeRuns(nodes: Element[], text: string): void {
  nodes.forEach((n, i) => (n.textContent = i === 0 ? text : ''));
  if (/^\s|\s$|\n/.test(text)) nodes[0]?.setAttribute('xml:space', 'preserve');
}

function parseRef(ref: string): [row: number, col: number] | null {
  const m = /^\$?([A-Z]{1,3})\$?(\d+)$/.exec(ref);
  if (!m) return null;
  return [Number(m[2]) - 1, [...m[1]].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1];
}

/** 날짜 서식인 스타일 번호 */
function dateStyles(pkg: Package): Set<number> {
  const out = new Set<number>();
  if (!pkg.files['xl/styles.xml']) return out;
  const doc = pkg.xml('xl/styles.xml');
  const custom = new Set(
    all(doc, 'numFmt')
      .filter((f) => /[yd]/i.test((f.getAttribute('formatCode') ?? '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')))
      .map((f) => Number(f.getAttribute('numFmtId'))),
  );
  const xfs = all(doc, 'cellXfs')[0];
  kids(xfs ?? doc.documentElement, 'xf').forEach((xf, i) => {
    const id = Number(xf.getAttribute('numFmtId'));
    if ((id >= 14 && id <= 17) || id === 22 || (id >= 27 && id <= 36) || (id >= 50 && id <= 58) || custom.has(id)) out.add(i);
  });
  return out;
}

function showNumber(raw: string, isDate: boolean): string {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(n)) return raw;
  if (isDate && n >= 1 && n < 2958466) return new Date(Date.UTC(1899, 11, 30) + Math.floor(n) * 86400000).toISOString().slice(0, 10);
  return Number.isInteger(n) && Math.abs(n) < 1e21 ? n.toLocaleString('en-US', { useGrouping: false }) : raw;
}

interface Slot {
  unit: Unit;
  apply(text: string): void;
}

interface Opened {
  pkg: Package;
  slots: Slot[];
  tables: Table[];
  notes: string[];
  buildNotes: string[];
  finish(changed: Set<Unit>): void;
}

function open(bytes: Uint8Array): Opened {
  const pkg = new Package(bytes);
  if (!pkg.files['[Content_Types].xml']) throw new FileError('엑셀(.xlsx) 파일이 아닙니다.');
  const slots: Slot[] = [];
  const notes: string[] = [];
  const buildNotes: string[] = [];
  const add = (path: string, unit: Unit, apply: (text: string) => void) => {
    slots.push({ unit, apply: (t) => (apply(t), pkg.touch(path)) });
    return unit;
  };
  const misc = (path: string, place: string, text: string, apply: (t: string) => void, extra: Partial<Unit> = {}) => {
    if (text.trim()) add(path, { text, place, deep: false, found: [], ...extra }, apply);
  };

  const rootRel = all(pkg.xml('_rels/.rels'), 'Relationship').find((r) => r.getAttribute('Type')?.endsWith('/officeDocument'));
  const wbPath = resolve('_rels/.rels', rootRel?.getAttribute('Target') ?? 'xl/workbook.xml');
  const wb = pkg.xml(wbPath);
  const wbRels = new Map(
    all(pkg.xml(relsOf(wbPath)), 'Relationship').map((r) => [r.getAttribute('Id'), { type: r.getAttribute('Type') ?? '', path: resolve(relsOf(wbPath), r.getAttribute('Target') ?? '') }]),
  );

  // ── 원본 데이터 사본을 통째로 품은 부분은 뺀다 ──
  const hasPivot = pkg.paths(/^xl\/pivotCache\//).length > 0;
  if (hasPivot && pkg.paths(/^xl\/(slicerCaches|timelineCaches)\//).length) {
    throw new FileError('피벗 슬라이서가 있는 엑셀 파일은 아직 처리하지 못합니다. 슬라이서를 지운 사본을 넣어 주세요.');
  }
  if (hasPivot) notes.push('피벗 테이블은 원본 데이터 사본을 품고 있어 일반 표로 바꿔 내보냅니다.');
  const hasExternal = pkg.paths(/^xl\/externalLinks\//).length > 0;
  if (hasExternal) notes.push('다른 엑셀 파일을 참조하는 수식은 현재 값으로 바꿔 내보냅니다.');
  for (const name of ['pivotCaches', 'externalReferences']) for (const el of all(wb, name)) el.remove();
  pkg.touch(wbPath);
  pkg.drop(/^(xl\/(pivotCache|pivotTables|externalLinks)\/|xl\/calcChain\.xml$|customXml\/|docProps\/(custom\.xml|thumbnail))/);

  // ── 문서 속성: 사람·회사 이름 자리 ──
  for (const p of pkg.paths(/^docProps\/(core|app)\.xml$/)) {
    for (const el of [...pkg.xml(p).documentElement.children]) {
      if (/^(creator|lastModifiedBy|title|subject|description|keywords|category|Manager|Company|HyperlinkBase)$/.test(el.localName)) el.textContent = '';
    }
    pkg.touch(p);
  }

  // ── 공유 문자열 ──
  const ssPath = [...wbRels.values()].find((r) => r.type.endsWith('/sharedStrings'))?.path;
  const strings = ssPath && pkg.files[ssPath] ? kids(pkg.xml(ssPath).documentElement, 'si') : [];
  const stringTexts = strings.map(readText);
  const dates = dateStyles(pkg);

  // ── 시트 ──
  const tables: Table[] = [];
  const sheetDocs: Array<{ path: string; doc: Document; cells: Map<string, Unit> }> = [];
  for (const s of all(wb, 'sheet')) {
    const name = s.getAttribute('name') ?? '';
    // 이름을 바꾸면 수식 참조가 깨지므로 알리기만 한다
    misc(wbPath, '시트 이름 (직접 바꿔야 함)', name, () => buildNotes.push(`시트 이름 "${name}"에 가린 값이 있습니다. 엑셀에서 직접 바꿔 주세요.`), { deep: true, title: true });
    const rid = [...s.attributes].find((a) => a.localName === 'id' && a.name !== 'id')?.value ?? null;
    const rel = wbRels.get(rid);
    if (!rel?.type.endsWith('/worksheet')) continue;
    const { path } = rel;
    const doc = pkg.xml(path);
    const cellsByRef = new Map<string, Unit>();
    sheetDocs.push({ path, doc, cells: cellsByRef });

    const formulas = all(doc, 'f').filter((f) => f.parentElement?.localName === 'c');
    const shared = new Map<string, Element[]>();
    for (const f of formulas) {
      if (f.getAttribute('t') === 'shared') shared.set(f.getAttribute('si') ?? '', [...(shared.get(f.getAttribute('si') ?? '') ?? []), f]);
    }
    /** 수식을 지우고 계산된 값만 남긴다. 공유 수식의 주인을 지우면 나머지가 깨지므로 묶음째 지운다 */
    const flatten = (f: Element) => {
      const group = f.getAttribute('t') === 'shared' ? shared.get(f.getAttribute('si') ?? '') : undefined;
      for (const g of group ?? [f]) g.remove();
    };

    const rows: Table['rows'] = [];
    let rowIndex = -1;
    for (const rowEl of kids(all(doc, 'sheetData')[0] ?? doc.documentElement, 'row')) {
      rowIndex = rowEl.hasAttribute('r') ? Number(rowEl.getAttribute('r')) - 1 : rowIndex + 1;
      const cells = new Map<number, Unit>();
      let col = -1;
      for (const c of kids(rowEl, 'c')) {
        col = parseRef(c.getAttribute('r') ?? '')?.[1] ?? col + 1;
        const type = c.getAttribute('t') ?? 'n';
        if (type === 'b' || type === 'e') continue;
        const v = kids(c, 'v')[0]?.textContent ?? '';
        const is = kids(c, 'is')[0];
        const text =
          type === 's' ? (stringTexts[Number(v)] ?? '')
          : type === 'inlineStr' ? (is ? readText(is) : '')
          : type === 'n' ? showNumber(v, dates.has(Number(c.getAttribute('s') ?? 0)))
          : unescapeX(v);
        if (!text.trim()) continue;
        const unit = add(path, { text, deep: type !== 'n', found: [] }, (masked) => {
          for (const f of kids(c, 'f')) flatten(f);
          for (const el of [...kids(c, 'v'), ...kids(c, 'is')]) el.remove();
          for (const a of ['vm', 'cm']) c.removeAttribute(a);
          c.setAttribute('t', 'inlineStr');
          const ns = c.namespaceURI;
          const prefix = c.prefix ? `${c.prefix}:` : '';
          const isEl = doc.createElementNS(ns, `${prefix}is`);
          const tEl = doc.createElementNS(ns, `${prefix}t`);
          writeRuns([tEl], masked);
          isEl.append(tEl);
          c.insertBefore(isEl, kids(c, 'extLst')[0] ?? null);
        });
        cells.set(col, unit);
        cellsByRef.set(`${rowIndex},${col}`, unit);
      }
      rows.push({ index: rowIndex, cells });
    }
    tables.push(buildTable(name, rows));

    // ── 시트 안의 다른 글자 ──
    for (const f of formulas) {
      const src = f.textContent ?? '';
      if (hasExternal && /\[\d+\]/.test(src)) {
        flatten(f);
        pkg.touch(path);
        continue;
      }
      if (!/"[^"]*([가-힣]|@|\d{4})/.test(src)) continue;
      misc(path, '수식', src, () => flatten(f));
    }
    for (const el of [...all(doc, 'formula1'), ...all(doc, 'formula2')]) {
      if (/^\s*"/.test(el.textContent ?? '')) misc(path, '드롭다운 목록', el.textContent!, (t) => (el.textContent = t), { deep: true });
    }
    for (const el of all(doc, 'headerFooter').flatMap((h) => [...h.children])) {
      misc(path, '머리글/바닥글', el.textContent ?? '', (t) => (el.textContent = t), { deep: true });
    }
    for (const el of all(doc, 'hyperlink')) {
      for (const a of ['display', 'tooltip']) misc(path, '링크', el.getAttribute(a) ?? '', (t) => el.setAttribute(a, t), { deep: true });
    }
    for (const el of all(doc, 'dataValidation')) {
      for (const a of ['promptTitle', 'prompt', 'errorTitle', 'error']) misc(path, '입력 안내', el.getAttribute(a) ?? '', (t) => el.setAttribute(a, t), { deep: true });
    }
  }

  // ── 필터 조건 (시트와 표) ──
  for (const p of [...sheetDocs.map((s) => s.path), ...pkg.paths(/^xl\/tables\/[^/]+\.xml$/)]) {
    for (const el of [...all(pkg.xml(p), 'filter'), ...all(pkg.xml(p), 'customFilter')]) {
      misc(p, '필터 조건', el.getAttribute('val') ?? '', (t) => el.setAttribute('val', t));
    }
  }

  // ── 메모, 도형, 차트 ──
  for (const p of pkg.paths(/^xl\/comments[^/]*\.xml$|^xl\/comments\//)) {
    for (const a of all(pkg.xml(p), 'author')) {
      const name = a.textContent ?? '';
      if (!name.startsWith('tc=')) misc(p, '메모 작성자', name, (t) => (a.textContent = t), { whole: 'PERSON' });
    }
    for (const c of all(pkg.xml(p), 'comment')) misc(p, '메모', readText(c), (t) => writeRuns(textNodes(c), t), { deep: true });
  }
  for (const p of pkg.paths(/^xl\/threadedComments\//)) {
    for (const el of all(pkg.xml(p), 'text')) misc(p, '메모', el.textContent ?? '', (t) => (el.textContent = t), { deep: true });
  }
  for (const p of pkg.paths(/^xl\/persons\//)) {
    for (const el of all(pkg.xml(p), 'person')) {
      misc(p, '메모 작성자', el.getAttribute('displayName') ?? '', (t) => el.setAttribute('displayName', t), { whole: 'PERSON' });
      el.setAttribute('userId', ''); // 회사 계정(이메일)이 들어 있다
      el.setAttribute('providerId', 'None');
      pkg.touch(p);
    }
  }
  for (const p of pkg.paths(/^xl\/(drawings|charts|diagrams)\/[^/]+\.xml$/)) {
    const doc = pkg.xml(p);
    for (const para of all(doc, 'p')) {
      const runs = all(para, 't');
      misc(p, p.includes('/charts/') ? '차트' : '도형', runs.map((r) => r.textContent).join(''), (t) => writeRuns(runs, t), { deep: true });
    }
    for (const cache of [...all(doc, 'strCache'), ...all(doc, 'dlblRangeCache')]) {
      for (const v of all(cache, 'v')) misc(p, '차트', v.textContent ?? '', (t) => (v.textContent = t), { deep: true });
    }
    for (const el of all(doc, 'cNvPr')) {
      for (const a of ['descr', 'title']) misc(p, '대체 텍스트', el.getAttribute(a) ?? '', (t) => el.setAttribute(a, t), { deep: true });
    }
  }

  // ── 링크 주소 (mailto:, tel:, 이름이 든 URL) ──
  for (const p of pkg.paths(/\.rels$/)) {
    for (const r of all(pkg.xml(p), 'Relationship')) {
      if (r.getAttribute('TargetMode') !== 'External') continue;
      const target = r.getAttribute('Target') ?? '';
      let shown = target;
      try {
        shown = decodeURIComponent(target);
      } catch {
        /* 잘못된 % 표기는 그대로 검사한다 */
      }
      misc(p, '링크', shown.replace(/^(mailto|tel):/i, ''), () => r.setAttribute('Target', 'about:blank'));
    }
  }

  // ── 검사할 수 없는 부분 ──
  const media = pkg.paths(/^xl\/media\//).length;
  if (media) notes.push(`그림 ${media}개는 글자를 읽지 못해 검사하지 않았습니다. 신분증이나 명함 사진이 있는지 확인해 주세요.`);
  if (pkg.paths(/^xl\/(embeddings|activeX|richData|model|queries|connections|queryTables|webextensions)/).length) {
    notes.push('첨부 개체나 외부 데이터 연결이 들어 있습니다. 이 부분은 검사하지 않았으니 지우고 쓰는 것을 권합니다.');
  }

  const finish = (changed: Set<Unit>) => {
    // 가린 칸에서 잘라 낸 값(주민번호 앞자리 등)은 계산 결과로 남을 수 있다
    const derived = sheetDocs.flatMap((s) => all(s.doc, 'f')).filter((f) => /\b(LEFT|RIGHT|MID|TEXT|REPLACE|SUBSTITUTE|YEAR|DATEDIF)\(/i.test(f.textContent ?? '')).length;
    if (changed.size && derived) buildNotes.push(`다른 칸의 일부를 가져오는 수식이 ${derived}개 있습니다. 가린 값의 일부가 결과로 남아 있지 않은지 확인해 주세요.`);
    // 표(Table)의 열 이름은 머리글 칸과 같아야 엑셀이 연다
    for (const s of sheetDocs) {
      const rels = relsOf(s.path);
      if (!pkg.files[rels]) continue;
      for (const r of all(pkg.xml(rels), 'Relationship').filter((x) => x.getAttribute('Type')?.endsWith('/table'))) {
        const path = resolve(rels, r.getAttribute('Target') ?? '');
        const t = pkg.xml(path).documentElement;
        const start = parseRef((t.getAttribute('ref') ?? '').split(':')[0]);
        if (!start || t.getAttribute('headerRowCount') === '0') continue;
        all(t, 'tableColumn').forEach((c, i) => {
          const u = s.cells.get(`${start[0]},${start[1] + i}`);
          if (!u || !changed.has(u)) return;
          c.setAttribute('name', `가림${i + 1}`);
          slots.find((x) => x.unit === u)!.apply(`가림${i + 1}`);
          pkg.touch(path);
        });
      }
    }
    // 아무 셀도 쓰지 않는 공유 문자열을 비운다. 번호로 참조하므로 자리는 남긴다
    if (ssPath && strings.length) {
      const used = new Set<number>();
      for (const s of sheetDocs) {
        for (const c of all(s.doc, 'c')) if (c.getAttribute('t') === 's') used.add(Number(kids(c, 'v')[0]?.textContent));
      }
      strings.forEach((si, i) => {
        if (used.has(i)) return;
        const doc = si.ownerDocument;
        si.replaceChildren(doc.createElementNS(si.namespaceURI, si.prefix ? `${si.prefix}:t` : 't'));
      });
      pkg.touch(ssPath);
    }
  };
  return { pkg, slots, tables, notes, buildNotes, finish };
}

/** 완성된 파일을 다시 열어, 가린 값이 어느 부분에든 남아 있는지 찾는다 */
export function findLeftovers(bytes: Uint8Array, values: Iterable<string>): string[] {
  const check = [...values].filter((v) => (/[\p{L}@]/u.test(v) ? v.length >= 3 : v.replace(/\D/g, '').length >= 8));
  const esc = (v: string) => v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const left = new Set<string>();
  for (const [path, data] of Object.entries(unzipSync(bytes))) {
    if (!/\.(xml|rels|vml)$/.test(path)) continue;
    const text = strFromU8(data);
    if (/^xl\/(worksheets\/[^/]+|sharedStrings)\.xml$/.test(path)) {
      // 셀은 많아서 칸 단위로 비교한다
      const whole = new Set(Array.from(text.matchAll(/<(?:\w+:)?(?:t|v)(?: [^>]*)?>([^<]*)</g), (m) => m[1]));
      for (const v of check) if (whole.has(esc(v))) left.add(v);
    } else {
      for (const v of check) if (text.includes(esc(v))) left.add(v);
    }
  }
  return [...left];
}

export function openXlsx(name: string, bytes: Uint8Array): Doc {
  const opened = open(bytes);
  const units = opened.slots.map((s) => s.unit);
  return {
    kind: 'xlsx', name, nameUnit: fileNameUnit(name), units, tables: opened.tables, notes: opened.notes,
    build(texts) {
      // 고친 XML을 되돌리는 대신 원본을 다시 연다. 같은 바이트라서 단위의 순서도 같다
      const fresh = open(bytes);
      const changed = new Set<Unit>();
      fresh.slots.forEach((s, i) => {
        if (texts[i] === s.unit.text) return;
        s.apply(texts[i]);
        changed.add(s.unit);
      });
      fresh.finish(changed);
      return { bytes: fresh.pkg.zip(), ext: '.xlsx', mime: MIME, notes: [...new Set(fresh.buildNotes)] };
    },
  };
}
