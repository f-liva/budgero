import { build } from 'esbuild';

await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/headless.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['sql.js'],
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  alias: {
    '@lingui/core/macro': './src/platform/lingui.ts',
    '@shared/runtime/global': './src/platform/global.ts',
    '@shared': '../app/src/shared',
    '@budgero/core/browser': '../core/src/browser.ts',
    '@budgero/core': '../core/src',
    '@budgero/runtime': '../runtime/src/index.ts',
  },
});
