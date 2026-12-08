// The checks from docs/INTEGRATION.md's "Tested" section, run against opfsCrypto.js and the two
// DuckDB functions in duckdbCache.js, in a real browser with a real OPFS.

import { browserInfo, expect, ledgerSummary, loadKey, saveMeasurement, signIn, test } from './fixtures';

test.describe('encrypted OPFS cache glue', () => {
    test('a 1M-row Parquet stored, decrypted and queried through the glue matches the source', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');
        await loadKey(page);
        const summary = await ledgerSummary(page);

        const result = await page.evaluate(async () => {
            const glue = await import('/js/duckdbCache.js');
            const opfs = await import('/js/opfsCrypto.js');
            const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), x => x.toString(16).padStart(2, '0')).join('');
            const duckdb = await glue.init();

            const bytes = new Uint8Array(await (await fetch('/api/ledger.parquet')).arrayBuffer());
            const sourceSha = hex(await crypto.subtle.digest('SHA-256', bytes));
            const sourceSize = bytes.length;
            await glue.storeAndOpenParquet('ledger.parquet', bytes);

            const totals = await glue.query(`SELECT COUNT(*) AS n, CAST(SUM(amount) AS VARCHAR) AS total FROM read_parquet('ledger.parquet')`);
            const byCurrency = await glue.query(`SELECT currency, COUNT(*) AS n, CAST(SUM(amount) AS VARCHAR) AS total FROM read_parquet('ledger.parquet') GROUP BY currency ORDER BY currency`);
            const top = await glue.query(`SELECT account, COUNT(*) AS n, CAST(SUM(amount) AS VARCHAR) AS total FROM read_parquet('ledger.parquet') GROUP BY account ORDER BY SUM(amount) DESC, account LIMIT 10`);
            const schema = await glue.query(`SELECT column_name, column_type FROM (DESCRIBE SELECT * FROM read_parquet('ledger.parquet'))`);

            const decrypted = await opfs.loadDecrypted('ledger.parquet');
            return {
                duckdb,
                sourceSha,
                sourceSize,
                decryptedSha: hex(await crypto.subtle.digest('SHA-256', decrypted!)),
                rows: totals.rows[0][0],
                total: totals.rows[0][1],
                byCurrency: byCurrency.rows,
                top: top.rows,
                schema: schema.rows,
            };
        });

        expect(result.sourceSha).toBe(summary.sha256);
        expect(result.decryptedSha).toBe(summary.sha256); // byte for byte after the OPFS round trip
        expect(result.rows).toBe(1_000_000);
        expect(result.total).toBe(summary.totalAmount);
        expect(result.byCurrency).toEqual(summary.byCurrency.map(g => [g.key, g.entries, g.total]));
        expect(result.top).toEqual(summary.topAccounts.map(g => [g.key, g.entries, g.total]));
        expect(result.schema).toEqual([
            ['entry_id', 'BIGINT'],
            ['posting_date', 'DATE'],
            ['account', 'VARCHAR'],
            ['cost_center', 'VARCHAR'],
            ['currency', 'VARCHAR'],
            ['amount', 'DECIMAL(18,2)'],
        ]);

        await saveMeasurement('glue', { duckdb: result.duckdb, browser: await browserInfo(page), parquetBytes: result.sourceSize, rows: result.rows });
        expect(profile.errors).toEqual([]);
    });

    test('the OPFS file is OPE1 + IV + ciphertext: 32 bytes bigger, no Parquet magic, no readable text', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');
        await loadKey(page);

        const r = await page.evaluate(async () => {
            const opfs = await import('/js/opfsCrypto.js');
            const plain = new Uint8Array(await (await fetch('/api/ledger.parquet')).arrayBuffer());
            const latin1 = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return s; };
            const plainText = latin1(plain);

            await opfs.saveEncrypted('ledger.parquet', plain);
            const first = (await window.__opfs.read('ledger.parquet'))!;
            await opfs.saveEncrypted('ledger.parquet', plain);
            const second = (await window.__opfs.read('ledger.parquet'))!;
            const text = latin1(second);
            const ascii = (from: number, to: number) => text.slice(from, to);
            return {
                plainSize: plain.length,
                size: second.length,
                magic: ascii(0, 4),
                head: ascii(0, 4) === 'PAR1',
                tail: ascii(second.length - 4, second.length) === 'PAR1',
                plainHasPar1: plainText.startsWith('PAR1') && plainText.endsWith('PAR1'),
                accountIds: (text.match(/ACC-\d{5}/g) ?? []).length,
                plainAccountIds: (plainText.match(/ACC-\d{5}/g) ?? []).length,
                columnNames: ['posting_date', 'cost_center', 'entry_id'].filter(c => text.includes(c)),
                plainColumnNames: ['posting_date', 'cost_center', 'entry_id'].filter(c => plainText.includes(c)),
                sameIv: first.subarray(4, 16).every((b, i) => b === second[4 + i]),
            };
        });

        expect(r.magic).toBe('OPE1');
        expect(r.size).toBe(r.plainSize + 4 + 12 + 16); // "OPE1" + IV + GCM tag
        expect(r.head).toBe(false);
        expect(r.tail).toBe(false);
        expect(r.accountIds).toBe(0);
        expect(r.columnNames).toEqual([]);
        expect(r.sameIv).toBe(false); // a fresh random IV on every save
        // The same checks find the text in the plaintext file, so they would catch a leak.
        expect(r.plainHasPar1).toBe(true);
        expect(r.plainAccountIds).toBeGreaterThan(0);
        expect(r.plainColumnNames).toEqual(['posting_date', 'cost_center', 'entry_id']);
        expect(profile.errors).toEqual([]);
    });

    test('a new session (browser restarted on the same profile) hits the cache', async ({ profile }) => {
        let page = await profile.open();
        await signIn(page, 'alice');
        await loadKey(page);
        await page.evaluate(async () => {
            const glue = await import('/js/duckdbCache.js');
            await glue.init();
            const bytes = new Uint8Array(await (await fetch('/api/ledger.parquet')).arrayBuffer());
            await glue.storeAndOpenParquet('ledger.parquet', bytes);
        });

        await profile.close();
        page = await profile.open();

        // The key is gone with the old session: nothing usable was persisted.
        const before = await page.evaluate(async () => {
            const opfs = await import('/js/opfsCrypto.js');
            return opfs.loadDecrypted('ledger.parquet').then(() => 'loaded', (e: Error) => e.message);
        });
        expect(before).toContain('key not loaded');

        await signIn(page, 'alice'); // the demo cookie is a session cookie, so sign in again
        await loadKey(page);
        const after = await page.evaluate(async () => {
            const glue = await import('/js/duckdbCache.js');
            await glue.init();
            const hit = await glue.openCachedParquet('ledger.parquet');
            const n = hit ? (await glue.query(`SELECT COUNT(*) AS n FROM read_parquet('ledger.parquet')`)).rows[0][0] : 0;
            return { hit, n };
        });
        expect(after).toEqual({ hit: true, n: 1_000_000 });
        expect(profile.errors).toEqual([]);
    });

    test('a refresh in the same session shows the new data on two connections', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');
        await loadKey(page);

        const r = await page.evaluate(async () => {
            const glue = await import('/js/duckdbCache.js');
            await glue.init();
            const db = glue.getDb();
            const second = await db.connect();
            const make = async (rows: number, v: number) => {
                await second.query(`COPY (SELECT i AS id, ${v} AS v FROM range(${rows}) t(i)) TO 'gen.parquet' (FORMAT parquet)`);
                const buffer = await db.copyFileToBuffer('gen.parquet');
                await db.dropFile('gen.parquet');
                return buffer;
            };
            const sql = `SELECT COUNT(*)::INTEGER AS n, SUM(v)::BIGINT AS s FROM read_parquet('refresh.parquet')`;
            const both = async () => [(await glue.query(sql)).rows[0], (await second.query(sql)).toArray().map((x: any) => [Number(x.n), Number(x.s)])[0]];

            await glue.storeAndOpenParquet('refresh.parquet', await make(100_000, 1));
            const firstLoad = await both();
            await glue.storeAndOpenParquet('refresh.parquet', await make(150_000, 2)); // same name, new data
            const afterRefresh = await both();
            const cached = await glue.openCachedParquet('refresh.parquet');
            const afterReopen = await both();
            await second.close();
            return { firstLoad, afterRefresh, cached, afterReopen };
        });

        expect(r.firstLoad).toEqual([[100_000, 100_000], [100_000, 100_000]]);
        expect(r.afterRefresh).toEqual([[150_000, 300_000], [150_000, 300_000]]);
        expect(r.cached).toBe(true);
        expect(r.afterReopen).toEqual([[150_000, 300_000], [150_000, 300_000]]);
        expect(profile.errors).toEqual([]);
    });

    test('the app connection runs with DuckDB\'s external file cache off; a refresh is recorded with it on and off', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');

        const r = await page.evaluate(async () => {
            const glue = await import('/js/duckdbCache.js');
            await glue.init();
            const appSetting = (await glue.query(`SELECT current_setting('enable_external_file_cache') AS v`)).rows[0][0];

            // The same refresh sequence on two fresh DuckDB instances: default settings, and with the line.
            const duckdb = await import('/lib/duckdb/duckdb.mjs');
            const ledger = new Uint8Array(await (await fetch('/api/ledger.parquet')).arrayBuffer());
            const sql = `SELECT COUNT(*)::INTEGER AS n, CAST(SUM(amount) AS VARCHAR) AS t FROM read_parquet('l.parquet')`;
            const outcomes: Record<string, unknown> = {};
            for (const disabled of [false, true]) {
                const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker('/lib/duckdb/duckdb-browser-eh.worker.js'));
                await db.instantiate(new URL('/lib/duckdb/duckdb-eh.wasm', location.href).href);
                const a = await db.connect();
                const b = await db.connect();
                if (disabled) await a.query('SET GLOBAL enable_external_file_cache = false');
                const both = async () => {
                    const one = async (c: any) => {
                        try { const x = (await c.query(sql)).toArray()[0]; return [x.n, x.t]; }
                        catch (e: any) { return `error: ${e.message}`; }
                    };
                    return [await one(a), await one(b)];
                };
                await db.registerFileBuffer('l.parquet', ledger.slice());
                const before = await both();
                await a.query(`COPY (SELECT * REPLACE (amount + 1 AS amount) FROM read_parquet('l.parquet') WHERE entry_id % 10 <> 0) TO 'l2.parquet' (FORMAT parquet)`);
                const refreshed = await db.copyFileToBuffer('l2.parquet');
                await db.dropFile('l2.parquet');
                await db.registerFileBuffer('l.parquet', refreshed); // same name, new data
                const after = await both();
                outcomes[disabled ? 'cacheOff' : 'cacheOn'] = { before, after };
                await a.close(); await b.close(); await db.terminate();
            }
            return { appSetting, outcomes };
        });

        expect(r.appSetting).toBe(false);
        const off = r.outcomes.cacheOff as any;
        expect(off.before).toEqual([[1_000_000, expect.any(String)], [1_000_000, expect.any(String)]]);
        expect(off.after[0][0]).toBe(900_000);
        expect(off.after[1]).toEqual(off.after[0]);
        await saveMeasurement('external-file-cache', r.outcomes); // cacheOn is recorded, not asserted
        expect(profile.errors).toEqual([]);
    });

    test('a wrong key, a flipped bit, a renamed copy and an old plaintext file each give a miss and are deleted', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');
        await loadKey(page);

        const r = await page.evaluate(async () => {
            const glue = await import('/js/duckdbCache.js');
            const opfs = await import('/js/opfsCrypto.js');
            await glue.init();
            const plain = new Uint8Array(await (await fetch('/api/ledger.parquet')).arrayBuffer());
            const copy = () => plain.slice(); // storeAndOpenParquet hands its buffer to DuckDB's worker
            const outcome = async (name: string) => ({ hit: await glue.openCachedParquet(name), exists: await window.__opfs.exists(name) });

            // Control: the right key on an intact file is a hit.
            await opfs.saveEncrypted('intact.parquet', copy());
            const intact = await outcome('intact.parquet');

            // One flipped bit in the middle of the ciphertext.
            await opfs.saveEncrypted('flipped.parquet', copy());
            const raw = (await window.__opfs.read('flipped.parquet'))!;
            raw[Math.floor(raw.length / 2)] ^= 0x01;
            await window.__opfs.write('flipped.parquet', raw);
            const flipped = await outcome('flipped.parquet');

            // The same file copied under another name (the name is authenticated data).
            await opfs.saveEncrypted('original.parquet', copy());
            await window.__opfs.write('renamed.parquet', (await window.__opfs.read('original.parquet'))!);
            const renamed = await outcome('renamed.parquet');
            const originalStillOk = await outcome('original.parquet');

            // An old plaintext cache under the same name.
            await window.__opfs.write('ledger.parquet', copy());
            const plaintext = await outcome('ledger.parquet');

            // A truncated file: header but no complete GCM tag.
            await opfs.saveEncrypted('truncated.parquet', copy());
            await window.__opfs.write('truncated.parquet', (await window.__opfs.read('truncated.parquet'))!.subarray(0, 4 + 12 + 8));
            const truncated = await outcome('truncated.parquet');

            // A wrong key: another user's key, or a rotated one.
            await opfs.saveEncrypted('wrongkey.parquet', copy());
            await opfs.setKey(crypto.getRandomValues(new Uint8Array(32)));
            const wrongKey = await outcome('wrongkey.parquet');

            return { intact, flipped, renamed, originalStillOk, plaintext, truncated, wrongKey };
        });

        expect(r.intact).toEqual({ hit: true, exists: true });
        expect(r.flipped).toEqual({ hit: false, exists: false });
        expect(r.renamed).toEqual({ hit: false, exists: false });
        expect(r.originalStillOk).toEqual({ hit: true, exists: true });
        expect(r.plaintext).toEqual({ hit: false, exists: false });
        expect(r.truncated).toEqual({ hit: false, exists: false });
        expect(r.wrongKey).toEqual({ hit: false, exists: false });
        expect(profile.errors).toEqual([]);
    });

    test('empty and missing files are a miss, and the empty file is deleted', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');
        await loadKey(page);

        const r = await page.evaluate(async () => {
            const glue = await import('/js/duckdbCache.js');
            const opfs = await import('/js/opfsCrypto.js');
            await glue.init();
            await window.__opfs.write('empty.parquet', new Uint8Array(0));
            return {
                empty: await glue.openCachedParquet('empty.parquet'),
                emptyExists: await window.__opfs.exists('empty.parquet'),
                missing: await glue.openCachedParquet('missing.parquet'),
                missingLoad: await opfs.loadDecrypted('missing.parquet'),
                deleteMissing: await opfs.deleteFile('missing.parquet').then(() => 'ok', (e: Error) => e.message),
            };
        });

        expect(r).toEqual({ empty: false, emptyExists: false, missing: false, missingLoad: null, deleteMissing: 'ok' });
        expect(profile.errors).toEqual([]);
    });
});
