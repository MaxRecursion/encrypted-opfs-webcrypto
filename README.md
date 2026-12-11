# Encrypted Parquet cache in OPFS

[![CI](https://github.com/MaxRecursion/encrypted-opfs-webcrypto/actions/workflows/ci.yml/badge.svg)](https://github.com/MaxRecursion/encrypted-opfs-webcrypto/actions/workflows/ci.yml)

A proof of concept for an enterprise Blazor WebAssembly analytics app that caches a Parquet extract in the
browser's Origin Private File System (OPFS) and queries it with DuckDB-WASM. **The file is encrypted with
AES-256-GCM through the browser's Web Crypto API before it touches disk**, under a per-user key that the
server derives on demand and the browser keeps only in memory. Everything here uses synthetic data.

On an Apple M4 in Chromium 159, encryption added **about 0.04–0.05 s per 100 MB** each way over a plain
OPFS write or read, and a cache hit on the 1,000,000-row demo ledger opened in **33.5 ms**
([all results](docs/results.md)).

- [The problem](#the-problem)
- [Threat model](#threat-model)
- [Design](#design)
- [Run it](#run-it)
- [Tests](#tests)
- [Results](#results)
- [Screenshots](#screenshots)
- [Limits](#limits)
- [Adding it to your own app](#adding-it-to-your-own-app)

## The problem

OPFS is a good place for a large analytics extract: it is fast, private to the site and survives restarts,
so the next session can skip the download. But "private to the site" means private from other web pages,
not from the disk. OPFS files are ordinary files inside the browser profile. A copied profile, a backup,
another program running as the user or a forensic image all see the Parquet file as it is: column names,
account ids and amounts in readable form.

The browser has two more places where the same data can end up without anyone writing it there: its HTTP
cache, which keeps response bodies on disk, and the query engine's own caches.

## Threat model

**What it protects:** the cached data at rest in the browser profile.

| Someone who… | Gets |
|---|---|
| copies the OPFS folder or the whole profile (backup, synced profile, disk image) | ciphertext |
| reads the profile with another program running as the user, while the app is closed | ciphertext |
| opens a copied file on another machine or as another user | a cache miss: no key |
| edits, truncates, swaps or renames a cached file | a cache miss: the file fails authentication, is deleted and downloaded again |
| signs in as another user on the same browser profile | a cache miss: a different key |

**What it doesn't stop:**

- **DevTools inside the running app.** Anyone who can open DevTools on the app's page can watch the key
  response or call the decryption code. Edge administrators can block DevTools for just the app's URL with
  the `DeveloperToolsAvailabilityBlocklist` policy (Edge 148 or later on Windows), or everywhere with
  `DeveloperToolsAvailability = 2`.
- **Screenshots and exports.** Anyone who can see the data in the app can photograph, copy or export it.
  That is a data-loss-prevention question, not an encryption one.
- **Code running inside the page or the browser while the app is open:** an XSS bug, a malicious extension
  with access to the site, or malware that reads the browser's memory. The key and the decrypted data are
  in memory while the app runs.
- **The server side.** Whoever holds the `MasterSecret` can derive every user's key. Keep it in a secrets
  store and keep `/api/cache-key` out of request and response logging.
- **The OS swap or hibernation file**, which may hold pages of decrypted data. That is what full-disk
  encryption is for. This design adds to it; it does not replace it.

## Design

```mermaid
sequenceDiagram
    participant UI as Blazor page (C#)
    participant JS as opfsCrypto.js + duckdbCache.js
    participant API as ASP.NET Core server
    participant OPFS as OPFS (disk)
    participant DB as DuckDB-WASM (memory)
    UI->>API: GET /api/cache-key (signed in)
    API-->>UI: 32-byte key, Cache-Control: no-store
    UI->>JS: setKey(key) → non-extractable CryptoKey
    UI->>JS: openCachedParquet("ledger.parquet")
    JS->>OPFS: read file
    alt decrypts and authenticates
        JS->>DB: registerFileBuffer(plaintext): hit
    else missing, plaintext, wrong key or modified
        JS->>OPFS: delete file
        JS-->>UI: false (miss)
        UI->>JS: downloadAndOpenParquet(name, url)
        JS->>API: GET /api/ledger.parquet (no-store)
        API-->>JS: Parquet bytes
        JS->>OPFS: write OPE1 | IV | ciphertext + tag
        JS->>DB: registerFileBuffer(plaintext)
    end
```

1. **A per-user key, derived, not stored.** The server derives each user's AES-256 key with HKDF-SHA256
   from one `MasterSecret` and the user's stable id:
   `info = "opfs-parquet-cache|v{Version}|{userId}"`. Nothing is stored per user, the same user always gets
   the same key, and bumping `Version` rotates every key at once (each cache misses once and is downloaded
   again). The key endpoint requires sign-in and sends `Cache-Control: no-store`.
   ([CacheKeyEndpoints.cs](src/Server/CacheKeyEndpoints.cs))
2. **A non-extractable `CryptoKey`.** The browser imports the 32 bytes with `crypto.subtle.importKey(...,
   extractable: false)`, wipes the incoming bytes and keeps the key in a module variable. It is never
   written to OPFS, IndexedDB or localStorage, and it is gone when the page closes or the user signs out.
   ([opfsCrypto.js](src/Client/wwwroot/js/opfsCrypto.js), [OpfsCryptoService.cs](src/Client/OpfsCryptoService.cs))
3. **The `OPE1` file format.** `"OPE1"` (4 bytes) | a random 12-byte IV, new on every write | ciphertext |
   16-byte GCM tag. The file is 32 bytes bigger than the Parquet file and contains no Parquet magic and no
   readable text.
4. **The file name is authenticated data.** It is passed to AES-GCM as additional authenticated data, so
   a file copied or renamed to another cache entry fails to decrypt.
5. **Missing or unusable files are cache misses.** An old plaintext file, a wrong key, a flipped bit or a
   truncated file triggers deletion and a fresh download. Unexpected storage errors surface to the app.
6. **Plaintext only in memory.** DuckDB runs on its default in-memory database and gets the decrypted bytes
   with `registerFileBuffer`. On a miss, the demo downloads directly in JavaScript, so the Parquet
   buffer goes directly to the DuckDB worker after encryption. The first load starts DuckDB on demand,
   which keeps its worker and WASM download off the sign-in path.

Two things outside OPFS matter as much as the encryption:

- **`Cache-Control: no-store` on the Parquet endpoint** (`.WithNoStore()`). Without it, Chromium kept a
  readable copy of the Parquet response in its HTTP cache on disk, right next to the encrypted file. A test
  in this repo shows both cases ([disk.spec.ts](tests/browser/disk.spec.ts)).
- **`SET GLOBAL enable_external_file_cache = false`** right after DuckDB connects. Earlier testing found
  that a same-session refresh under the same file name failed with "TProtocolException: Invalid data"
  without it. In this repo's runs with DuckDB 1.5.4 the refresh worked with the cache on and off, so the
  line is kept as a guard. It costs nothing, because the cache only duplicates buffers that are already in
  memory ([results](docs/results.md#duckdbs-external-file-cache)).

### What's in the repository

| Path | What it is |
|---|---|
| [src/Server](src/Server) | ASP.NET Core Minimal API (.NET 10). Hosts the client, serves the key, the demo sign-in and the synthetic ledger |
| [src/Server/CacheKeyEndpoints.cs](src/Server/CacheKeyEndpoints.cs) | Per-user key endpoint and `.WithNoStore()` |
| [src/Server/DemoAuth.cs](src/Server/DemoAuth.cs) | **DEMO ONLY** sign-in: two fake users (alice, bob), a signed cookie and a small `AuthenticationHandler` |
| [src/Server/Ledger.cs](src/Server/Ledger.cs) | Synthetic ledger (1,000,000 rows by default) generated once at startup with Parquet.Net |
| [src/Client](src/Client) | Blazor WebAssembly app (.NET 10) with one demo page |
| [src/Client/wwwroot/js/opfsCrypto.js](src/Client/wwwroot/js/opfsCrypto.js) | Encryption at rest in OPFS |
| [src/Client/wwwroot/js/duckdbCache.js](src/Client/wwwroot/js/duckdbCache.js) | Owns DuckDB: `openCachedParquet`, `storeAndOpenParquet` and a query helper |
| [src/Client/wwwroot/js/demoTools.js](src/Client/wwwroot/js/demoTools.js) | Demo only: inspect raw OPFS bytes, tamper with a file |
| [tests/Server.Tests](tests/Server.Tests) | xUnit + WebApplicationFactory |
| [tests/browser](tests/browser) | Playwright tests in a real browser profile on disk |
| [docs/INTEGRATION.md](docs/INTEGRATION.md) | How to add this to an existing app |
| [docs/results.md](docs/results.md) | Every measured number, with machine, OS, browser and versions |

The ledger has `entry_id`, `posting_date`, `account` (like `ACC-00042`), `cost_center`, `currency` and
`amount` as `DECIMAL(18,2)`. It comes from a fixed random seed. Set `Ledger:Rows` to change its size.

## Run it

Prerequisites: [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0) and Node 20 or later.

```bash
git clone https://github.com/MaxRecursion/encrypted-opfs-webcrypto.git
cd encrypted-opfs-webcrypto
npm ci
npm run build:duckdb
dotnet user-secrets set "OpfsCacheKey:MasterSecret" "$(openssl rand -base64 32)" --project src/Server
dotnet run --project src/Server
```

Then open http://localhost:5090.

- `npm run build:duckdb` bundles `@duckdb/duckdb-wasm` 1.33.1-dev57.0 (DuckDB 1.5.4) with esbuild into
  `src/Client/wwwroot/lib/duckdb` and copies the worker and the `.wasm` file next to it. The app loads
  nothing from a CDN. The output is generated, so it is gitignored: run the step again after a fresh clone.
- The `MasterSecret` lives in `dotnet user-secrets`, outside the repository. The server refuses to start
  without one. On Windows without `openssl`, generate it in PowerShell:
  `$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)`.
  On a server, use your secrets store or the `OpfsCacheKey__MasterSecret` environment variable.

## Tests

```bash
dotnet test tests/Server.Tests
npx playwright install chromium
npm run test:browser
```

The browser tests publish the app in Release, start it with a fresh random `MasterSecret`, and run in
Microsoft Edge when it is installed, otherwise in Playwright's Chromium. Each test gets a real browser
profile on disk, so it can restart the browser ("a new session") and search the files the browser left
behind.

| Suite | Checks |
|---|---|
| Server (17) | 401 without sign-in; a 32-byte key with `no-store`; the same key for the same user; different keys for different users; a `Version` bump changes the key; the key equals an independent HKDF-SHA256 (checked against the RFC 5869 vectors); the Parquet and summary endpoints send `no-store`; the ledger's schema and totals; forged cookies and unknown users rejected; startup fails without a secret |
| Glue (7) | A 1M-row Parquet through `storeAndOpenParquet` and DuckDB matches the server's totals and SHA-256; the OPFS file is `OPE1`, 32 bytes bigger, no Parquet magic, no readable text and a fresh IV per write; a restarted browser hits the cache; a same-session refresh shows new data on two connections; a wrong key, a flipped bit, a renamed copy, an old plaintext file and a truncated file each miss and are deleted; empty and missing files; the app connection has the external file cache off |
| Disk (3) | No plaintext anywhere in the profile after a load, query and reload, with positive controls: an unencrypted OPFS file and an HTTP response without `no-store` are both found |
| Performance (1) | 100 MB and 300 MB round trips and the overhead against plain OPFS, median of 3 |
| End to end (1) | The demo page: miss, hit after reload, query, what's on disk, tamper, switch user, sign out |

CI runs the build, the server tests and the browser tests on `ubuntu-latest`
([ci.yml](.github/workflows/ci.yml)) and puts that run's measurements in the job summary.

## Results

Measured on a Mac mini (Apple M4, 10 cores, 16 GB), macOS 27.2.1, Chromium 159.0.8154.6 (headless,
Playwright 1.65.2), DuckDB 1.5.4 (duckdb-wasm 1.33.1-dev57.0), .NET 10.0.404, on 2026-12-08.
Medians of 3. Full tables and every run: [docs/results.md](docs/results.md).

| 100 MB | Plain OPFS | Encrypted | Added | AES-256-GCM alone, in memory |
|---|---|---|---|---|
| Write | 75 ms | 123 ms | +48 ms | 34 ms |
| Read | 22 ms | 63 ms | +41 ms | 47 ms |

| Round trip | Save (encrypt + write) | Load (read + decrypt) |
|---|---|---|
| 100 MB | 123 ms | 63 ms |
| 300 MB | 376 ms | 169 ms |

| Demo page, 1,000,000 rows (17.8 MB of Parquet) | Time |
|---|---|
| Cache miss: key, download from localhost, encrypt, write, open | 845 ms |
| Cache hit after a reload: key, read, decrypt, open | 33.5 ms |
| Sample query: totals by currency + top 10 accounts | 121 ms |

| Browser profile on disk after the browser closed | Plaintext found |
|---|---|
| Load, query and reload through the app (234 files) | none |
| Parquet response with `no-store` | none |
| The same response without `Cache-Control` | in `Default/Cache/Cache_Data` |

What encryption adds is about the cost of AES-GCM itself, which ran at 2.1–2.9 GB/s here. Expect more on
machines with slower AES hardware or fewer, shared cores, such as small cloud VMs.

## Screenshots

Data loaded from the encrypted cache, with timings and the sample query:

![Cache hit with timings and the sample query](docs/screenshots/01-data-loaded.png)

What's on disk: the encrypted cache next to the same file written unencrypted:

![The OPFS file starts with OPE1 and has no readable text; the plaintext control starts with PAR1 and shows account ids](docs/screenshots/02-whats-on-disk.png)

One flipped bit: the next load is a cache miss and the data is downloaded again:

![After flipping one bit, the next load is a cache miss](docs/screenshots/03-tamper-miss.png)

## Limits

- **Whole-file encryption.** The file is encrypted and decrypted in one piece, which keeps the code short.
  While it decrypts, the encrypted and the decrypted copy are both in memory. Tested up to 300 MB; much
  larger files would need chunked encryption.
- **No offline start.** The key comes from the server once per session, so the cache can't be read until
  the user is signed in and the server is reachable.
- **One key per user for all cached files.** Rotation is all or nothing: bump `Version` and every cache
  misses once.
- **The demo sign-in is fake** (marked DEMO ONLY in code and UI). A real app uses its identity provider;
  the key endpoint only needs a stable user id claim.
- **No staleness check.** The demo always uses the cache when it can. A real app keeps its own check and
  skips `openCachedParquet` when the data is out of date.
- **Browsers may evict OPFS data** under storage pressure. That is just a cache miss.
- **Measured on one machine.** The published numbers come from one Mac in headless Chromium. Edge on
  Windows was not measured here.

## Adding it to your own app

[docs/INTEGRATION.md](docs/INTEGRATION.md) walks through wiring the cache into an existing Blazor WebAssembly app, including
authentication, DuckDB, migration from a plaintext cache, and rollout checks.

## License

[MIT](LICENSE)
