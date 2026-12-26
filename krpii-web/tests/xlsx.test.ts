import { beforeAll, expect, it } from 'vitest';
import { findLeftovers } from '../src/core/xlsx';
import { loadEngine, makeXlsx, parts, run } from './helpers';

beforeAll(loadEngine);

const s = (ref: string, i: number, style = '') => `<c r="${ref}"${style} t="s"><v>${i}</v></c>`;
const STR = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

it('셀을 바꾸고 공유 문자열에 원문을 남기지 않는다. 서식 번호는 지킨다', async () => {
  const { out } = await run('a.xlsx', makeXlsx({
    strings: ['이름', '메모', '홍길동', '<r><t>김서</t></r><r><t>연</t></r>', '재방문', '예전에 지운 이수민'],
    rows: `<row r="1">${s('A1', 0)}${s('B1', 1)}</row><row r="2">${s('A2', 2, ' s="7"')}${s('B2', 4)}</row><row r="3">${s('A3', 3)}${s('B3', 4)}</row>`,
  }));
  const p = parts(out.bytes);
  expect(p['xl/worksheets/sheet1.xml']).toMatch(/<c r="A2" s="7" t="inlineStr"><is><t>\[이름1\]<\/t><\/is><\/c>/);
  expect(p['xl/worksheets/sheet1.xml']).toContain(s('B2', 4));
  expect(p['xl/sharedStrings.xml']).toContain('재방문');
  for (const v of ['홍길동', '김서', '이수민']) expect(p['xl/sharedStrings.xml']).not.toContain(v);
  expect(out.leftovers).toEqual([]);
});

it('숫자로 저장된 전화번호와 날짜 서식의 생년월일을 가리고 금액은 둔다', async () => {
  const { doc, out } = await run('a.xlsx', makeXlsx({
    strings: ['성명', '연락처', '생년월일', '금액', '홍길동'],
    files: { 'xl/styles.xml': '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>' },
    rows: `<row r="1">${[0, 1, 2, 3].map((i) => s('ABCD'[i] + '1', i)).join('')}</row><row r="2">${s('A2', 4)}<c r="B2"><v>1012345678</v></c><c r="C2" s="1"><v>32875</v></c><c r="D2"><v>1250000000</v></c></row>`,
  }));
  expect(doc.units.some((u) => u.text === '1990-01-02')).toBe(true);
  const sheet = parts(out.bytes)['xl/worksheets/sheet1.xml'];
  expect(sheet).not.toContain('32875');
  expect(sheet).toContain('[전화번호1]');
  expect(sheet).toContain('<c r="D2"><v>1250000000</v></c>');
});

it('양식(항목 | 값)의 값을 항목 이름으로 알아본다', async () => {
  const { out } = await run('a.xlsx', makeXlsx({
    strings: ['성명', '홍길동', '주소', '세종시 어딘가', '소속', '영업팀'],
    rows: `<row r="1">${s('A1', 0)}${s('B1', 1)}</row><row r="2">${s('A2', 2)}${s('B2', 3)}</row><row r="3">${s('A3', 4)}${s('B3', 5)}</row>`,
  }));
  const p = parts(out.bytes);
  expect(p['xl/worksheets/sheet1.xml']).toContain('[이름1]');
  expect(p['xl/worksheets/sheet1.xml']).toContain('[주소1]');
  expect(p['xl/sharedStrings.xml']).toContain('영업팀');
});

it('화면에 안 보이는 곳: 수식, 필터, 목록, 메모, 작성자, 링크, 문서 속성', async () => {
  const { out } = await run('a.xlsx', makeXlsx({
    strings: ['이름', '수', '홍길동', '김철'],
    rows: `<row r="1">${s('A1', 0)}${s('B1', 1)}</row><row r="2">${s('A2', 2)}<c r="B2"><f>COUNTIF(A:A,"홍길동")</f><v>1</v></c></row><row r="3">${s('A3', 3)}<c r="B3"><f>SUM(B2:B2)</f><v>1</v></c></row>`,
    afterRows: '<autoFilter ref="A1:B3"><filterColumn colId="0"><filters><filter val="김철"/></filters></filterColumn></autoFilter><dataValidations><dataValidation type="list" sqref="C1"><formula1>"홍길동,기타"</formula1></dataValidation></dataValidations><hyperlinks><hyperlink ref="A2" r:id="h1"/></hyperlinks>',
    sheetRels: `<Relationship Id="h1" Type="${STR}/hyperlink" Target="mailto:hong@example.com" TargetMode="External"/>`,
    files: {
      'xl/comments1.xml': '<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors><author>박지훈</author></authors><commentList><comment ref="A2" authorId="0"><text><r><t>박지훈:</t></r><r><t> 010-7777-8888로 전화</t></r></text></comment></commentList></comments>',
      'docProps/core.xml': '<cp:coreProperties xmlns:cp="c" xmlns:dc="d"><dc:creator>최민수</dc:creator><cp:lastModifiedBy>최민수</cp:lastModifiedBy></cp:coreProperties>',
    },
  }));
  const p = parts(out.bytes);
  const everything = Object.values(p).join('\n');
  for (const v of ['홍길동', '김철', '박지훈', '최민수', '7777', 'hong@']) expect(everything).not.toContain(v);
  expect(p['xl/worksheets/sheet1.xml']).toContain('<f>SUM(B2:B2)</f>');
  expect(p['xl/worksheets/sheet1.xml']).toContain('<v>1</v>');
});

it('가린 칸이 공유 수식의 주인이면 묶음 전체를 값으로 바꾼다', async () => {
  const { out } = await run('a.xlsx', makeXlsx({
    strings: ['이름', '표시', '홍길동'],
    rows: `<row r="1">${s('A1', 0)}${s('B1', 1)}</row><row r="2">${s('A2', 2)}<c r="B2" t="str"><f t="shared" ref="B2:B3" si="0">A2&amp;"님"</f><v>홍길동님</v></c></row><row r="3"><c r="B3" t="str"><f t="shared" si="0"/><v>님</v></c></row>`,
  }));
  expect(parts(out.bytes)['xl/worksheets/sheet1.xml']).not.toContain('<f');
});

it('피벗 캐시와 외부 통합 문서 캐시를 빼고, 가리키던 관계도 지운다', async () => {
  const { doc, out } = await run('a.xlsx', makeXlsx({
    strings: ['값'],
    rows: `<row r="1">${s('A1', 0)}<c r="B1"><f>[1]Sheet1!A1</f><v>5</v></c></row>`,
    workbook: '<externalReferences><externalReference r:id="r8"/></externalReferences><pivotCaches><pivotCache cacheId="1" r:id="r9"/></pivotCaches>',
    workbookRels: `<Relationship Id="r8" Type="${STR}/externalLink" Target="externalLinks/externalLink1.xml"/><Relationship Id="r9" Type="${STR}/pivotCacheDefinition" Target="pivotCache/pivotCacheDefinition1.xml"/>`,
    files: { 'xl/pivotCache/pivotCacheDefinition1.xml': '<x><s v="홍길동"/></x>', 'xl/externalLinks/externalLink1.xml': '<x><v>홍길동</v></x>' },
  }));
  const p = parts(out.bytes);
  expect(doc.notes).toHaveLength(2);
  expect(Object.keys(p).some((k) => /pivotCache|externalLinks/.test(k))).toBe(false);
  expect(Object.values(p).join('')).not.toMatch(/pivotCache|externalLink|홍길동|<f>/);
  expect(p['xl/worksheets/sheet1.xml']).toContain('<v>5</v>');
});

it('결과 점검은 모르는 부분에 남은 값을 찾아낸다', async () => {
  const { out } = await run('a.xlsx', makeXlsx({
    strings: ['이름', '홍길동', '김철수'],
    rows: `<row r="1">${s('A1', 0)}</row><row r="2">${s('A2', 1)}</row><row r="3">${s('A3', 2)}</row>`,
    files: { 'xl/unknown/new.xml': '<x>홍길동</x>' },
  }));
  expect(out.leftovers).toEqual(['홍길동']);
  expect(findLeftovers(out.bytes, ['김철수'])).toEqual([]);
});

it('여러 번 내보내도 결과가 같다', async () => {
  const { doc, out } = await run('a.xlsx', makeXlsx({ strings: ['이름', '홍길동', '김철수'], rows: `<row r="1">${s('A1', 0)}</row><row r="2">${s('A2', 1)}</row><row r="3">${s('A3', 2)}</row>` }));
  const again = doc.build(doc.units.map((u) => u.text));
  expect(parts(again.bytes)['xl/worksheets/sheet1.xml']).toContain('<v>1</v>');
  expect(parts(out.bytes)['xl/worksheets/sheet1.xml']).toContain('[이름1]');
});

it('가린 칸의 일부를 가져오는 수식이 남으면 알려 준다', async () => {
  const { out } = await run('a.xlsx', makeXlsx({
    strings: ['주민번호', '앞자리', '800101-1000008', '800101'],
    rows: `<row r="1">${s('A1', 0)}${s('B1', 1)}</row><row r="2">${s('A2', 2)}<c r="B2" t="str"><f>LEFT(A2,6)</f><v>800101</v></c></row>`,
  }));
  expect(out.notes.join()).toContain('수식이 1개');
});
