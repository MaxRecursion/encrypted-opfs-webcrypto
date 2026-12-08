// Bundles DuckDB-WASM into src/Client/wwwroot/lib/duckdb so the app needs no CDN.
//
//   npm ci && npm run build:duckdb
//
// Output (gitignored, regenerate after a fresh clone or a version bump):
//   duckdb.mjs                   ES module with AsyncDuckDB (apache-arrow bundled in)
//   duckdb-browser-eh.worker.js  the DuckDB worker
//   duckdb-eh.wasm               DuckDB itself (exception-handling build)

import { build } from 'esbuild';
import { copyFile, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkgDir = path.join(root, 'node_modules', '@duckdb', 'duckdb-wasm');
const dist = path.join(pkgDir, 'dist');
const out = path.join(root, 'src', 'Client', 'wwwroot', 'lib', 'duckdb');

const { version } = JSON.parse(await readFile(path.join(pkgDir, 'package.json'), 'utf8'));
const pinned = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).devDependencies['@duckdb/duckdb-wasm'];
if (version !== pinned) {
    console.error(`Installed @duckdb/duckdb-wasm ${version} does not match the pinned ${pinned}. Run npm ci.`);
    process.exit(1);
}

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

await build({
    entryPoints: [path.join(root, 'scripts', 'duckdb-entry.mjs')],
    outfile: path.join(out, 'duckdb.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    legalComments: 'eof',
    logLevel: 'warning',
});

for (const file of ['duckdb-browser-eh.worker.js', 'duckdb-eh.wasm']) {
    await copyFile(path.join(dist, file), path.join(out, file));
}

for (const file of ['duckdb.mjs', 'duckdb-browser-eh.worker.js', 'duckdb-eh.wasm']) {
    const { size } = await stat(path.join(out, file));
    console.log(`${file.padEnd(28)} ${(size / 1024 / 1024).toFixed(1).padStart(6)} MB`);
}
console.log(`DuckDB-WASM ${version} -> ${path.relative(root, out)}`);
