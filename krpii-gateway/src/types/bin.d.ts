/** wrangler는 .bin 파일을 ArrayBuffer로 묶는다 (src/index.builtin-ner.ts) */
declare module '*.bin' {
  const bytes: ArrayBuffer;
  export default bytes;
}
