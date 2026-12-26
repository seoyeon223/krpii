/** 표의 머리글과 양식(항목 | 값)을 알아보고 각 칸에 문맥과 종류를 붙인다. */
import { headerKind } from './kinds';
import type { Column, Table, Unit } from './types';

export function columnName(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

const MAX_CONTEXT = 30;
const looksLikeHeader = (cells: Unit[]) => cells.every((u) => u.text.length <= 40 && !/\d{4,}|@/.test(u.text));

export function buildTable(name: string, rows: Table['rows']): Table {
  const filled = rows
    .map((r) => ({ index: r.index, cells: new Map([...r.cells].filter(([, u]) => u.text.trim() !== '')) }))
    .filter((r) => r.cells.size > 0);
  const table: Table = { name, columns: [], rows: filled };

  // 열마다 지금 적용되는 머리글. 한 시트에 표가 여러 개면 아래쪽 머리글에서 바뀐다
  const current = new Map<number, Column>();
  let hasHeader = false;
  const startColumn = (c: number, header: string, rule?: string) => {
    const column: Column = { index: c, header, rule, mode: 'auto' };
    table.columns.push(column);
    current.set(c, column);
    return column;
  };

  filled.forEach((row, r) => {
    const cells = [...row.cells];
    const next = filled[r + 1];
    const kinds = new Map(cells.map(([c, u]) => [c, headerKind(u.text)] as const).filter(([, k]) => k));
    // "성명 | 홍길동" 아래에 "연락처 | 010…"가 오면 같은 열에 항목 이름이 이어진다 → 머리글이 아니라 양식
    const formLike = [...kinds.keys()].some((c) => next && headerKind(next.cells.get(c)?.text ?? ''));
    const plain = looksLikeHeader(cells.map(([, u]) => u));
    const isKnownHeader = plain && !formLike && !!next && kinds.size >= (hasHeader ? 2 : 1);
    const isFirstHeader = !hasHeader && plain && !!next && kinds.size === 0 && cells.length >= 2 && table.columns.every((c) => !c.header);

    if (isKnownHeader || isFirstHeader) {
      hasHeader ||= isKnownHeader;
      for (const [c, u] of cells) {
        const rule = kinds.get(c);
        startColumn(c, u.text.trim().replace(/\s+/g, ' ').slice(0, MAX_CONTEXT), rule);
        // 머리글 칸에는 column을 주지 않는다. "열 전체 가리기"의 대상이 아니고, 아는 항목 이름이 아니면 내용을 검사한다
        u.label = rule !== undefined;
        u.title = isKnownHeader;
      }
      return;
    }

    cells.forEach(([c, u], i) => {
      if (!hasHeader && kinds.has(c)) {
        u.label = true;
        return;
      }
      const left = cells[i - 1];
      if (!hasHeader && left?.[1].label) {
        u.whole = kinds.get(left[0]);
        u.context = left[1].text.trim();
        return;
      }
      u.column = current.get(c) ?? startColumn(c, '');
      if (u.column.header) u.context = u.column.header;
    });
  });
  return table;
}

/** 머리글로 종류를 몰랐던 열도, 칸 대부분이 통째로 같은 종류면 그 열로 본다 ("담당" 열의 놓친 이름까지 가린다) */
export function inferColumns(table: Table): void {
  const stats = new Map<Column, { n: number; whole: Map<string, number> }>();
  for (const row of table.rows) {
    for (const u of row.cells.values()) {
      if (!u.column || u.column.rule || u.label) continue;
      const s = stats.get(u.column) ?? { n: 0, whole: new Map() };
      stats.set(u.column, s);
      s.n++;
      const f = u.found[0];
      if (u.found.length === 1 && f.start === 0 && f.end === u.text.length) s.whole.set(f.type, (s.whole.get(f.type) ?? 0) + 1);
    }
  }
  for (const [column, { n, whole }] of stats) {
    for (const [type, k] of whole) if (n >= 5 && k / n >= 0.7) column.rule = type;
  }
}
