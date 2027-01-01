// Builds dist/: the page and one script.
import { cpSync, rmSync } from 'node:fs';
import { build } from 'esbuild';

const here = (p) => new URL(p, import.meta.url).pathname;
rmSync(here('dist'), { recursive: true, force: true });
await build({ entryPoints: [here('site/app.mjs')], bundle: true, minify: true, format: 'esm', outfile: here('dist/app.js'), define: { 'process.env.NODE_ENV': '"production"' } });
for (const f of ['index.html', '_headers']) cpSync(here(`site/${f}`), here(`dist/${f}`));
