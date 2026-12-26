export interface DetectItem {
  text: string;
  /** 이름·주소 모델까지 돌릴지. false면 번호 규칙만 */
  deep: boolean;
}

export interface RawSpan {
  start: number;
  end: number;
  type: string;
}

export type Detector = (items: DetectItem[], onProgress?: (ratio: number) => void, signal?: AbortSignal) => Promise<RawSpan[][]>;

export interface Column {
  index: number;
  header: string;
  /** 머리글이나 내용으로 정해진 종류. 있으면 칸 전체를 가린다 */
  rule?: string;
  /** 사용자가 고른 처리 */
  mode: 'auto' | 'mask' | 'keep';
}

/** 검사하고 가리는 가장 작은 단위: 칸 하나, 메모 하나, 글 한 덩어리 */
export interface Unit {
  text: string;
  /** 탐지할 때 앞에 붙이는 말 (표의 머리글). "계좌번호" 열의 숫자는 이 말이 있어야 계좌로 판정된다 */
  context?: string;
  deep: boolean;
  /** 정해져 있는 종류 (양식의 "성명" 옆 칸, 메모 작성자) */
  whole?: string;
  /** 형식으로 이미 알 수 있는 범위 (카카오톡 말한 사람) */
  preset?: RawSpan[];
  column?: Column;
  /** "이름", "연락처" 같은 항목 이름. 검사하지 않는다 */
  label?: boolean;
  /** 아는 항목 이름이 섞인 머리글 줄의 다른 칸, 시트 이름. 짧은 단어라 모델이 이름으로 잘못 보기 쉽다 */
  title?: boolean;
  /** 화면에 표로 보이지 않는 곳 (메모, 수식 속 글자, 링크) */
  place?: string;
  found: RawSpan[];
}

export interface Table {
  name: string;
  columns: Column[];
  /** 행 → 열 번호 → 단위 */
  rows: Array<{ index: number; cells: Map<number, Unit> }>;
}

export interface Doc {
  kind: 'text' | 'csv' | 'xlsx';
  name: string;
  nameUnit: Unit;
  units: Unit[];
  tables: Table[];
  /** 검사하지 못했거나 빼고 내보내는 부분. 사용자에게 그대로 보여 준다 */
  notes: string[];
  /** units와 같은 순서의 결과 문자열로 새 파일을 만든다. 여러 번 불러도 된다 */
  build(texts: string[]): { bytes: Uint8Array; ext: string; mime: string; notes: string[] };
}

/** 사용자에게 그대로 보여 줄 수 있는 오류 */
export class FileError extends Error {}
