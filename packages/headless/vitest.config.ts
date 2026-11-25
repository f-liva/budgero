import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: {
    // same alias as esbuild.mjs: test the runtime sources, not a stale dist
    alias: { '@budgero/runtime': fileURLToPath(new URL('../runtime/src/index.ts', import.meta.url)) },
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
  },
});
