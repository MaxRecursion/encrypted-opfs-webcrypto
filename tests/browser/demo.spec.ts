// End to end through the demo page, as a user would click it. Run with UPDATE_DOCS=1 to refresh
// the screenshots in docs/screenshots.

import type { Locator, Page } from '@playwright/test';
import path from 'node:path';
import { screenshotsDir, updateDocs } from './env';
import { browserInfo, expect, ledgerSummary, Profile, saveMeasurement, test } from './fixtures';

/** Screenshot of the page area from the top of `from` to the bottom of `to`. */
async function shot(page: Page, name: string, from: Locator, to: Locator = from): Promise<void> {
    if (!updateDocs) return;
    const a = (await from.boundingBox())!;
    const b = (await to.boundingBox())!;
    const scrollY = await page.evaluate(() => window.scrollY);
    const pad = 12;
    await page.screenshot({
        path: path.join(screenshotsDir, name),
        fullPage: true,
        clip: { x: a.x - pad, y: a.y + scrollY - pad, width: a.width + 2 * pad, height: b.y + b.height - a.y + 2 * pad },
    });
}

async function load(page: Page, expected: 'Cache hit' | 'Cache miss'): Promise<string> {
    await page.getByTestId('load-button').click();
    await expect(page.getByTestId('load-status')).toHaveText(expected);
    await expect(page.getByTestId('load-check')).toContainText("matches the server's totals");
    return (await page.getByTestId('load-total-ms').textContent())!;
}

test('the demo page end to end: miss, hit, query, disk, tamper, switch user, sign out', async ({ }, testInfo) => {
    test.setTimeout(5 * 60_000);
    const profile = new Profile(testInfo.outputPath('profile'), { deviceScaleFactor: updateDocs ? 2 : 1 });
    try {
        const page = await profile.open();
        const timings: Record<string, string> = {};

        // Sign in (demo only) and load: a fresh profile is a miss.
        await expect(page.getByTestId('section-signin')).toContainText('DEMO ONLY');
        await page.getByTestId('signin-alice').click();
        await expect(page.getByTestId('signed-in-as')).toHaveText('alice');
        const duckDbRequested = await page.evaluate(() =>
            performance.getEntriesByType('resource').some(entry => new URL(entry.name).pathname.includes('/lib/duckdb/')));
        expect(duckDbRequested).toBe(false);
        const summary = await ledgerSummary(page);
        timings.firstLoadMiss = await load(page, 'Cache miss');

        // A new app session (reload: the key is gone, the cookie isn't) hits the encrypted cache.
        await page.reload();
        await expect(page.getByTestId('signed-in-as')).toHaveText('alice');
        timings.reloadHit = await load(page, 'Cache hit');
        await expect(page.getByTestId('env')).toContainText('DuckDB-WASM v1.');

        // Sample query.
        await page.getByTestId('query-button').click();
        await expect(page.getByTestId('query-ms')).toBeVisible();
        await expect(page.getByTestId('currency-table').locator('tbody tr')).toHaveCount(6);
        await expect(page.getByTestId('accounts-table').locator('tbody tr')).toHaveCount(10);
        const firstAccount = page.getByTestId('accounts-table').locator('tbody tr').first();
        await expect(firstAccount.locator('td').first()).toHaveText(summary.topAccounts[0].key);
        timings.sampleQuery = (await page.getByTestId('query-ms').textContent())!;
        await shot(page, '01-data-loaded.png', page.getByTestId('header'), page.getByTestId('section-query'));

        // What's on disk: ciphertext next to a plaintext control.
        await page.getByTestId('disk-button').click();
        await expect(page.getByTestId('disk-enc-magic')).toHaveText('OPE1');
        await expect(page.getByTestId('disk-ctl-magic')).toHaveText('PAR1');
        await expect(page.getByTestId('disk-enc-par1')).toHaveText('No');
        await expect(page.getByTestId('disk-ctl-par1')).toHaveText('Yes');
        await expect(page.getByTestId('disk-enc-text')).toHaveText('None');
        await expect(page.getByTestId('disk-ctl-text')).toContainText('e.g. ACC-');
        const bytes = async (id: string) => Number((await page.getByTestId(id).textContent())!.replace(/\D/g, ''));
        expect(await bytes('disk-enc-size')).toBe(await bytes('disk-ctl-size') + 32);
        await shot(page, '02-whats-on-disk.png', page.getByTestId('section-disk'));

        // Tamper: one flipped bit makes the next load a miss, then the re-downloaded copy is a hit.
        await page.getByTestId('tamper-button').click();
        await expect(page.getByTestId('tamper-status')).toContainText('Flipped one bit');
        timings.afterTamperMiss = await load(page, 'Cache miss');
        await shot(page, '03-tamper-miss.png', page.getByTestId('section-load'), page.getByTestId('section-log'));
        timings.afterTamperHit = await load(page, 'Cache hit');

        // Switching user: bob's key can't open alice's file, so it's a miss (and bob's copy replaces it).
        await page.getByTestId('signout').click();
        await page.getByTestId('signin-bob').click();
        await expect(page.getByTestId('signed-in-as')).toHaveText('bob');
        timings.switchUserMiss = await load(page, 'Cache miss');
        timings.switchUserHit = await load(page, 'Cache hit');

        // Sign out forgets the key: the module can no longer decrypt anything.
        await page.getByTestId('signout').click();
        await expect(page.getByTestId('signin-alice')).toBeVisible();
        const afterSignOut = await page.evaluate(async () => {
            const opfs = await import('/js/opfsCrypto.js');
            return opfs.loadDecrypted('ledger.parquet').then(() => 'decrypted', (e: Error) => e.message);
        });
        expect(afterSignOut).toContain('key not loaded');
        expect(await page.request.get('/api/cache-key').then(r => r.status())).toBe(401);

        await saveMeasurement('demo', { browser: await browserInfo(page), timings });
        expect(profile.errors).toEqual([]);
    } finally {
        await profile.close();
    }
});
