import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The sample players import the public entry points; in tests they resolve to the repository sources (as in the players' Vite builds).
  resolve: {
    alias: Object.fromEntries(['browser', 'script', 'pack', 'scriptpack'].map((entry) => [
      `@lubomirklimes/character-runtime/${entry}`, fileURLToPath(new URL(`./src/${entry}/index.ts`, import.meta.url)),
    ])),
  },
  test: {
    include: ['tests/**/*.test.ts', 'samples/*/tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 60_000,
  },
});
