import { beforeAll, describe, expect, it } from 'vitest';
import { headerKind } from '../src/core/kinds';
import { decodeText, parseCsv } from '../src/core/textfile';
import { SAMPLE } from '../src/sample';
import { loadEngine, run } from './helpers';

beforeAll(loadEngine);

describe('CSV', () => {
  it('머리글로 종류를 알아보고, 본문의 같은 이름도 같은 표시로 가린다', async () => {
    const { text } = await run('a.csv', '이름,연락처,비고\n홍길동,010-1234-5678,\n김서연,01022223333,홍길동 소개\n');
    expect(text).toBe('\ufeff이름,연락처,비고\n[이름1],[전화번호1],\n[이름2],[전화번호2],[이름1] 소개\n');
  });

  it('예시 파일에 원래 값이 남지 않고 상품 정보는 그대로다', async () => {
    const { text } = await run('sample.csv', SAMPLE);
    for (const v of ['서연', '박지훈', '이하은', '최미경', '정우진', '한지민', '2345', '4321', '3333', '테헤란로', '대학로', 'woojin']) expect(text).not.toContain(v);
    for (const v of ['20261201-0001', '무선 이어폰', '블루투스 스피커', '87000', '문 앞에 놔 주세요']) expect(text).toContain(v);
  });

  it('머리글에 있는 "계좌번호"를 문맥으로 쓰고, 상품명·회사명 열은 이름으로 보지 않는다', async () => {
    const { text } = await run('a.csv', '상품이름,환불 계좌,수량\n사과,110-123-456789,3\n배,110-987-654321,1\n');
    expect(text).toContain('사과,[계좌번호1],3');
  });

  it('바뀌지 않은 칸의 따옴표와 줄바꿈 방식을 지킨다', async () => {
    const { text } = await run('a.csv', '이름,메모\r\n홍길동,"큰 ""상자"", 2개"\r\n김철수,"001"\r\n');
    expect(text).toBe('\ufeff이름,메모\r\n[이름1],"큰 ""상자"", 2개"\r\n[이름2],"001"\r\n');
  });

  it('열을 그대로 두거나 전체를 가릴 수 있고, 값 하나만 되돌릴 수 있다', async () => {
    const csv = '이름,사번,부서\n홍길동,A1,영업팀\n김철수,A2,개발팀\n';
    const keep = await run('a.csv', csv, (d) => {
      d.tables[0].columns[0].mode = 'keep';
      d.tables[0].columns[1].mode = 'mask';
    });
    expect(keep.text).toBe('\ufeff이름,사번,부서\n홍길동,[가림1],영업팀\n김철수,[가림2],개발팀\n');
    const one = await run('a.csv', csv, (_, c) => c.kept.add('PERSON|홍길동'));
    expect(one.text).toContain('홍길동,A1');
    expect(one.text).not.toContain('김철수');
  });

  it('CSV를 끝까지 읽는다', () => {
    const read = (s: string) => parseCsv(s, ',').map((r) => r.cells.map((c) => c.value));
    expect(read('a,b\n1,')).toEqual([['a', 'b'], ['1', '']]);
    expect(read('a,"x\ny"\n')).toEqual([['a', 'x\ny']]);
    expect(read('a,"안 닫힘')).toEqual([['a', '안 닫힘']]);
  });
});

describe('텍스트', () => {
  it('카카오톡에서 말한 사람과 대화 속 같은 사람을 가린다', async () => {
    const { text } = await run('KakaoTalk.txt', '홍길동 님과 카카오톡 대화\n[홍길동] [오후 3:12] 안녕\n[김철] [오후 3:13] 홍길동 번호 010-1234-5678이야\n2026년 1월 2일 오후 3:12, 박지훈 : 확인\n');
    expect(text).toBe('[이름1] 님과 카카오톡 대화\n[[이름1]] [오후 3:12] 안녕\n[[이름2]] [오후 3:13] [이름1] 번호 [전화번호1]이야\n2026년 1월 2일 오후 3:12, [이름3] : 확인\n');
  });

  it('직접 더한 말을 모두 가린다', async () => {
    const { text } = await run('a.txt', '별하늘 프로젝트는 별하늘팀이 한다', (_, c) => c.words.push('별하늘'));
    expect(text).toBe('[가림1] 프로젝트는 [가림1]팀이 한다');
  });

  it('긴 글을 나눠 검사해도 원문 그대로 이어진다', async () => {
    const src = '오늘 회의에서는 일정과 예산을 정리했다.\n'.repeat(200);
    expect((await run('a.txt', src)).text).toBe(src);
  });

  it('CP949와 UTF-16을 읽는다', () => {
    expect(decodeText(new Uint8Array([0xc8, 0xab, 0xb1, 0xe6, 0xb5, 0xbf]))).toBe('홍길동');
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x4d, 0xd6]))).toBe('홍');
  });

  it('파일 이름의 개인정보도 가린다', async () => {
    const { out } = await run('홍길동_상담.csv', '이름,메모\n홍길동,없음\n김철수,없음\n');
    expect(out.name).toBe('[이름1]_상담_가림.csv');
  });
});

it('머리글 종류', () => {
  const cases: Array<[string, string | undefined]> = [
    ['고객명', 'PERSON'], ['성 명', 'PERSON'], ['수취인 연락처', 'PHONE'], ['이메일 주소', 'EMAIL'], ['상세주소', 'ADDRESS'], ['생년월일(6자리)', 'BIRTH'],
    ['상품명', undefined], ['회사이름', undefined], ['파일 이름', undefined], ['비고', undefined], ['Product Name', undefined], ['Name', 'PERSON'],
  ];
  for (const [h, k] of cases) expect(headerKind(h), h).toBe(k);
});

it('지원하지 않는 형식은 이유를 알려 준다', async () => {
  await expect(run('a.xls', 'x')).rejects.toThrow('.xlsx');
  await expect(run('a.pdf', 'x')).rejects.toThrow('엑셀');
  await expect(run('a.xlsx', new Uint8Array([0xd0, 0xcf, 1, 2]))).rejects.toThrow('암호');
});

it('이름이 아닌 흔한 말과 머리글을 가리지 않고, 관계를 나타내는 말은 떼고 가린다', async () => {
  const { text } = await run('a.csv', '이름,라벨,메모\n김서연,가,부재 시 전화 주세요\n홍길동,나,배우자 김서연 연락 바람\n');
  expect(text).toBe('\ufeff이름,라벨,메모\n[이름1],가,부재 시 전화 주세요\n[이름2],나,배우자 [이름1] 연락 바람\n');
});
