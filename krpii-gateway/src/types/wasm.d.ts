// wrangler는 .wasm import를 컴파일된 WebAssembly.Module로 제공한다
declare module '*.wasm' {
  const module: WebAssembly.Module;
  export default module;
}
