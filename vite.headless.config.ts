import { defineConfig } from 'vite';

// One file for Node, with every dependency inside: no Electron and no node_modules beside it.
export default defineConfig({
  build: {
    ssr: 'src/headless/main.ts',
    outDir: 'out-headless',
    target: 'node22',
    rollupOptions: { output: { format: 'cjs', entryFileNames: 'pr-lens-review.cjs' } },
  },
  ssr: { noExternal: true, target: 'node' },
});
