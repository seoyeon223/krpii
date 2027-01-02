import { defineConfig } from 'vite';

/** Node 진입점을 dist/server.js로, 모델 워커를 dist/ner-worker.js로 묶는다 (npm run build:node). 실행할 때 node_modules가 필요 없다 */
export default defineConfig({
  build: {
    ssr: true,
    target: 'node22',
    outDir: 'dist',
    emptyOutDir: true,
    rolldownOptions: {
      input: { server: 'src/index.node.ts', 'ner-worker': 'src/ner-worker.node.ts' },
      output: { entryFileNames: '[name].js', chunkFileNames: '[name].js' },
    },
  },
  ssr: { noExternal: true },
});
