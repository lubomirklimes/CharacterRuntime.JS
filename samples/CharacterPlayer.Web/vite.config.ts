import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// The player is a static site: relative asset paths (`base: './'`) let it run from any directory of a static host. The SDK is resolved
// to its public browser entry point in the repository sources, so the player always runs against the current runtime.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  resolve: {
    alias: { '@lubomirklimes/character-runtime/browser': fileURLToPath(new URL('../../src/browser/index.ts', import.meta.url)) },
  },
  server: { port: 5173, strictPort: false },
  preview: { port: 4174 },
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022', sourcemap: false },
});
