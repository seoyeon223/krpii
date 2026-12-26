/** 탐지 엔진. 게이트웨이의 balanced 모드(내장 모델)와 같은 코드를 부른다. 워커와 테스트가 함께 쓴다. */
import { detectMany } from '@gateway/lib/detection';
import { registerLocalNer } from '@gateway/lib/ner-local';
import { registerStage1Wasm } from '@gateway/lib/stage1';
import { createRedactor } from '@gateway/ner-model/sdk.js';
import type { DetectItem, RawSpan } from './core/types';

export interface EngineAssets {
  stage1: Uint8Array;
  engine: Uint8Array;
  model: Uint8Array;
  tokenizer: Uint8Array;
}

export async function initEngine(a: EngineAssets): Promise<void> {
  registerStage1Wasm(a.stage1 as BufferSource);
  registerLocalNer({
    createRedactor,
    model: a.model,
    tokenizer: a.tokenizer,
    wasm: await WebAssembly.compile(a.engine as BufferSource),
  });
  await detect([{ text: '담당: 김서연', deep: true }]); // 모델을 미리 올려 첫 파일에서 기다리지 않게
}

export async function detect(items: DetectItem[]): Promise<RawSpan[][]> {
  // 게이트웨이의 길이 제한은 Workers CPU 한도 때문이라 브라우저에서는 필요 없다
  const found = await detectMany(items, 'balanced', { KRPII_NER_MAX_CHARS: '1000000000' });
  return found.map((ms) => ms.map((m) => ({ start: m.start, end: m.end, type: m.entity_type })));
}
