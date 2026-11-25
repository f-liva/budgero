import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    // same aliases as esbuild.mjs (first match wins): test the sources, not a stale dist
    alias: [
      { find: '@lingui/core/macro', replacement: at('./src/platform/lingui.ts') },
      { find: '@shared/runtime/global', replacement: at('./src/platform/global.ts') },
      { find: '@shared', replacement: at('../app/src/shared') },
      { find: '@budgero/core/browser', replacement: at('../core/src/browser.ts') },
      { find: '@budgero/core', replacement: at('../core/src') },
      { find: '@budgero/runtime', replacement: at('../runtime/src/index.ts') },
    ],
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
    globalSetup: ['test/bench.global-setup.ts'],
  },
});
