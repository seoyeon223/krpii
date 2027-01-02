import { defineConfig } from 'vite';

/** Node 진입점을 dist/server.js 하나로 묶는다 (npm run build:node). 실행할 때 node_modules가 필요 없다 */
export default defineConfig({
  build: {
    ssr: 'src/index.node.ts',
    target: 'node22',
    outDir: 'dist',
    emptyOutDir: true,
    rolldownOptions: { output: { entryFileNames: 'server.js' } },
  },
  ssr: { noExternal: true },
});
