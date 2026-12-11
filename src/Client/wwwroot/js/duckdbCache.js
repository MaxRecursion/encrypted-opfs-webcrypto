// duckdbCache.js  (client: wwwroot/js/)
//
// Owns the app's DuckDB-WASM instance and its connection, and opens the Parquet file through the
// encrypted OPFS cache (opfsCrypto.js). DuckDB runs on its default in-memory database: nothing it
// holds is written to disk. DuckDB-WASM is self-hosted from ../lib/duckdb (npm run build:duckdb).

import * as duckdb from '../lib/duckdb/duckdb.mjs';
import { saveEncrypted, loadDecrypted } from './opfsCrypto.js';

let db = null;   // AsyncDuckDB
let conn = null; // its connection
let starting = null;

/** Starts DuckDB once. Safe to call repeatedly. Returns the DuckDB version, e.g. "v1.5.4". */
export function init() {
    starting ??= start().catch(e => { starting = null; throw e; });
    return starting;
}

async function start() {
    const base = new URL('../lib/duckdb/', import.meta.url);
    const worker = new Worker(new URL('duckdb-browser-eh.worker.js', base));
    db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
    await db.instantiate(new URL('duckdb-eh.wasm', base).href);
    conn = await db.connect();
    await conn.query('SET GLOBAL enable_external_file_cache = false').catch(() => { }); // DuckDB before 1.3 has no such cache
    return (await conn.query('SELECT version() AS v')).toArray()[0].v;
}

/** Opens the cached file if there is a usable one. Returns false on a cache miss. */
export async function openCachedParquet(name) {
    const bytes = await loadDecrypted(name);
    if (!bytes) return false;
    await db.registerFileBuffer(name, bytes); // plaintext stays in memory only
    return true;
}

/** After a fresh download: keep an encrypted copy for next time, then give the plaintext to DuckDB. */
export async function storeAndOpenParquet(name, bytes) {
    await saveEncrypted(name, bytes);         // first: registerFileBuffer hands the buffer over to DuckDB's worker
    await db.registerFileBuffer(name, bytes);
}

/** Download from the app's cookie-authenticated API without copying Parquet through .NET. */
export async function downloadAndOpenParquet(name, url) {
    const start = performance.now();
    const response = await fetch(new URL(url, document.baseURI), {
        mode: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
    });
    if (!response.ok) throw new Error(`Parquet download failed (HTTP ${response.status}).`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const downloadMs = performance.now() - start;
    const downloadBytes = bytes.byteLength;

    const storeStart = performance.now();
    await storeAndOpenParquet(name, bytes);
    return { downloadMs, downloadBytes, storeMs: performance.now() - storeStart };
}

/** Drops the decrypted copy from DuckDB's memory, e.g. on sign-out. */
export async function forgetParquet(name) {
    if (db) await db.dropFile(name);
}

/**
 * Runs SQL on the app's connection. Returns { columns, rows, ms } with rows as arrays of plain
 * JSON values (BIGINT becomes a number when it fits, otherwise a string), ready for .NET interop.
 * Cast DECIMAL columns to VARCHAR in the SQL to keep them exact.
 */
export async function query(sql) {
    const t0 = performance.now();
    const table = await conn.query(sql);
    const ms = performance.now() - t0;
    const columns = table.schema.fields.map(f => f.name);
    const rows = Array.from(table, row => columns.map(c => plain(row[c])));
    return { columns, rows, ms };
}

/** For tests and diagnostics only: the AsyncDuckDB instance. */
export function getDb() {
    return db;
}

function plain(value) {
    if (typeof value === 'bigint')
        return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
    if (value instanceof Date) return value.toISOString();
    if (value === undefined) return null;
    return value;
}
