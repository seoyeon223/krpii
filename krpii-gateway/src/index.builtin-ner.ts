/**
 * 이름·주소 모델을 Worker에 내장한 진입점. NER 서버 없이 balanced 모드를 쓴다.
 *
 *   npm run dev:ner / npm run deploy:ner
 *
 * 기본 진입점(index.ts)과 나눈 이유: fast 모드만 쓰는 배포에 15.5MB짜리 모델을 넣지 않기 위해서다.
 * wrangler는 .bin을 ArrayBuffer로, .wasm을 WebAssembly.Module로 묶는다.
 */

import wasm from './ner-model/engine.wasm';
import model from './ner-model/model.bin';
import { createRedactor } from './ner-model/sdk.js';
import tokenizer from './ner-model/tokenizer.bin';
import { registerLocalNer } from './lib/ner-local';

registerLocalNer({ createRedactor, model, tokenizer, wasm });

export { default, BudgetCounter } from './index';
