/**
 * 게이트웨이 탐지 코드의 타입. 원본은 Workers 타입에 기대고 있어서 DOM 타입과 부딪힌다.
 * 그래서 이 페이지가 쓰는 모양만 적는다. 실제 코드는 vite.config.ts의 @gateway 별칭으로 가져온다.
 */
declare module '@gateway/lib/detection' {
  export function detectMany(
    items: Array<{ text: string; deep: boolean }>,
    mode: 'balanced',
    env: { KRPII_NER_MAX_CHARS: string },
  ): Promise<Array<Array<{ entity_type: string; start: number; end: number }>>>;
}
declare module '@gateway/lib/stage1' {
  export function registerStage1Wasm(source: WebAssembly.Module): void;
}
declare module '@gateway/lib/ner-local' {
  export function registerLocalNer(source: {
    createRedactor: unknown;
    model: Uint8Array;
    tokenizer: Uint8Array;
    wasm: WebAssembly.Module;
  }): void;
}
declare module '@gateway/ner-model/sdk.js' {
  export const createRedactor: unknown;
}
declare module '@gateway/*?url' {
  const url: string;
  export default url;
}
