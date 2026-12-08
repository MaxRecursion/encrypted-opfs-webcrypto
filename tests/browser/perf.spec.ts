// Round-trip timings for large files, and what the encryption adds over a plain OPFS write and read.
// Every figure is the median of 3 runs. Results go to tests/browser/.measurements/perf.json, and
// `npm run results` turns them into docs/results.md.

import { browserInfo, expect, loadKey, saveMeasurement, signIn, test } from './fixtures';

test('100 MB and 300 MB round trips, and the overhead against plain OPFS (median of 3)', async ({ profile }) => {
    test.setTimeout(15 * 60_000);
    const page = await profile.open();
    await signIn(page, 'alice');
    await loadKey(page);

    const results = await page.evaluate(async () => {
        const opfs = await import('/js/opfsCrypto.js');
        const MB = 1024 * 1024;
        const median3 = (xs: number[]) => [...xs].sort((a, b) => a - b)[1];
        const time = async <T>(fn: () => Promise<T>): Promise<[number, T]> => {
            const t0 = performance.now();
            const value = await fn();
            return [performance.now() - t0, value];
        };
        // Incompressible test data (xorshift32), so neither the disk nor anything else can cheat.
        const fill = (n: number) => {
            const bytes = new Uint8Array(n);
            const words = new Uint32Array(bytes.buffer);
            let x = 0x9e3779b9;
            for (let i = 0; i < words.length; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; words[i] = x >>> 0; }
            return bytes;
        };
        const equal = (a: Uint8Array, b: Uint8Array) => {
            if (a.length !== b.length) return false;
            const wa = new Uint32Array(a.buffer, a.byteOffset, a.length >>> 2);
            const wb = new Uint32Array(b.buffer, b.byteOffset, b.length >>> 2);
            for (let i = 0; i < wa.length; i++) if (wa[i] !== wb[i]) return false;
            return true;
        };
        const plainWrite = async (name: string, data: Uint8Array) => {
            const root = await navigator.storage.getDirectory();
            const w = await (await root.getFileHandle(name, { create: true })).createWritable();
            await w.write(data);
            await w.close();
        };
        const plainRead = async (name: string) => {
            const root = await navigator.storage.getDirectory();
            return new Uint8Array(await (await (await root.getFileHandle(name)).getFile()).arrayBuffer());
        };

        // Warm up the code paths once with 8 MB, untimed.
        const warm = fill(8 * MB);
        await plainWrite('warm.bin', warm); await plainRead('warm.bin'); await window.__opfs.remove('warm.bin');
        await opfs.saveEncrypted('warm.bin', warm); await opfs.loadDecrypted('warm.bin'); await opfs.deleteFile('warm.bin');

        const out: Record<string, unknown> = {};
        for (const sizeMb of [100, 300]) {
            const data = fill(sizeMb * MB);
            const runs = { save: [] as number[], load: [] as number[], plainWrite: [] as number[], plainRead: [] as number[] };
            let roundTripsMatch = true;
            for (let i = 0; i < 3; i++) {
                if (sizeMb === 100) {
                    const [w] = await time(() => plainWrite('plain.bin', data));
                    const [r, back] = await time(() => plainRead('plain.bin'));
                    runs.plainWrite.push(w);
                    runs.plainRead.push(r);
                    roundTripsMatch &&= equal(back, data);
                    await window.__opfs.remove('plain.bin');
                }
                const [s] = await time(() => opfs.saveEncrypted('big.bin', data));
                const [l, back] = await time(() => opfs.loadDecrypted('big.bin'));
                runs.save.push(s);
                runs.load.push(l);
                roundTripsMatch &&= back !== null && equal(back, data);
                await opfs.deleteFile('big.bin');
            }

            // AES-GCM alone, in memory, for comparison.
            const crypto = { encrypt: [] as number[], decrypt: [] as number[] };
            if (sizeMb === 100) {
                const key = await globalThis.crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
                for (let i = 0; i < 3; i++) {
                    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
                    const [e, ct] = await time(() => globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data));
                    const [d] = await time(() => globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct));
                    crypto.encrypt.push(e);
                    crypto.decrypt.push(d);
                }
            }

            out[`${sizeMb}MB`] = {
                sizeMb,
                roundTripsMatch,
                runs,
                crypto,
                median: {
                    save: median3(runs.save),
                    load: median3(runs.load),
                    plainWrite: runs.plainWrite.length ? median3(runs.plainWrite) : null,
                    plainRead: runs.plainRead.length ? median3(runs.plainRead) : null,
                    encryptOnly: crypto.encrypt.length ? median3(crypto.encrypt) : null,
                    decryptOnly: crypto.decrypt.length ? median3(crypto.decrypt) : null,
                },
            };
        }
        return { results: out, hardwareConcurrency: navigator.hardwareConcurrency };
    });

    const r100 = results.results['100MB'] as any;
    const r300 = results.results['300MB'] as any;
    expect(r100.roundTripsMatch).toBe(true);
    expect(r300.roundTripsMatch).toBe(true);

    await saveMeasurement('perf', {
        browser: await browserInfo(page),
        hardwareConcurrency: results.hardwareConcurrency,
        ...results.results,
        overhead100MB: {
            write: r100.median.save - r100.median.plainWrite,
            read: r100.median.load - r100.median.plainRead,
        },
    });
    expect(profile.errors).toEqual([]);
});
