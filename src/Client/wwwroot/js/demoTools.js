// demoTools.js  (client: wwwroot/js/)
//
// Demo page helpers for looking at what is actually stored in OPFS and for tampering with it.
// Not part of the integration: a real app needs only opfsCrypto.js and the two DuckDB functions.

import { deleteFile } from './opfsCrypto.js';

const CONTROL_NAME = 'plaintext-control.parquet';
const ACCOUNT_ID = /ACC-\d{5}/g;                     // values from the account column
const COLUMN_NAMES = ['posting_date', 'cost_center']; // stored in every Parquet footer

/** Describes the raw bytes of an OPFS file: size, first 32 bytes, magic numbers and readable text. */
export async function inspect(name) {
    const bytes = await readRaw(name);
    if (!bytes) return { name, exists: false };

    // Single-byte decoding preserves ASCII markers and their byte offsets.
    const text = new TextDecoder('latin1').decode(bytes);
    const magic = text.slice(0, 4);
    let accountIds = 0;
    let firstAccountId = null;
    for (const match of text.matchAll(ACCOUNT_ID)) {
        firstAccountId ??= match[0];
        accountIds++;
    }
    return {
        name,
        exists: true,
        size: bytes.length,
        headHex: Array.from(bytes.subarray(0, 32), b => b.toString(16).padStart(2, '0')).join(' '),
        magic: magic.replace(/[^\x20-\x7e]/g, '.'),
        startsWithOpe1: magic === 'OPE1',
        parquetMagic: magic === 'PAR1' || text.endsWith('PAR1'),
        accountIds,
        firstAccountId,
        columnNames: COLUMN_NAMES.filter(c => text.includes(c)),
    };
}

/**
 * Control for comparison: downloads the same Parquet file, writes it to OPFS unencrypted (which is
 * what a cache without encryption would do), inspects it and deletes it again straight away.
 */
export async function inspectPlaintextControl(url) {
    const response = await fetch(url, { credentials: 'same-origin' });
    if (!response.ok) throw new Error(`Download failed: ${response.status}`);
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(CONTROL_NAME, { create: true });
    try {
        const writable = await handle.createWritable();
        if (response.body) await response.body.pipeTo(writable);
        else await writable.close();
        return await inspect(CONTROL_NAME);
    } finally {
        await deleteFile(CONTROL_NAME);
    }
}

/** Flips one bit in the middle of the file, as if someone had edited it. Returns what changed. */
export async function flipOneBit(name) {
    const bytes = await readRaw(name);
    if (!bytes) return null;
    const offset = Math.floor(bytes.length / 2);
    const before = bytes[offset];
    bytes[offset] ^= 0x01;
    await writeRaw(name, bytes);
    return { offset, before, after: bytes[offset], size: bytes.length };
}

/** Lists the files in the OPFS root with their sizes. */
export async function list() {
    const root = await navigator.storage.getDirectory();
    const files = [];
    for await (const [name, handle] of root.entries()) {
        if (handle.kind === 'file') files.push({ name, size: (await handle.getFile()).size });
    }
    return files.sort((a, b) => a.name.localeCompare(b.name));
}

async function readRaw(name) {
    try {
        const root = await navigator.storage.getDirectory();
        return new Uint8Array(await (await (await root.getFileHandle(name)).getFile()).arrayBuffer());
    } catch (e) {
        if (e.name === 'NotFoundError') return null;
        throw e;
    }
}

async function writeRaw(name, bytes) {
    const root = await navigator.storage.getDirectory();
    const writable = await (await root.getFileHandle(name, { create: true })).createWritable();
    await writable.write(bytes);
    await writable.close();
}
