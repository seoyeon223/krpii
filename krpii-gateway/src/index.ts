/**
 * KrPII Gateway — Cloudflare Workers 진입점.
 *
 * krpii-detect(Rust)를 WASM으로 빌드한 모듈을 등록하고 Hono 앱을 내보낸다.
 * wrangler는 .wasm import를 WebAssembly.Module(CompiledWasm)로 번들한다.
 * 모듈은 첫 탐지 호출 때 동기적으로 인스턴스화된다 (lib/stage1.ts).
 */

import wasmModule from './wasm/krpii_detect_bg.wasm';
import { registerStage1Wasm } from './lib/stage1';
import app from './app';
import { cloudflareEnv, type CloudflareBindings } from './platform/cloudflare';

registerStage1Wasm(wasmModule);

export default {
  fetch: (req, bindings, ctx) => app.fetch(req, cloudflareEnv(bindings), ctx),
} satisfies ExportedHandler<CloudflareBindings>;

// 가상키별 일일 예산 카운터 (wrangler.toml [[durable_objects.bindings]] BUDGET)
export { BudgetCounter } from './lib/budget-counter';
