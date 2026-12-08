using System.Net.Http.Headers;
using System.Security.Cryptography;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;

namespace EncryptedOpfs.Server.Tests;

/// <summary>
/// The real server in memory, with a small ledger and a MasterSecret generated for this test run only.
/// </summary>
public sealed class TestServer : WebApplicationFactory<Program>
{
    public const int LedgerRows = 5_000;

    /// <summary>Random per test run: no secret is ever committed, not even a test one.</summary>
    public static readonly byte[] MasterSecret = RandomNumberGenerator.GetBytes(32);

    public int KeyVersion { get; init; } = 1;

    /// <summary>Overrides the MasterSecret setting, e.g. with "" to check that startup fails.</summary>
    public string? MasterSecretSetting { get; init; }

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.UseEnvironment("Testing");
        builder.UseSetting("OpfsCacheKey:MasterSecret", MasterSecretSetting ?? Convert.ToBase64String(MasterSecret));
        builder.UseSetting("OpfsCacheKey:Version", KeyVersion.ToString());
        builder.UseSetting("Ledger:Rows", LedgerRows.ToString());
    }

    /// <summary>A client with its own cookie jar, signed in as a demo user (or not signed in).</summary>
    public async Task<HttpClient> ClientAsync(string? user = null)
    {
        HttpClient client = CreateClient(new WebApplicationFactoryClientOptions { HandleCookies = true, AllowAutoRedirect = false });
        if (user is not null)
        {
            HttpResponseMessage signIn = await client.PostAsync($"/api/demo/sign-in/{user}", content: null);
            signIn.EnsureSuccessStatusCode();
        }
        return client;
    }

    public async Task<byte[]> CacheKeyAsync(string user)
    {
        using HttpClient client = await ClientAsync(user);
        return await client.GetByteArrayAsync("/api/cache-key");
    }
}

public static class HeaderExtensions
{
    public static bool IsNoStore(this HttpResponseMessage response) =>
        response.Headers.CacheControl is CacheControlHeaderValue { NoStore: true };
}
