// Bundles the browser code in src/web into public/assets: one classic script (IIFE) per entry, no minification
// and no source maps. `npm run build:web` type-checks src/web first; `npm run dev:web` rebuilds on change.
// The dashboard tests import these options to check that public/assets matches the sources.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Entry names: src/web/<name>.ts is built to public/assets/<name>.js. */
export const WEB_ENTRIES = ['theme', 'login', 'dashboard'];

export const webBuildOptions = {
  absWorkingDir: root,
  entryPoints: WEB_ENTRIES.map((name) => `src/web/${name}.ts`),
  outdir: 'public/assets',
  bundle: true,
  format: 'iife',
  target: 'es2022',
  tsconfig: 'src/web/tsconfig.json',
  logLevel: 'warning',
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--watch')) {
    const context = await esbuild.context(webBuildOptions);
    await context.watch();
  } else {
    await esbuild.build(webBuildOptions);
  }
}
