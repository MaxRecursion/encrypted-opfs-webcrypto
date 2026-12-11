# Add encrypted OPFS caching to an existing Blazor app

This guide starts with an ASP.NET Core API and a Blazor WebAssembly client. Steps 5 and 6 connect the cache to DuckDB-WASM for apps that query Parquet. Apps that consume bytes directly in C# can use the example in step 4 and continue with step 7. Keep your app's authentication, DuckDB setup, and freshness policy. The three required files use browser and .NET APIs already used by the sample.

## 1. Choose where the cache runs

Use your existing standalone Blazor WebAssembly app or the `.Client` project of a Blazor Web App. In a Blazor Web App, use the Interactive WebAssembly render mode for the component that loads the cache. Disable prerendering at its render-mode boundary if the component injects services registered only in the client. Trigger JS interop from an interactive event or `OnAfterRenderAsync`. For an Interactive Server-only app, place the cache flow in a browser-side JS module or move the analytics component to Interactive WebAssembly before using the C# examples below.

Serve the app over HTTPS in production and confirm that the target browsers support OPFS. Localhost works for development. [Blazor render modes](https://learn.microsoft.com/en-us/aspnet/core/blazor/components/render-modes?view=aspnetcore-10.0) · [OPFS browser requirements](https://developer.mozilla.org/en-US/docs/Web/API/StorageManager/getDirectory)

## 2. Copy the cache files

| Source | Destination |
|---|---|
| [CacheKeyEndpoints.cs](../src/Server/CacheKeyEndpoints.cs) | ASP.NET Core API project |
| [OpfsCryptoService.cs](../src/Client/OpfsCryptoService.cs) | Blazor WebAssembly project |
| [opfsCrypto.js](../src/Client/wwwroot/js/opfsCrypto.js) | Blazor WebAssembly project's `wwwroot/js/` |

Update the C# namespaces to fit your projects. Use the demo's [DuckDB module](../src/Client/wwwroot/js/duckdbCache.js) as a reference for adapting your existing module.

## 3. Configure the authenticated API

Create a random secret and store it in the API project's user secrets for development. Run this from that project directory on a system with OpenSSL. Initialize user secrets once if the project doesn't already have a `UserSecretsId`.

```sh
dotnet user-secrets init
dotnet user-secrets set "OpfsCacheKey:MasterSecret" "$(openssl rand -base64 32)"
```

In production, set `OpfsCacheKey__MasterSecret` through your secret provider. Use the same value and key version on every API instance. In the API's `Program.cs`, register the service before building the app and map the endpoint with your existing auth pipeline.

```csharp
builder.Services.AddOpfsCacheKey(builder.Configuration);

// After building the app and configuring authentication and authorization:
app.MapOpfsCacheKey();
```

Review `GetStableUserId` in the copied file. Return an immutable identity from validated claims. For a multi-tenant or multi-issuer app, include the tenant or issuer in the identity so the same subject in two tenants or issuers yields different keys. Apply your app's access policy to both the key and the Parquet endpoints. The shipped key endpoint requires an authenticated user.

Add `.WithNoStore()` to each existing Minimal API endpoint that serves Parquet and keep its authorization policy. For an MVC endpoint, set the equivalent `Cache-Control: no-store` response header. Exclude the Parquet and key URLs from service-worker caching and response body logging.

## 4. Register the client service

Add this to the WebAssembly project's `Program.cs`.

```csharp
builder.Services.AddScoped<OpfsCryptoService>();
```

The service resolves `api/cache-key` through its injected `HttpClient`. Confirm that its base address reaches the API and that it carries the user's cookie or access token. If your app uses a named client, register `OpfsCryptoService` with a factory that passes that client and the scoped `IJSRuntime`. [Authenticated WebAssembly HTTP clients](https://learn.microsoft.com/en-us/aspnet/core/blazor/security/webassembly/additional-scenarios?view=aspnetcore-10.0)

For an app that consumes the file in .NET, inject `OpfsCryptoService` as `OpfsCrypto` and your authenticated `HttpClient` as `Http`. The following cache-first load handles the key internally. On refresh, skip the read and save the new bytes under the same name.

```csharp
const string name = "report.parquet";
byte[]? data = await OpfsCrypto.LoadAsync(name);
if (data is null)
{
    data = await Http.GetByteArrayAsync("api/report.parquet");
    await OpfsCrypto.SaveAsync(name, data);
}
// Use data in the component.
```

## 5. Connect the cache to DuckDB

**If your app has no DuckDB instance yet**, you can reuse the demo module as-is. In this repository, run `npm ci` and `npm run build:duckdb`. Copy [duckdbCache.js](../src/Client/wwwroot/js/duckdbCache.js) to your client's `wwwroot/js/` and copy the generated `src/Client/wwwroot/lib/duckdb/` directory to the client's `wwwroot/lib/duckdb/`. Publish all three generated files alongside the app. Continue with step 6.

**If your app already uses DuckDB**, reuse its connection. In the JS module that owns your existing `db` and `conn`, use DuckDB's in-memory database. Replace the old OPFS handle registration with buffer registration. The crypto import must resolve to the exact same URL as the service's `./js/opfsCrypto.js` import, including any query string.

After connecting, run this setting if your DuckDB version supports it. The repo's refresh test depends on it to reuse a file name after the buffer changes.

```js
await conn.query('SET GLOBAL enable_external_file_cache = false');
```

Add these exports to your DuckDB module. Adjust the import path for your directory layout.

```js
import { loadDecrypted, saveEncrypted } from './opfsCrypto.js';

export async function openCachedParquet(name) {
    const bytes = await loadDecrypted(name);
    if (bytes === null) return false;
    await db.registerFileBuffer(name, bytes);
    return true;
}

export async function storeAndOpenParquet(name, bytes) {
    await saveEncrypted(name, bytes);
    await db.registerFileBuffer(name, bytes);
}

export async function forgetParquet(name) {
    await db.dropFile(name);
}
```

Save first because DuckDB transfers the buffer to its worker. Use one stable, application-owned filename per logical dataset. OPFS is shared across the browser origin. If users switch accounts on the same browser and each needs a warm cache, include an opaque account identifier in the filename.

## 6. Replace the load path

For the bundled module, inject `IJSRuntime` as `JS` in your component. Keep the module reference in a component field and import it on the first load action. This defers the worker and WASM download until someone needs the dataset.

```csharp
// Component field
private IJSObjectReference? duckDb;

// Inside the load action
duckDb ??= await JS.InvokeAsync<IJSObjectReference>("import", "./js/duckdbCache.js");
await duckDb.InvokeVoidAsync("init");
```

If you adapted your own module, use its path and initialization method. Dispose the module reference in the component's `DisposeAsync`. With the module ready, inject `OpfsCryptoService` as `OpfsCrypto` and use this code in your existing load action. For the first integration, set `forceRefresh` to `false`, then wire it to your existing staleness check or refresh button.

```csharp
const string fileName = "report.parquet";
const string url = "api/report.parquet";

await OpfsCrypto.EnsureKeyAsync();

if (forceRefresh || !await duckDb.InvokeAsync<bool>("openCachedParquet", fileName))
{
    await duckDb.InvokeVoidAsync("downloadAndOpenParquet", fileName, url);
}
```

The bundled module includes the same-origin cookie download. If you adapted your own module for cookie authentication, copy [`downloadAndOpenParquet`](../src/Client/wwwroot/js/duckdbCache.js) into your DuckDB module. It uses browser `fetch` and passes only timing metadata back to Blazor. The URL resolves against the app's document base.

For an API that uses an authorization handler or a separate origin, reuse your authenticated `HttpClient` as `Http`. Replace the single interop call in the conditional with these two lines.

```csharp
byte[] parquet = await Http.GetByteArrayAsync(url);
await duckDb.InvokeVoidAsync("storeAndOpenParquet", fileName, parquet);
```

After either path succeeds, query `read_parquet('report.parquet')`. Serialize loads and refreshes for a given dataset and keep your existing freshness policy. AES-GCM authenticates the cached bytes but does not tell you when they were generated. The cache processes a whole file at a time, so measure peak memory with representative files and browsers before choosing a size limit.

## 7. Wire sign-out and remove the old storage path

Stop new data loads and wait for in-flight work to finish before clearing the key. Call `await OpfsCrypto.ForgetKeyAsync()` and clear displayed results and any plaintext buffers held by the app. If you use DuckDB, invoke `forgetParquet` for each loaded file and clear any derived tables. If your app dedicates one DuckDB instance to a signed-in session, disposing of that instance also clears its decrypted state. Then complete your normal sign-out or account switch.

Remove writes of plaintext Parquet and file-backed DuckDB databases. If you keep the same filename, the first cache read rejects and removes a legacy plaintext file. For any other legacy filenames, explicitly delete them with `deleteFile` from `opfsCrypto.js` as a one-time migration.

## 8. Verify before rollout

1. Sign in and load the dataset. Check that the API download and key response send `Cache-Control: no-store`, the query returns expected results, and the OPFS file starts with `OPE1`.
2. Reload while signed in. Check that the key is fetched for the new page and the Parquet download is skipped on a cache hit.
3. Force a refresh and query the same filename. Confirm that DuckDB returns the refreshed data.
4. Change one byte of a disposable cache file. Reload and confirm that the app replaces it after a cache miss.
5. Sign out and switch accounts. Confirm that the old query results disappear and that the new account receives only its authorized dataset.
6. Verify that the browser's Cache Storage has no key or Parquet responses. Check that your old plaintext cache files are gone.

To rotate keys, bump `OpfsCacheKey:Version` consistently across the API fleet. Sessions that already hold a key will pick up the new version when they reload or clear and fetch the key again. The next read of an entry with the old key becomes a cache miss. Encryption protects the persisted file. Plaintext remains available to the running app and its DuckDB worker.
