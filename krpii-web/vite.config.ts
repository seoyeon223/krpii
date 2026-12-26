import { copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const gateway = fileURLToPath(new URL('../krpii-gateway/src', import.meta.url));

export default defineConfig({
  base: './', // GitHub Pages의 하위 경로(/krpii/)에서도 그대로 열리게
  resolve: { alias: { '@gateway': gateway } },
  server: { fs: { allow: ['..'] } },
  // .wasm·.bin은 import가 아니라 ?url로 받아 메인 스레드에서 fetch한다
  assetsInclude: ['**/*.bin'],
  build: { target: 'es2022' },
  // file://로 연 한 파일 버전에서는 blob 모듈 워커가 뜨지 않아 일반 스크립트로 만든다
  worker: { format: 'iife' },
  plugins: [
    {
      // 함께 배포하는 모델(CC BY-SA 4.0)과 엔진(Apache-2.0)의 라이선스 고지
      name: 'model-notices',
      apply: 'build',
      closeBundle() {
        for (const f of ['LICENSE', 'NOTICE']) copyFileSync(`${gateway}/ner-model/${f}`, `dist/newmean-pii-${f}.txt`);
        copyFileSync(`${gateway}/ner-model/MODEL-NOTICE.md`, 'dist/krpii-ner-ko-NOTICE.txt');
      },
    },
  ],
  test: { environment: 'jsdom', testTimeout: 30_000 },
});
