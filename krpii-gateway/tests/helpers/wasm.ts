/**
 * 테스트/벤치마크용 WASM 초기화. Worker에서는 src/index.ts가 대신 한다.
 * 먼저 `npm run build:wasm` 으로 src/wasm/ 을 만들어야 한다.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { registerStage1Wasm } from '../../src/lib/stage1';

export async function initStage1ForTests(): Promise<void> {
  const path = fileURLToPath(new URL('../../src/wasm/krpii_detect_bg.wasm', import.meta.url));
  registerStage1Wasm(readFileSync(path));
}
