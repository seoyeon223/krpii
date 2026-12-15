/**
 * Stage 1 — krpii-detect(Rust)를 WASM으로 빌드해서 호출.
 *
 * 빌드: `npm run build:wasm` → src/wasm/krpii_detect{.js,_bg.wasm}
 *   (wrangler.toml의 [build] command가 배포 전에 자동 실행)
 *
 * 초기화:
 *   - Worker: src/index.ts 가 .wasm 을 WebAssembly.Module 로 import 해서 registerStage1Wasm() 호출
 *   - 테스트/벤치마크: 파일 바이트를 읽어 registerStage1Wasm() 호출
 *
 * WASM이 초기화되지 않았으면 예외를 던진다 (fail-closed).
 * 탐지 없이 원문을 LLM으로 넘기는 경로를 만들지 않기 위해 TypeScript 폴백은 두지 않는다.
 */

import { detect_text, initSync } from '../wasm/krpii_detect.js';
import type { PiiMatch } from '../types';

type WasmSource = WebAssembly.Module | BufferSource;

let pending: WasmSource | null = null;
let ready = false;

export function registerStage1Wasm(source: WasmSource): void {
  pending = source;
}

function ensureReady(): void {
  if (ready) return;
  if (!pending) {
    throw new Error('Stage 1 WASM module is not registered (fail-closed)');
  }
  initSync({ module: pending });
  ready = true;
}

interface WasmMatch {
  entity_type: string;
  start: number; // UTF-16 오프셋 (Rust 쪽에서 변환)
  end: number;
  matched_text: string;
  confidence: number;
  checksum_valid: boolean | null;
}

export function detectStage1(text: string): PiiMatch[] {
  ensureReady();
  const raw = JSON.parse(detect_text(text)) as WasmMatch[];
  return raw.map((m) => ({
    entity_type: m.entity_type,
    start: m.start,
    end: m.end,
    matched_text: m.matched_text,
    confidence: Math.round(m.confidence * 100) / 100,
    checksum_valid: m.checksum_valid ?? undefined,
    source: 'regex' as const,
  }));
}
