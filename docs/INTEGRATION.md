# Encrypted Parquet cache in OPFS

The Parquet file is encrypted before it is written to OPFS and decrypted into memory when it is read back. Only ciphertext ever touches disk, and the key never does.

## How it works

1. After sign-in, the app calls `GET /api/cache-key`. The server derives a per-user AES-256 key from one server secret (HKDF-SHA256) and returns it with `Cache-Control: no-store`.
2. `opfsCrypto.js` imports the key into Web Crypto as non-extractable. It lives only in the page's memory for the session.
3. Fresh download: the bytes are encrypted (AES-256-GCM) and written to OPFS, and the plaintext goes straight to DuckDB as an in-memory buffer.
4. Next session: the file is read from OPFS, decrypted in memory and handed to DuckDB. Nothing decrypted is written back.
5. A file that can't be decrypted is deleted and reported as a cache miss, so the app simply downloads again. That covers an old plaintext cache, a rotated key, another user's file, a modified file and a file copied under another name.

| File | Goes in |
|---|---|
| `CacheKeyEndpoints.cs` | server project |
| `OpfsCryptoService.cs` | Blazor client project |
| `opfsCrypto.js` | client `wwwroot/js/` |

Set the namespaces in the two `.cs` files to yours.

## Server

1. Generate a secret once (Windows PowerShell or PowerShell 7):

   ```powershell
   $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)
   ```

2. Store it as `OpfsCacheKey:MasterSecret`: `dotnet user-secrets` in development, your secrets store or the `OpfsCacheKey__MasterSecret` environment variable on servers. Never commit it. Every server node behind the load balancer needs the same value, or users get a different key from each node. The app refuses to start without a valid secret.

3. `Program.cs`:

   ```csharp
   builder.Services.AddOpfsCacheKey(builder.Configuration);
   // ...
   app.UseAuthentication();
   app.UseAuthorization();
   app.MapOpfsCacheKey();

   // your existing Parquet endpoint: add .WithNoStore()
   app.MapGet("/api/your-parquet-endpoint", ...).RequireAuthorization().WithNoStore();
   ```

   `.WithNoStore()` matters as much as the encryption: without it, Edge may keep a plaintext copy of the Parquet response in its HTTP cache on disk.

4. Optional `appsettings.json` section (only the version, never the secret):

   ```json
   "OpfsCacheKey": { "Version": 1 }
   ```

## Client

1. Copy `opfsCrypto.js` to `wwwroot/js/` and add `OpfsCryptoService.cs`. Register it in `Program.cs`:

   ```csharp
   builder.Services.AddScoped<OpfsCryptoService>();
   ```

   It uses the injected `HttpClient`, so that must be the one that carries the user's authentication.

2. In the JS module that owns your DuckDB instance (`db` is your `AsyncDuckDB`, `conn` its connection), add one line right after you connect:

   ```js
   await conn.query('SET GLOBAL enable_external_file_cache = false').catch(() => { }); // DuckDB before 1.3 has no such cache
   ```

   Without it, registering a refreshed file under a name DuckDB has already read made queries fail with "TProtocolException: Invalid data" in testing. The cache only duplicates buffers that are already in memory anyway.

   Then add these two functions:

   ```js
   import { saveEncrypted, loadDecrypted } from './opfsCrypto.js';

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
   ```

   The import must resolve to the same URL the C# service imports (`./js/opfsCrypto.js`), so both share one key. If your DuckDB module is in another folder, adjust the relative path, and don't add a query string to either import.

3. Load flow in C# (`duckDb` is your `IJSObjectReference` to that module):

   ```csharp
   await OpfsCrypto.EnsureKeyAsync();   // once per session, after sign-in; repeat calls are free

   if (!await duckDb.InvokeAsync<bool>("openCachedParquet", "gl.parquet"))
   {
       byte[] parquet = await Http.GetByteArrayAsync("api/your-parquet-endpoint");
       await duckDb.InvokeVoidAsync("storeAndOpenParquet", "gl.parquet", parquet);
   }
   // Query as before: SELECT ... FROM read_parquet('gl.parquet')
   ```

   Keep your existing staleness check. If the cached data is out of date, skip `openCachedParquet` and download. A refresh later in the same session can call `storeAndOpenParquet` with the same name again.

4. On sign-out call `await OpfsCrypto.ForgetKeyAsync();`.

## Remove from the old code

- Registering the OPFS file itself with DuckDB (`registerFileHandle` with `BROWSER_FSACCESS`). DuckDB would be reading ciphertext. Use the buffer as above.
- Opening DuckDB on an `opfs://` database file. DuckDB would write the data back to disk unencrypted. Use the default in-memory database.
- Old plaintext files. If the encrypted cache keeps the old file name, the first load deletes the plaintext file automatically. Delete any other old files once with `deleteFile(name)` from `opfsCrypto.js`.

## Rotating the key

Bump `OpfsCacheKey:Version`. Every cached file fails to decrypt once, is deleted and is downloaded again.

## What this protects, and what it doesn't

It protects the file at rest. Copying the OPFS folder out of the Edge profile, another program reading the profile on disk, or opening a copied file on another machine all give you ciphertext.

It doesn't stop someone who can open DevTools inside the running app, because they can see the key response or the decrypted data. Your Edge admins can block DevTools for just the app's URL with the `DeveloperToolsAvailabilityBlocklist` policy (Edge 148 or later on Windows), or everywhere with `DeveloperToolsAvailability = 2`. Anyone who can see the data in the app can still screenshot or export it, which is a data-loss-prevention question rather than an encryption one.

Also keep `/api/cache-key` out of any request or response body logging. If the app is a PWA, make sure its service worker doesn't cache the Parquet or key responses.

## Size and speed

The file is encrypted in one piece and decrypted into memory, which keeps the code short. Expect about two to three times the file size in memory for a moment while it decrypts. Tested up to 300 MB. Encryption added about 0.2 s per 100 MB each way over a plain OPFS write or read, measured on a small 2-core cloud VM. A typical desktop is likely faster. For files over roughly 1 GB, switch to chunked encryption.

## Tested

- **Chromium 158** (the engine behind Edge) with DuckDB-WASM (DuckDB 1.5.4): 28 checks. They cover a 1M-row Parquet stored, decrypted and queried through the glue above with results matching the source, the OPFS file containing only the `OPE1` header plus ciphertext with no readable text, a new session hitting the cache, and a refresh in the same session showing the new data on two connections. A wrong key, one flipped bit, a renamed copy and an old plaintext file each gave a cache miss with the bad file deleted. Empty files, missing files and 100 MB and 300 MB files were also tested. Without the `enable_external_file_cache` line, the same-session refresh failed with "TProtocolException: Invalid data".
- **.NET 10 server**: 11 checks. They cover a 401 without sign-in, a 32-byte key sent with `no-store`, a stable key per user, different users getting different keys, a version bump changing the key, the key matching an independent HKDF computation in Python, `.WithNoStore()` adding the header, and startup failing without a secret.
- **.NET 10 Blazor WebAssembly client**: 8 checks. They cover the key fetched and a 5 MB save and load through C# interop, `ForgetKeyAsync` followed by a fresh key fetch, concurrent `EnsureKeyAsync` calls making one request, and a second JS module sharing the key through `./opfsCrypto.js` in a published .NET 10 app.

## Prompt for Copilot agent mode

```text
Add encrypted OPFS caching for the Parquet file. The files are in <folder>: CacheKeyEndpoints.cs,
OpfsCryptoService.cs, opfsCrypto.js and README.md. Follow README.md exactly.

Server:
1. Add CacheKeyEndpoints.cs to the server project and set its namespace.
2. In Program.cs call builder.Services.AddOpfsCacheKey(builder.Configuration), and call
   app.MapOpfsCacheKey() after UseAuthorization.
3. Find every endpoint that returns the Parquet file and add .WithNoStore().
4. Never put MasterSecret in a committed file. For Development, tell me the dotnet user-secrets
   command to run.

Client:
5. Copy opfsCrypto.js unchanged to wwwroot/js/. Add OpfsCryptoService.cs and register it as scoped.
6. Find the code that writes the Parquet file to OPFS and the JS module that owns the DuckDB
   instance. Add the enable_external_file_cache line right after the connection is created, and add
   openCachedParquet and storeAndOpenParquet from README.md to that module. Replace the plain OPFS
   write with storeAndOpenParquet, and the OPFS read plus registerFileHandle with openCachedParquet.
   Call OpfsCryptoService.EnsureKeyAsync() first, and ForgetKeyAsync() on sign-out.
7. Make sure DuckDB uses an in-memory database (no opfs:// path), and that nothing else writes the
   Parquet bytes or DuckDB data to OPFS, IndexedDB, localStorage or the Cache API.

Do not change the crypto logic or file format in opfsCrypto.js, and do not add NuGet or npm
packages. When done, list every file you changed and why.
```
