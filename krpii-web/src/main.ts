import './style.css';
import { allUnits, analyze, exportDoc, openFile } from './core/analyze';
import { kindLabel } from './core/kinds';
import { Masking, type Choices, type Finding } from './core/masking';
import { columnName } from './core/table';
import { openText } from './core/textfile';
import { FileError, type Column, type Detector, type Doc, type Unit } from './core/types';
import { createDetector } from './pool';
import { SAMPLE } from './sample';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** 파일 내용은 모두 글자로만 넣는다. innerHTML은 쓰지 않는다 */
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: Array<Node | string>): HTMLElementTagNameMap[K] {
  const e: HTMLElementTagNameMap[K] = document.createElement(tag);
  Object.assign(e, props);
  e.append(...children);
  return e;
}

const ROWS_PER_PAGE = 200;
const TEXTS_PER_PAGE = 60;
const VALUES_SHOWN = 300;

let detector: Promise<Detector> | null = null;
let running: AbortController | null = null;
let doc: Doc | null = null;
let masking: Masking;
let choices: Choices;
let sheet = 0;
let limit = ROWS_PER_PAGE;
let pasted = false;

function loadDetector(): Promise<Detector> {
  if (!detector) {
    $('engine').textContent = '탐지 모델을 준비하고 있습니다 (약 17MB, 처음 한 번).';
    detector = createDetector();
    detector.then(
      () => ($('engine').textContent = '준비됐습니다. 이제 인터넷을 끊어도 작동합니다.'),
      (err) => {
        console.error(err);
        detector = null; // 다음에 다시 시도
        $('engine').textContent = '탐지 모델을 불러오지 못했습니다. 파일을 넣으면 다시 시도합니다.';
      },
    );
  }
  return detector;
}

function show(id: 'start' | 'busy' | 'result'): void {
  for (const s of ['start', 'busy', 'result']) $(s).hidden = s !== id;
  window.scrollTo(0, 0);
}

function fail(message: string): void {
  $('error').textContent = message;
  $('error').hidden = false;
  show('start');
}

async function run(open: () => Doc | Promise<Doc>): Promise<void> {
  if (running) return;
  const job = (running = new AbortController());
  $('error').hidden = true;
  $('busy-text').textContent = '파일을 읽고 있습니다';
  const bar = $<HTMLProgressElement>('busy-bar');
  bar.removeAttribute('value');
  show('busy');
  try {
    await new Promise((r) => setTimeout(r)); // 큰 파일을 풀기 전에 화면을 먼저 바꾼다
    const opened = await open();
    if (!opened.units.some((u) => u.text.trim())) throw new FileError('파일에 글자가 없습니다.');
    $('busy-text').textContent = '탐지 모델을 준비하고 있습니다';
    const detect = await loadDetector();
    job.signal.throwIfAborted();
    $('busy-text').textContent = '개인정보를 찾고 있습니다';
    await analyze(opened, detect, (r) => (bar.value = r), job.signal);
    doc = opened;
    choices = { kept: new Set(), words: [], style: 'label' };
    $('saved').hidden = true;
    sheet = Math.max(0, opened.tables.findIndex((t) => t.rows.length > 0));
    limit = ROWS_PER_PAGE;
    $<HTMLInputElement>('only').checked = false;
    $<HTMLInputElement>('word').value = '';
    document.querySelector<HTMLInputElement>('input[name=style][value=label]')!.checked = true;
    $('findings').replaceChildren();
    refresh();
    show('result');
    $('summary').focus();
  } catch (err) {
    if (job.signal.aborted) show('start');
    else if (err instanceof FileError) fail(err.message);
    else {
      console.error(err);
      fail('처리하지 못했습니다. 검사가 끝나지 않아 결과 파일을 만들지 않았습니다. 페이지를 새로 고친 뒤 다시 해 주세요.');
    }
  } finally {
    running = null;
  }
}

function refresh(): void {
  masking = new Masking(allUnits(doc!), choices);
  renderSummary();
  renderView();
  renderFindings();
}

/** 선택이 바뀌면 먼저 받은 파일은 옛것이 된다 */
function changed(): void {
  $('saved').hidden = true;
  refresh();
}

function toggle(keys: string[], mask: boolean): void {
  for (const k of keys) mask ? choices.kept.delete(k) : choices.kept.add(k);
  changed();
}

function renderSummary(): void {
  const list = [...masking.findings.values()].filter((f) => f.masked);
  const total = list.reduce((n, f) => n + f.count, 0);
  $('summary').textContent = total ? `개인정보 ${total.toLocaleString()}곳을 가렸습니다` : '가린 곳이 없습니다';
  $('file-name').textContent = pasted ? '붙여 넣은 글' : doc!.name;
  $('save').textContent = doc!.kind === 'text' && pasted ? '텍스트 파일로 받기' : '가린 파일 받기';
  $('copy').hidden = doc!.kind !== 'text';
  $('notes').replaceChildren(...doc!.notes.map((n) => el('li', { textContent: n })));
}

/** 단위 하나를 글자와 띠로 그린다 */
function draw(u: Unit): Array<Node | string> {
  const out: Array<Node | string> = [];
  let pos = 0;
  for (const p of masking.pieces.get(u) ?? []) {
    out.push(u.text.slice(pos, p.start));
    const original = u.text.slice(p.start, p.end);
    const b = el('button', { className: p.masked ? 'bar' : 'shown', textContent: p.masked ? p.label : original, title: p.masked ? `${original} (누르면 되돌립니다)` : '누르면 다시 가립니다' });
    b.addEventListener('click', () => toggle([p.key], !p.masked));
    out.push(b);
    pos = p.end;
  }
  out.push(u.text.slice(pos));
  return out;
}

const isMasked = (u: Unit) => masking.pieces.get(u)?.some((p) => p.masked) ?? false;

function moreButton(left: number, step: number): HTMLElement {
  const b = el('button', { className: 'button quiet more', textContent: `${left.toLocaleString()}개 더 있음, 더 보기` });
  b.addEventListener('click', () => {
    limit += step;
    renderView();
  });
  return b;
}

function columnSelect(columns: Column[]): HTMLElement {
  const rule = columns.find((c) => c.rule)?.rule;
  const s = el('select', { ariaLabel: '이 열의 처리' },
    el('option', { value: 'auto', textContent: rule ? `${kindLabel(rule)} 가림` : '찾은 것만 가림' }),
    el('option', { value: 'mask', textContent: '열 전체 가림' }),
    el('option', { value: 'keep', textContent: '그대로 둠' }));
  s.value = columns[0].mode;
  s.addEventListener('change', () => {
    for (const c of columns) c.mode = s.value as Column['mode'];
    changed();
  });
  return s;
}

function renderView(): void {
  const { tables, units } = doc!;
  const view = $('view');
  const old = view.querySelector('.scroll');
  const scroll = [old?.scrollLeft ?? 0, old?.scrollTop ?? 0];
  $('only-wrap').hidden = tables.length === 0;
  $('tabs').replaceChildren(
    ...(tables.length > 1 ? tables : []).map((t, i) => {
      const b = el('button', { textContent: t.name });
      b.setAttribute('aria-pressed', String(i === sheet));
      b.addEventListener('click', () => {
        sheet = i;
        limit = ROWS_PER_PAGE;
        view.replaceChildren();
        renderView();
      });
      return b;
    }),
  );

  if (tables.length === 0) {
    const max = Math.ceil(limit / ROWS_PER_PAGE) * TEXTS_PER_PAGE;
    view.replaceChildren(el('div', { className: 'scroll text' }, ...units.slice(0, max).flatMap(draw)));
    if (units.length > max) view.append(moreButton(units.length - max, ROWS_PER_PAGE));
  } else {
    const table = tables[sheet];
    const only = $<HTMLInputElement>('only').checked;
    const rows = only ? table.rows.filter((r) => [...r.cells.values()].some(isMasked)) : table.rows;
    const width = table.rows.reduce((n, r) => Math.max(n, ...r.cells.keys()), -1) + 1;
    // 빈 열은 건너뛴다
    const shown = Array.from({ length: width }, (_, i) => i).filter((i) => table.rows.some((r) => r.cells.has(i)));
    const head = el('tr', {}, el('th', { ariaLabel: '행' }));
    for (const i of shown) {
      const columns = table.columns.filter((c) => c.index === i);
      head.append(el('th', { scope: 'col' }, columnName(i), ...(columns.length ? [columnSelect(columns)] : [])));
    }
    const body = el('tbody');
    for (const r of rows.slice(0, limit)) {
      body.append(el('tr', {}, el('th', { scope: 'row', textContent: String(r.index + 1) }),
        ...shown.map((i) => el('td', {}, ...(r.cells.has(i) ? draw(r.cells.get(i)!) : [])))));
    }
    view.replaceChildren(el('div', { className: 'scroll' }, el('table', {}, el('thead', {}, head), body)));
    if (rows.length > limit) view.append(moreButton(rows.length - limit, ROWS_PER_PAGE));
    if (rows.length === 0) view.replaceChildren(el('p', { textContent: only ? '이 시트에는 가린 행이 없습니다.' : '빈 시트입니다.' }));
  }
  view.querySelector('.scroll')?.scrollTo(scroll[0], scroll[1]);
}

function renderFindings(): void {
  const box = $('findings');
  const opened = new Set([...box.querySelectorAll<HTMLDetailsElement>('details[open]')].map((d) => d.dataset.kind));
  const first = box.childElementCount === 0;
  const groups = new Map<string, Finding[]>();
  for (const f of masking.findings.values()) {
    const name = f.type === 'WORD' ? '직접 추가' : f.type === 'COLUMN' ? '고른 열' : kindLabel(f.type);
    groups.set(name, [...(groups.get(name) ?? []), f]);
  }
  box.replaceChildren(
    ...[...groups].map(([name, list]) => {
      const checkbox = el('input', { type: 'checkbox', ariaLabel: `${name} 모두 가리기` });
      const on = list.filter((f) => f.masked).length;
      checkbox.checked = on === list.length;
      checkbox.indeterminate = on > 0 && on < list.length;
      checkbox.addEventListener('change', () => toggle(list.map((f) => f.key), checkbox.checked));
      const items = list.slice(0, VALUES_SHOWN).map((f) => {
        const c = el('input', { type: 'checkbox', checked: f.masked });
        c.addEventListener('change', () => toggle([f.key], c.checked));
        return el('li', {}, el('label', {}, c, el('span', { textContent: f.value }), el('span', { className: 'count', textContent: f.count > 1 ? `${f.count}곳` : '' })));
      });
      if (list.length > VALUES_SHOWN) items.push(el('li', { textContent: `그 밖에 ${(list.length - VALUES_SHOWN).toLocaleString()}개` }));
      const d = el('details', { open: first ? list.length <= 10 : opened.has(name) }, el('summary', {}, checkbox, name, el('span', { className: 'count', textContent: `${list.length.toLocaleString()}개` })), el('ul', {}, ...items));
      d.dataset.kind = name;
      return d;
    }),
  );
  if (groups.size === 0) box.append(el('p', { textContent: '찾은 것이 없습니다. 놓친 말이 있으면 위에서 추가해 주세요.' }));

  const hidden = allUnits(doc!).filter((u) => u.place && isMasked(u) && !(pasted && u === doc!.nameUnit));
  $('hidden-places').replaceChildren(
    ...(hidden.length
      ? [el('h2', { textContent: '표에 안 보이는 곳에서도 가렸습니다' }),
         el('details', { open: hidden.length <= 5 }, el('summary', { textContent: `${hidden.length}곳` }),
           el('ul', {}, ...hidden.slice(0, VALUES_SHOWN).map((u) => el('li', {}, el('b', { textContent: u.place! }), ...draw(u)))))]
      : []),
  );
  $('words').replaceChildren(
    ...choices.words.map((w) => {
      const b = el('button', { textContent: `${w} ×`, title: '목록에서 빼기' });
      b.addEventListener('click', () => {
        choices.words = choices.words.filter((x) => x !== w);
        changed();
      });
      return b;
    }),
  );
}

function save(): void {
  const saved = $('saved');
  saved.hidden = false;
  try {
    const out = exportDoc(doc!, choices);
    const url = URL.createObjectURL(new Blob([out.bytes as BlobPart], { type: out.mime }));
    el('a', { href: url, download: out.name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    const lines = [`${out.name} 파일을 만들었습니다.`];
    if (out.leftovers.length) lines.push(`주의: 가린 값 ${out.leftovers.length}개가 파일의 다른 부분에 남아 있습니다 (${out.leftovers.slice(0, 3).join(', ')}). 이 파일은 공유하지 마세요.`);
    else if (doc!.kind === 'xlsx') lines.push('만든 파일 안을 다시 살펴봤고, 가린 값이 남아 있지 않습니다.');
    lines.push(...out.notes);
    saved.className = out.leftovers.length || out.notes.length ? 'notice bad' : 'notice';
    saved.textContent = lines.join(' ');
  } catch (err) {
    console.error(err);
    saved.className = 'notice bad';
    saved.textContent = '파일을 만들지 못했습니다. 원본은 그대로입니다.';
  }
}

async function copy(): Promise<void> {
  const text = doc!.units.map((u) => masking.render(u)).join('');
  const b = $('copy');
  try {
    await navigator.clipboard.writeText(text);
    b.textContent = '복사했습니다';
  } catch {
    b.textContent = '복사하지 못했습니다';
  }
  setTimeout(() => (b.textContent = '결과 복사'), 2000);
}

function openPicked(files: FileList | null | undefined): void {
  const file = files?.[0];
  if (!file) return;
  if (files.length > 1) return fail('파일은 한 번에 하나씩 넣어 주세요.');
  void run(async () => {
    pasted = false;
    return openFile(file.name, new Uint8Array(await file.arrayBuffer()));
  });
}

const fileInput = $<HTMLInputElement>('file');
fileInput.addEventListener('change', () => {
  openPicked(fileInput.files);
  fileInput.value = ''; // 같은 파일을 다시 골라도 반응하게
});
$('paste-go').addEventListener('click', () => {
  const text = $<HTMLTextAreaElement>('paste').value;
  if (!text.trim()) return $('paste').focus();
  void run(() => {
    pasted = true;
    return openText('글.txt', text);
  });
});
$('sample').addEventListener('click', () => void run(() => {
  pasted = false;
  return openFile('예시 주문 목록.csv', new TextEncoder().encode(SAMPLE));
}));
$('cancel').addEventListener('click', () => {
  running?.abort();
  show('start');
});
$('again').addEventListener('click', () => {
  doc = null;
  $<HTMLTextAreaElement>('paste').value = '';
  show('start');
});
$('save').addEventListener('click', save);
$('copy').addEventListener('click', () => void copy());
$('only').addEventListener('change', () => {
  limit = ROWS_PER_PAGE;
  renderView();
});
$('add').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $<HTMLInputElement>('word');
  const w = input.value.trim();
  if (w.length < 2) return;
  if (!choices.words.includes(w)) choices.words.push(w);
  input.value = '';
  changed();
});
for (const r of document.querySelectorAll<HTMLInputElement>('input[name=style]')) {
  r.addEventListener('change', () => {
    choices.style = r.value as Choices['style'];
    changed();
  });
}

let depth = 0;
addEventListener('dragenter', () => (depth++, document.body.classList.add('dragging')));
addEventListener('dragleave', () => --depth || document.body.classList.remove('dragging'));
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault();
  depth = 0;
  document.body.classList.remove('dragging');
  if (!$('start').hidden || !$('result').hidden) openPicked(e.dataTransfer?.files);
});

void loadDetector().catch(() => {});
