# Add an encrypted OPFS cache to my standalone Blazor WebAssembly app

Work in the open solution as GitHub Copilot Agent. Inspect the code, implement the smallest working change, then build and verify it. Modify only the existing Blazor WebAssembly client and its client tests. The app calls SAP ABAP REST APIs directly. Assume there is no key service. Keep the current .NET version, authentication, UI and deployment model.

Use the .NET SDK, native browser JavaScript, Web Crypto and the Origin Private File System (OPFS). No Node.js, npm, npx, bundler, CDN, new packages, server project, proxy, ABAP changes or new API routes. Do not call `/api/cache-key`. Do not commit, push or deploy.

## 1. Trace the real data path

Find the WebAssembly project, `Program.cs`, base path, authenticated SAP client, session changes, logout and any service worker. Trace the report from its UI action through download, cache, refresh and consumption. Prefer the existing plaintext OPFS/Parquet cache. If the app uses JSON or another format, preserve its existing parser and wire format.

Limit the change to the identified, repeatable read. If you cannot identify a single target, ask which report to use before editing. Avoid a global HTTP cache. Exclude mutations, credentials and authentication responses.

## 2. Keep the key local to one signed-in tab

Reuse the existing cache service or register one scoped service in client DI. Lazily import one plain ES module at `wwwroot/js/opfsCrypto.js` via `IJSRuntime` using `./js/opfsCrypto.js` relative to the app base. Use that same resolved module URL everywhere. No script tag or build step is required.

After sign-in, on the first eligible load, create one non-extractable key in the module with `await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])`. Share initialization across callers and allow retry after failure. Keep the key in JS memory only. Never derive it from SAP identity, passwords, tokens, cookies or configuration. Never export, persist, log or send it to .NET or SAP.

The cache can survive component navigation within that tab. A full reload, new tab, logout or identity change requires a fresh SAP load. Use a dedicated app-owned OPFS directory and a random prefix per signed-in tab session. Map request identities to opaque filenames in memory. Distinguish SAP system, client/tenant, user, report, schema version, language, filters and paging as applicable. Exclude secrets and keep business values out of paths and logs.

Bound storage. Delete this session's files on logout when possible. Prune only entries past an explicit expiry or known to belong to abandoned sessions. Respect other active tabs. Never clear the whole origin or rely on unload handlers.

## 3. Implement the encrypted file contract

Expose small operations such as `saveEncrypted(name, bytes)`, `loadDecrypted(name)`, `deleteFile(name)` and `clearKey()`. Use Blazor binary interop (`byte[]` ↔ `Uint8Array`) without Base64. For each write, generate a fresh IV with `crypto.getRandomValues(new Uint8Array(12))`. Use the exact opaque filename encoded with `TextEncoder` as AES-GCM `additionalData` on both operations, with `tagLength: 128`.

Use `navigator.storage.getDirectory()` and the app's cache directory. Store exactly `OPE1` (four ASCII bytes), the 12-byte IV, then the Web Crypto encryption result including its 16-byte tag. Total overhead is 32 bytes. Write the 16-byte header and ciphertext to one `createWritable()` stream, close on success and abort on failure. Publish the index entry only after close. Avoid a second combined file-sized buffer.

Check file size (at least 32 bytes and within the app's size limit) and magic before decrypting. A missing file, legacy plaintext, truncation, wrong key, rename or failed authentication is a miss. Remove only the affected invalid entry when safe. Never interpret failed ciphertext as plaintext.

## 4. Connect the existing SAP read

- Apply the app's session, authorization, freshness and invalidation checks before serving a hit. Force refresh always fetches from SAP. If you cannot establish that reuse is allowed, bypass the cache and report the missing rule.
- On a miss or refresh, use the existing authorized SAP request once. Preserve its URL, `sap-client`, handlers, credentials, headers, CSRF handling, paging, cancellation and error semantics. Keep .NET authentication handlers in the request path.
- For Blazor `HttpClient`, apply `request.SetBrowserRequestCache(BrowserRequestCache.NoStore)` from `Microsoft.AspNetCore.Components.WebAssembly.Http` on this request before sending. If the existing transport is browser fetch, use `cache: "no-store"`. Exclude this data from service-worker caches and offline fallbacks. Report missing or unverified SAP response `Cache-Control: no-store` separately.
- Validate status, content type and payload using the actual SAP contract. Reject login HTML, error envelopes and incomplete responses even on HTTP 200. Cache only validated data. Preserve the existing return type and consumer. On a successful refresh, prevent the previous entry from being reused even if the replacement write fails.
- Only for an existing DuckDB-WASM integration, reuse its local assets, worker and in-memory connection. Set `SET GLOBAL enable_external_file_cache = false` if supported. Decrypt hits directly in JS. On a miss await encryption before `db.registerFileBuffer(name, bytes)` because the worker may take ownership. Keep the SQL alias stable. Remove plaintext OPFS handle registration and disk-backed copies of this extract. Never install DuckDB for this task.

## 5. Handle failures and account changes

Coalesce duplicate loads and serialize refreshes per entry. Keep cancellation and SAP errors distinct from cache misses. If secure-context APIs, OPFS, quota or encryption are unavailable, use the authorized live result in memory. A failed cache write must never trigger another download or a plaintext disk fallback. Retire only known legacy cache copies owned by this feature. Preserve unrelated and unsynced data.

On logout, session expiry, authorization failure or user/tenant change, invalidate the cache session first. Cancel or drain in-flight work and reject late completions, including key creation. Explicitly call `clearKey()`, release the index, clear displayed results and drop any decrypted DuckDB buffers or derived tables. Dispose interop references with their owner. Cleanup errors must not block logout. Never serve cached results after a 401/403 or use another session's data.

## 6. Verify and report

Run `dotnet build` and `dotnet publish -c Release` against the actual client project and run relevant existing .NET tests. Verify the module is published and resolves under the configured base path. Use the existing browser tools or manual checks with synthetic data. Check first miss, eligible repeat hit without a duplicate download, refresh, distinct filters, concurrent loads, reload, logout during a load, account switch, 401/403, denied storage and quota failure. Check the `OPE1` header, size, different IVs on repeat writes and recovery after changing one byte or renaming a disposable entry. Check for plaintext copies in app-controlled storage and Cache Storage.

Report the files changed, the exact SAP read integrated, the cache lifetime and the checks actually run. Give concise reproduction steps for any unverified cases. Keep secrets and business data out of the report.
