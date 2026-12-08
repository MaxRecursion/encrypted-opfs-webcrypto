# Measured results

Measured in this repository on **2026-12-08**. Every number below comes from the test runs listed at the
bottom; nothing is copied from elsewhere. Timings are wall-clock times inside the page
(`performance.now()`), so expect them to differ on other machines.

## Environment

| | |
|---|---|
| Machine | Mac mini (Mac16,10), Apple M4, 10 cores (4 performance, 6 efficiency), 16 GB RAM |
| OS | macOS 27.2.1 (26B131), arm64 |
| Browser | Chromium 159.0.8154.6 (headless, Playwright 1.65.2, persistent profile on disk) |
| DuckDB | v1.5.4 via @duckdb/duckdb-wasm 1.33.1-dev57.0 (self-hosted) |
| .NET | SDK 10.0.404, ASP.NET Core 10.0.15, Blazor WebAssembly (published Release build) |
| Node | v22.22.2 |

## What encryption adds (100 MB, median of 3)

| | Plain OPFS | Encrypted (`opfsCrypto.js`) | Added by encryption | AES-256-GCM alone, in memory |
|---|---|---|---|---|
| Write | 75 ms | 123 ms | **+48 ms** | 34 ms (2,941 MB/s) |
| Read | 22 ms | 63 ms | **+41 ms** | 47 ms (2,146 MB/s) |

All runs (ms): plain write 75 / 69 / 107; encrypted write 129 / 123 / 114;
plain read 21 / 23 / 22; encrypted read 82 / 63 / 56.

The added time is about the cost of AES-GCM itself. Writes vary more from run to run than reads
because the OS decides when to flush to disk.

## Large-file round trips (median of 3)

| Size | Save (encrypt + write) | Load (read + decrypt) | Save, all runs (ms) | Load, all runs (ms) | Data matches |
|---|---|---|---|---|---|
| 100 MB | 123 ms | 63 ms | 129 / 123 / 114 | 82 / 63 / 56 | yes |
| 300 MB | 376 ms | 169 ms | 484 / 376 / 337 | 467 / 169 / 169 | yes |

## The demo page (1,000,000-row synthetic ledger, 17.8 MB of Parquet)

| Step | Time |
|---|---|
| First load, cache miss: key, download from localhost, encrypt, write to OPFS, open in DuckDB | 845 ms |
| After a reload, cache hit: key, read from OPFS, decrypt, open in DuckDB | 33.5 ms |
| Sample query: totals by currency + top 10 accounts | 121 ms |
| After one flipped bit: cache miss, downloaded again | 831 ms |
| Then: cache hit | 31.1 ms |
| Another user (bob) on alice's file: cache miss | 831 ms |
| Then: cache hit | 33.5 ms |

The query results match totals the server computed in C# while generating the file, and the decrypted
bytes match the server's SHA-256 of the Parquet file.

## What is on disk

After the browser closed, every file in its profile was searched for account ids (`ACC-#####`) and the
Parquet column names `posting_date` and `cost_center`.

| Profile | Files scanned | Plaintext found |
|---|---|---|
| Load, query and reload through the demo page | 234 (35.2 MB) | **none** |
| Control: the Parquet file written to OPFS unencrypted | 213 | `Default/File System/000/t/00/00000001` |
| Parquet response with `Cache-Control: no-store` | 201 | **none** |
| Control: the same response without `Cache-Control` | 202 | `Default/Cache/Cache_Data/2889493b864ce646_0` |

Without `no-store`, Chromium 159.0.8154.6 kept a readable copy of the Parquet response in its HTTP cache, next to
the encrypted OPFS file.

## DuckDB's external file cache

The app's connection runs `SET GLOBAL enable_external_file_cache = false`, and a test checks that the
setting is off. The same same-session refresh (1,000,000 rows, then a rewritten file with 900,000 rows
under the same name, on two connections) was also run on fresh DuckDB instances with the cache on and off:

| Cache | Before refresh (connection 1 / 2) | After refresh (connection 1 / 2) |
|---|---|---|
| On (DuckDB default) | 1,000,000 rows, total 9,867,913,439.09 (both) | 900,000 rows, total 8,878,205,967.12 (both) |
| Off (this app) | 1,000,000 rows, total 9,867,913,439.09 (both) | 900,000 rows, total 8,878,205,967.12 (both) |

With v1.5.4 in Chromium 159.0.8154.6 both settings returned the new data here, so this run did not reproduce the
"TProtocolException: Invalid data" failure described in [INTEGRATION.md](INTEGRATION.md). The line stays:
it costs nothing, because the cache only duplicates buffers that are already in memory.

## Test runs

- **Server (xUnit + WebApplicationFactory):** 17 of 17 passed
- **Browser (Playwright, Chromium 159.0.8154.6):** 12 of 12 passed

| Browser test | Result |
|---|---|
| demo: the demo page end to end: miss, hit, query, disk, tamper, switch user, sign out | passed |
| disk: holds no plaintext after a load, a query and a reload through the demo page | passed |
| disk: control: an unencrypted OPFS file is found by the scan | passed |
| disk: the HTTP cache keeps no copy of the no-store Parquet response, but keeps one without no-store | passed |
| glue: a 1M-row Parquet stored, decrypted and queried through the glue matches the source | passed |
| glue: the OPFS file is OPE1 + IV + ciphertext: 32 bytes bigger, no Parquet magic, no readable text | passed |
| glue: a new session (browser restarted on the same profile) hits the cache | passed |
| glue: a refresh in the same session shows the new data on two connections | passed |
| glue: the app connection runs with DuckDB's external file cache off; a refresh is recorded with it on and off | passed |
| glue: a wrong key, a flipped bit, a renamed copy and an old plaintext file each give a miss and are deleted | passed |
| glue: empty and missing files are a miss, and the empty file is deleted | passed |
| perf: 100 MB and 300 MB round trips, and the overhead against plain OPFS (median of 3) | passed |

<details><summary>Server tests</summary>

| Server test | Result |
|---|---|
| CacheKeyTests.Different users get different keys | passed |
| CacheKeyTests.Forged cookie is rejected | passed |
| CacheKeyTests.Key equals an independent HKDF SHA256 computation (2 cases) | passed |
| CacheKeyTests.Key is 32 bytes and sent with no store | passed |
| CacheKeyTests.Returns 401 without sign in | passed |
| CacheKeyTests.Same user gets the same key in separate sessions | passed |
| CacheKeyTests.Startup fails without a master secret | passed |
| CacheKeyTests.Unknown demo user cannot sign in | passed |
| CacheKeyTests.Version bump changes the key | passed |
| IndependentHkdfTests.Matches the RFC 5869 test vectors (2 cases) | passed |
| LedgerTests.Endpoint without no store is off by default | passed |
| LedgerTests.Parquet endpoint requires sign in | passed |
| LedgerTests.Parquet endpoint sends no store | passed |
| LedgerTests.Parquet file has the ledger schema and matches the summary | passed |
| LedgerTests.Summary endpoint sends no store | passed |

</details>

## Reproduce

```bash
npm ci && npm run build:duckdb && npx playwright install chromium
dotnet test tests/Server.Tests -c Release --logger "trx;LogFileName=server-tests.trx" --results-directory tests/browser/.measurements
UPDATE_DOCS=1 npm run test:browser
npm run results
```
