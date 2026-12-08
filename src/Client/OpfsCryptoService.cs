// OpfsCryptoService.cs  (client: Blazor WebAssembly)
//
// Fetches the user's cache key from the server once per app session and hands it to
// opfsCrypto.js, which keeps it as a non-extractable CryptoKey in browser memory.
//
// Program.cs:
//     builder.Services.AddScoped<OpfsCryptoService>();
// Inject the same HttpClient you use for your API calls (the one that carries the user's auth).

using Microsoft.JSInterop;

namespace EncryptedOpfs.Client;

public sealed class OpfsCryptoService(IJSRuntime js, HttpClient http) : IAsyncDisposable
{
    private IJSObjectReference? _module;
    private Task? _keyTask;

    /// <summary>Gets the key from the server once per session. Safe to call repeatedly.</summary>
    public async Task EnsureKeyAsync()
    {
        _keyTask ??= LoadKeyAsync();
        try
        {
            await _keyTask;
        }
        catch
        {
            _keyTask = null; // let the next call retry, e.g. after a network blip
            throw;
        }
    }

    /// <summary>Encrypts <paramref name="content"/> and writes it to OPFS.</summary>
    public async Task SaveAsync(string fileName, byte[] content)
    {
        await EnsureKeyAsync();
        await (await GetModuleAsync()).InvokeVoidAsync("saveEncrypted", fileName, content);
    }

    /// <summary>
    /// Reads and decrypts a file from OPFS into .NET memory. Null means "not cached or not usable,
    /// download again". For DuckDB, decrypt inside your DuckDB JS module instead (see README),
    /// so the plaintext never has to cross into .NET.
    /// </summary>
    public async Task<byte[]?> LoadAsync(string fileName)
    {
        await EnsureKeyAsync();
        return await (await GetModuleAsync()).InvokeAsync<byte[]?>("loadDecrypted", fileName);
    }

    /// <summary>Call on sign-out. The encrypted files stay in OPFS but can't be read until the next sign-in.</summary>
    public async Task ForgetKeyAsync()
    {
        _keyTask = null;
        if (_module is not null)
            await _module.InvokeVoidAsync("clearKey");
    }

    private async Task LoadKeyAsync()
    {
        byte[] key = await http.GetByteArrayAsync("api/cache-key");
        try
        {
            await (await GetModuleAsync()).InvokeVoidAsync("setKey", key);
        }
        finally
        {
            Array.Clear(key);
        }
    }

    private async Task<IJSObjectReference> GetModuleAsync() =>
        _module ??= await js.InvokeAsync<IJSObjectReference>("import", "./js/opfsCrypto.js");

    public async ValueTask DisposeAsync()
    {
        if (_module is not null)
            await _module.DisposeAsync();
    }
}
