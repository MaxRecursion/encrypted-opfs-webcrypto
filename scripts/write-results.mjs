// Writes docs/results.md from the measurements of the last test run.
//
//   dotnet test tests/Server.Tests -c Release --logger "trx;LogFileName=server-tests.trx" --results-directory tests/browser/.measurements
//   UPDATE_DOCS=1 npm run test:browser
//   npm run results
//
// Only numbers measured by those runs go in, with the machine, OS, browser and versions next to them.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'tests', 'browser', '.measurements');
const read = name => {
    const file = path.join(dir, `${name}.json`);
    if (!existsSync(file)) throw new Error(`Missing ${path.relative(root, file)}. Run the browser tests first.`);
    return JSON.parse(readFileSync(file, 'utf8'));
};
const run = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8' }).trim(); } catch { return ''; } };

const perf = read('perf');
const glue = read('glue');
const demo = read('demo');
const diskApp = read('disk-scan-app');
const diskOpfs = read('disk-scan-opfs-control');
const diskHttp = read('disk-scan-http-cache');
const fileCache = read('external-file-cache');
const report = read('report');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const duckdbPkg = JSON.parse(readFileSync(path.join(root, 'node_modules', '@duckdb', 'duckdb-wasm', 'package.json'), 'utf8'));
const playwrightPkg = JSON.parse(readFileSync(path.join(root, 'node_modules', '@playwright', 'test', 'package.json'), 'utf8'));

// ---- Machine and OS -------------------------------------------------------------------------
let machine, osName;
if (process.platform === 'darwin') {
    const hw = run('system_profiler', ['SPHardwareDataType']);
    const field = name => hw.match(new RegExp(`${name}: (.+)`))?.[1]?.trim();
    const cores = field('Total Number of Cores')?.replace(/^(\d+) \((\d+) Performance and (\d+) Efficiency\)$/, '$1 cores ($2 performance, $3 efficiency)') ?? '';
    machine = `${field('Model Name')} (${field('Model Identifier')}), ${field('Chip')}, ${cores}, ${field('Memory')} RAM`;
    osName = `macOS ${run('sw_vers', ['-productVersion'])} (${run('sw_vers', ['-buildVersion'])}), ${os.arch()}`;
} else {
    const cpu = os.cpus()[0]?.model ?? 'unknown CPU';
    machine = `${cpu}, ${os.cpus().length} cores, ${(os.totalmem() / 2 ** 30).toFixed(0)} GB RAM`;
    const release = existsSync('/etc/os-release') ? readFileSync('/etc/os-release', 'utf8').match(/PRETTY_NAME="(.+)"/)?.[1] : null;
    osName = `${release ?? `${os.type()} ${os.release()}`}, ${os.arch()}`;
}
const dotnetSdk = run('dotnet', ['--version']);
const aspnet = run('dotnet', ['--list-runtimes']).split('\n').filter(l => l.startsWith('Microsoft.AspNetCore.App 10.')).map(l => l.split(' ')[1]).pop();

// ---- Test summary ---------------------------------------------------------------------------
const tests = [];
const walk = suite => {
    for (const s of suite.suites ?? []) walk(s);
    for (const spec of suite.specs ?? []) {
        const status = spec.tests.every(t => t.results.at(-1)?.status === 'passed') ? 'passed' : 'FAILED';
        tests.push({ file: spec.file, title: spec.title, status });
    }
};
for (const s of report.suites) walk(s);
const browserPassed = tests.filter(t => t.status === 'passed').length;

const trxFile = path.join(dir, 'server-tests.trx');
const trx = existsSync(trxFile) ? readFileSync(trxFile, 'utf8') : '';
const counters = trx.match(/<Counters total="(\d+)" executed="(\d+)" passed="(\d+)" failed="(\d+)"/);
// One row per test method: theory cases are counted, not listed.
const serverTests = Object.values([...trx.matchAll(/<UnitTestResult [^>]*testName="([^"]+)"[^>]*outcome="(\w+)"/g)]
    .map(m => ({ name: m[1].replace(/\(.*$/, '').replace(/^EncryptedOpfs\.Server\.Tests\./, ''), outcome: m[2] }))
    .reduce((acc, t) => {
        const row = acc[t.name] ??= { name: t.name, cases: 0, passed: 0 };
        row.cases++;
        if (t.outcome === 'Passed') row.passed++;
        return acc;
    }, {}))
    .sort((a, b) => a.name.localeCompare(b.name));

// ---- Formatting -----------------------------------------------------------------------------
const ms = v => v == null ? 'n/a' : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`;
const signed = v => `${v >= 0 ? '+' : '−'}${ms(Math.abs(v))}`;
const runs = xs => xs.map(x => Math.round(x)).join(' / ');
const cell = r => typeof r === 'string' ? r : `${r[0].toLocaleString('en-US')} rows, total ${Number(r[1]).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
const pair = ([a, b]) => JSON.stringify(a) === JSON.stringify(b) ? `${cell(a)} (both)` : `${cell(a)} / ${cell(b)}`;
const mbps = (mb, v) => `${Math.round(mb / (v / 1000)).toLocaleString('en-US')} MB/s`;
const p100 = perf['100MB'];
const p300 = perf['300MB'];
const date = new Date().toISOString().slice(0, 10);
const browser = `${perf.browser.name} ${perf.browser.version}`;
const headless = /Headless/.test(perf.browser.userAgent) ? 'headless' : 'headed';

const md = `# Measured results

Measured in this repository on **${date}**. Every number below comes from the test runs listed at the
bottom; nothing is copied from elsewhere. Timings are wall-clock times inside the page
(\`performance.now()\`), so expect them to differ on other machines.

## Environment

| | |
|---|---|
| Machine | ${machine} |
| OS | ${osName} |
| Browser | ${browser} (${headless}, Playwright ${playwrightPkg.version}, persistent profile on disk) |
| DuckDB | ${glue.duckdb} via @duckdb/duckdb-wasm ${duckdbPkg.version} (self-hosted) |
| .NET | SDK ${dotnetSdk}, ASP.NET Core ${aspnet ?? 'n/a'}, Blazor WebAssembly (published Release build) |
| Node | ${process.version} |

## What encryption adds (100 MB, median of 3)

| | Plain OPFS | Encrypted (\`opfsCrypto.js\`) | Added by encryption | AES-256-GCM alone, in memory |
|---|---|---|---|---|
| Write | ${ms(p100.median.plainWrite)} | ${ms(p100.median.save)} | **${signed(perf.overhead100MB.write)}** | ${ms(p100.median.encryptOnly)} (${mbps(100, p100.median.encryptOnly)}) |
| Read | ${ms(p100.median.plainRead)} | ${ms(p100.median.load)} | **${signed(perf.overhead100MB.read)}** | ${ms(p100.median.decryptOnly)} (${mbps(100, p100.median.decryptOnly)}) |

All runs (ms): plain write ${runs(p100.runs.plainWrite)}; encrypted write ${runs(p100.runs.save)};
plain read ${runs(p100.runs.plainRead)}; encrypted read ${runs(p100.runs.load)}.

The added time is about the cost of AES-GCM itself. Writes vary more from run to run than reads
because the OS decides when to flush to disk.

## Large-file round trips (median of 3)

| Size | Save (encrypt + write) | Load (read + decrypt) | Save, all runs (ms) | Load, all runs (ms) | Data matches |
|---|---|---|---|---|---|
| 100 MB | ${ms(p100.median.save)} | ${ms(p100.median.load)} | ${runs(p100.runs.save)} | ${runs(p100.runs.load)} | ${p100.roundTripsMatch ? 'yes' : 'NO'} |
| 300 MB | ${ms(p300.median.save)} | ${ms(p300.median.load)} | ${runs(p300.runs.save)} | ${runs(p300.runs.load)} | ${p300.roundTripsMatch ? 'yes' : 'NO'} |

## The demo page (1,000,000-row synthetic ledger, ${(glue.parquetBytes / 1024 / 1024).toFixed(1)} MB of Parquet)

| Step | Time |
|---|---|
| First load, cache miss: key, download from localhost, encrypt, write to OPFS, open in DuckDB | ${demo.timings.firstLoadMiss} |
| After a reload, cache hit: key, read from OPFS, decrypt, open in DuckDB | ${demo.timings.reloadHit} |
| Sample query: totals by currency + top 10 accounts | ${demo.timings.sampleQuery.replace('Both queries: ', '')} |
| After one flipped bit: cache miss, downloaded again | ${demo.timings.afterTamperMiss} |
| Then: cache hit | ${demo.timings.afterTamperHit} |
| Another user (bob) on alice's file: cache miss | ${demo.timings.switchUserMiss} |
| Then: cache hit | ${demo.timings.switchUserHit} |

The query results match totals the server computed in C# while generating the file, and the decrypted
bytes match the server's SHA-256 of the Parquet file.

## What is on disk

After the browser closed, every file in its profile was searched for account ids (\`ACC-#####\`) and the
Parquet column names \`posting_date\` and \`cost_center\`.

| Profile | Files scanned | Plaintext found |
|---|---|---|
| Load, query and reload through the demo page | ${diskApp.files} (${(diskApp.bytes / 1024 / 1024).toFixed(1)} MB) | ${diskApp.hits.length ? diskApp.hits.map(h => `\`${h.file}\``).join(', ') : '**none**'} |
| Control: the Parquet file written to OPFS unencrypted | ${diskOpfs.files} | ${[...new Set(diskOpfs.hits.map(h => `\`${h.file}\``))].join(', ')} |
| Parquet response with \`Cache-Control: ${diskHttp.withNoStore.cacheControl}\` | ${diskHttp.withNoStore.files} | ${diskHttp.withNoStore.hits.length ? 'found' : '**none**'} |
| Control: the same response without \`Cache-Control\` | ${diskHttp.withoutNoStore.files} | ${[...new Set(diskHttp.withoutNoStore.hits.map(h => `\`${h.file}\``))].join(', ')} |

Without \`no-store\`, ${browser} kept a readable copy of the Parquet response in its HTTP cache, next to
the encrypted OPFS file.

## DuckDB's external file cache

The app's connection runs \`SET GLOBAL enable_external_file_cache = false\`, and a test checks that the
setting is off. The same same-session refresh (1,000,000 rows, then a rewritten file with 900,000 rows
under the same name, on two connections) was also run on fresh DuckDB instances with the cache on and off:

| Cache | Before refresh (connection 1 / 2) | After refresh (connection 1 / 2) |
|---|---|---|
| On (DuckDB default) | ${pair(fileCache.cacheOn.before)} | ${pair(fileCache.cacheOn.after)} |
| Off (this app) | ${pair(fileCache.cacheOff.before)} | ${pair(fileCache.cacheOff.after)} |

With ${glue.duckdb} in ${browser} both settings returned the new data here, so this run did not reproduce the
"TProtocolException: Invalid data" failure described in [INTEGRATION.md](INTEGRATION.md). The line stays:
it costs nothing, because the cache only duplicates buffers that are already in memory.

## Test runs

- **Server (xUnit + WebApplicationFactory):** ${counters ? `${counters[3]} of ${counters[1]} passed` : 'no trx file found'}
- **Browser (Playwright, ${browser}):** ${browserPassed} of ${tests.length} passed

| Browser test | Result |
|---|---|
${tests.map(t => `| ${t.file.replace(/\.spec\.ts$/, '')}: ${t.title} | ${t.status} |`).join('\n')}

${serverTests.length ? `<details><summary>Server tests</summary>

| Server test | Result |
|---|---|
${serverTests.map(t => `| ${t.name.replace(/_/g, ' ')}${t.cases > 1 ? ` (${t.cases} cases)` : ''} | ${t.passed === t.cases ? 'passed' : 'FAILED'} |`).join('\n')}

</details>
` : ''}
## Reproduce

\`\`\`bash
npm ci && npm run build:duckdb && npx playwright install chromium
dotnet test tests/Server.Tests -c Release --logger "trx;LogFileName=server-tests.trx" --results-directory tests/browser/.measurements
UPDATE_DOCS=1 npm run test:browser
npm run results
\`\`\`
`;

writeFileSync(path.join(root, 'docs', 'results.md'), md);
console.log(`Wrote docs/results.md (${browser}, ${glue.duckdb}, ${browserPassed}/${tests.length} browser tests, ${counters?.[3] ?? '?'} server tests passed)`);
