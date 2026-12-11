// opfsCrypto.js  (client: put in wwwroot/js/)
//
// Encryption at rest for files cached in OPFS (the browser's Origin Private File System).
// AES-256-GCM through the browser's own Web Crypto API, which is native and hardware-accelerated.
// The key comes from the server after sign-in, is imported as non-extractable and lives only
// in this page's memory. It is never written to OPFS, IndexedDB or localStorage.
//
// File layout:  "OPE1" (4 bytes) | IV (12 bytes) | ciphertext + 16-byte GCM tag
// The file name is bound in as additional authenticated data, so a renamed or swapped
// file fails to decrypt.
//
// Import this module by the same URL everywhere (C# and your DuckDB module) so they share one key.

const MAGIC = new Uint8Array([0x4f, 0x50, 0x45, 0x31]); // "OPE1"
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + IV_BYTES;
const encoder = new TextEncoder();

let key = null; // CryptoKey, non-extractable

/** Import the 32-byte key from the server. The incoming bytes are wiped afterwards. */
export async function setKey(rawKey) {
    try {
        if (!(rawKey instanceof Uint8Array) || rawKey.length !== 32)
            throw new Error('Expected a 32-byte AES key.');
        key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt', 'decrypt']);
    } finally {
        if (rawKey instanceof Uint8Array) rawKey.fill(0);
    }
}

/** Forget the key, e.g. on sign-out. */
export function clearKey() {
    key = null;
}

/** Encrypt `data` (a Uint8Array) and write it to OPFS as `name`. The old file stays intact until the write completes. */
export async function saveEncrypted(name, data) {
    const k = requireKey();
    const header = new Uint8Array(HEADER_BYTES);
    header.set(MAGIC);
    const iv = crypto.getRandomValues(header.subarray(MAGIC.length));
    const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(name) }, k, data);

    const handle = await (await navigator.storage.getDirectory()).getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    try {
        await writable.write(header);
        await writable.write(ciphertext);
        await writable.close();
    } catch (e) {
        await writable.abort().catch(() => { });
        throw e;
    }
}

/**
 * Read `name` from OPFS and decrypt it. Returns a Uint8Array, or null when there is nothing usable:
 * no file, an old plaintext file, a file written with another key (rotated key, another user)
 * or a modified file. Unusable files are deleted. Treat null as a cache miss and download again.
 */
export async function loadDecrypted(name) {
    const k = requireKey();
    let file;
    try {
        file = await (await (await navigator.storage.getDirectory()).getFileHandle(name)).getFile();
    } catch (e) {
        if (e.name === 'NotFoundError') return null;
        throw e;
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length >= HEADER_BYTES + TAG_BYTES && MAGIC.every((b, i) => bytes[i] === b)) {
        try {
            const plain = await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: bytes.subarray(MAGIC.length, HEADER_BYTES), additionalData: encoder.encode(name) },
                k, bytes.subarray(HEADER_BYTES));
            return new Uint8Array(plain);
        } catch (e) {
            if (e.name !== 'OperationError') throw e; // OperationError = wrong key or modified file
        }
    }
    await deleteFile(name);
    return null;
}

/** Delete a file from OPFS. No error if it doesn't exist. */
export async function deleteFile(name) {
    try {
        await (await navigator.storage.getDirectory()).removeEntry(name);
    } catch (e) {
        if (e.name !== 'NotFoundError') throw e;
    }
}

function requireKey() {
    if (!key) throw new Error('OPFS cache key not loaded. Fetch it from the server and call setKey() first.');
    return key;
}
