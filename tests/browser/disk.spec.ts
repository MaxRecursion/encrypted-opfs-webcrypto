// Looks at the browser profile on disk after the browser has closed: is there plaintext anywhere?
// Every negative check has a positive control next to it that proves the scan would find a leak.

import { expect, Profile, saveMeasurement, scanForPlaintext, signIn, test } from './fixtures';

const PLAINTEXT = [/ACC-\d{5}/, /posting_date/, /cost_center/];

async function scan(profile: Profile) {
    await profile.close(); // flush everything to disk first
    return scanForPlaintext(profile.dir, PLAINTEXT);
}

test.describe('the browser profile on disk', () => {
    test('holds no plaintext after a load, a query and a reload through the demo page', async ({ profile }) => {
        let page = await profile.open();
        await page.getByTestId('signin-alice').click();
        await page.getByTestId('load-button').click();
        await expect(page.getByTestId('load-status')).toHaveText('Cache miss');
        await page.getByTestId('query-button').click();
        await expect(page.getByTestId('accounts-table')).toContainText('ACC-');
        await page.reload();
        await page.getByTestId('load-button').click();
        await expect(page.getByTestId('load-status')).toHaveText('Cache hit');
        expect(profile.errors).toEqual([]);

        const result = await scan(profile);
        await saveMeasurement('disk-scan-app', { files: result.files, bytes: result.bytes, hits: result.hits });
        expect(result.files).toBeGreaterThan(0);
        expect(result.hits).toEqual([]);
    });

    test('control: an unencrypted OPFS file is found by the scan', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');
        await page.evaluate(async () => {
            const bytes = new Uint8Array(await (await fetch('/api/ledger.parquet')).arrayBuffer());
            await window.__opfs.write('plaintext.parquet', bytes);
        });

        const result = await scan(profile);
        await saveMeasurement('disk-scan-opfs-control', { files: result.files, bytes: result.bytes, hits: result.hits });
        expect(result.hits.map(h => h.pattern)).toEqual(expect.arrayContaining(PLAINTEXT.map(p => p.source)));
    });

    test('the HTTP cache keeps no copy of the no-store Parquet response, but keeps one without no-store', async ({ profile }, testInfo) => {
        // With no-store, as the app serves it.
        let page = await profile.open();
        await signIn(page, 'alice');
        const withNoStore = await page.evaluate(async () => (await fetch('/api/ledger.parquet')).headers.get('cache-control'));
        const clean = await scan(profile);

        // The same bytes without Cache-Control (the endpoint without .WithNoStore()), in a second profile.
        const control = new Profile(testInfo.outputPath('profile-without-no-store'));
        page = await control.open();
        await signIn(page, 'alice');
        const withoutNoStore = await page.evaluate(async () => (await fetch('/api/testing/ledger-without-no-store.parquet')).headers.get('cache-control'));
        const leaked = await scan(control);
        await control.close();

        await saveMeasurement('disk-scan-http-cache', {
            withNoStore: { cacheControl: withNoStore, files: clean.files, bytes: clean.bytes, hits: clean.hits },
            withoutNoStore: { cacheControl: withoutNoStore, files: leaked.files, bytes: leaked.bytes, hits: leaked.hits },
        });
        expect(withNoStore).toBe('no-store');
        expect(clean.hits).toEqual([]);
        expect(withoutNoStore).toBeNull();
        expect(leaked.hits.length).toBeGreaterThan(0);
        expect(leaked.hits.every(h => /cache/i.test(h.file))).toBe(true); // found in the HTTP cache folder
    });
});
