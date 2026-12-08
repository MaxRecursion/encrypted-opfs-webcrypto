using System.Net;
using System.Security.Cryptography;
using System.Text;

namespace EncryptedOpfs.Server.Tests;

public sealed class CacheKeyTests(TestServer server) : IClassFixture<TestServer>
{
    [Fact]
    public async Task Returns_401_without_sign_in()
    {
        using HttpClient client = await server.ClientAsync();

        HttpResponseMessage response = await client.GetAsync("/api/cache-key");

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Key_is_32_bytes_and_sent_with_no_store()
    {
        using HttpClient client = await server.ClientAsync("alice");

        HttpResponseMessage response = await client.GetAsync("/api/cache-key");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("application/octet-stream", response.Content.Headers.ContentType?.MediaType);
        Assert.True(response.IsNoStore(), $"Cache-Control was '{response.Headers.CacheControl}'");
        Assert.Equal(32, (await response.Content.ReadAsByteArrayAsync()).Length);
    }

    [Fact]
    public async Task Same_user_gets_the_same_key_in_separate_sessions()
    {
        byte[] first = await server.CacheKeyAsync("alice");
        byte[] second = await server.CacheKeyAsync("alice");

        Assert.Equal(first, second);
    }

    [Fact]
    public async Task Different_users_get_different_keys()
    {
        byte[] alice = await server.CacheKeyAsync("alice");
        byte[] bob = await server.CacheKeyAsync("bob");

        Assert.NotEqual(alice, bob);
    }

    [Fact]
    public async Task Version_bump_changes_the_key()
    {
        await using var rotated = new TestServer { KeyVersion = 2 };

        byte[] v1 = await server.CacheKeyAsync("alice");
        byte[] v2 = await rotated.CacheKeyAsync("alice");

        Assert.NotEqual(v1, v2);
        Assert.Equal(IndependentHkdf.Sha256(TestServer.MasterSecret, salt: [], Info(2, "demo-user-0001"), 32), v2);
    }

    [Theory]
    [InlineData("alice", "demo-user-0001")]
    [InlineData("bob", "demo-user-0002")]
    public async Task Key_equals_an_independent_HKDF_SHA256_computation(string user, string userId)
    {
        byte[] expected = IndependentHkdf.Sha256(TestServer.MasterSecret, salt: [], Info(1, userId), 32);

        byte[] actual = await server.CacheKeyAsync(user);

        Assert.Equal(Convert.ToHexString(expected), Convert.ToHexString(actual));
    }

    [Fact]
    public async Task Forged_cookie_is_rejected()
    {
        using HttpClient client = await server.ClientAsync();
        client.DefaultRequestHeaders.Add("Cookie", "demo-user=alice");

        HttpResponseMessage response = await client.GetAsync("/api/cache-key");

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Unknown_demo_user_cannot_sign_in()
    {
        using HttpClient client = await server.ClientAsync();

        HttpResponseMessage response = await client.PostAsync("/api/demo/sign-in/mallory", content: null);

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }

    [Fact]
    public async Task Startup_fails_without_a_master_secret()
    {
        await using var noSecret = new TestServer { MasterSecretSetting = "" };

        Exception e = await Assert.ThrowsAnyAsync<Exception>(() => noSecret.ClientAsync());

        Assert.Contains("MasterSecret", e.ToString());
    }

    private static byte[] Info(int version, string userId) => Encoding.UTF8.GetBytes($"opfs-parquet-cache|v{version}|{userId}");
}

/// <summary>
/// HKDF-SHA256 (RFC 5869) written out with HMAC, independent of System.Security.Cryptography.HKDF,
/// to check the server's key derivation against.
/// </summary>
public static class IndependentHkdf
{
    public static byte[] Sha256(byte[] ikm, byte[] salt, byte[] info, int length)
    {
        // Extract: PRK = HMAC(salt, IKM). An empty salt means HashLen zero bytes.
        byte[] prk = HMACSHA256.HashData(salt.Length == 0 ? new byte[32] : salt, ikm);

        // Expand: T(i) = HMAC(PRK, T(i-1) | info | i)
        var okm = new List<byte>(length);
        byte[] previous = [];
        for (byte i = 1; okm.Count < length; i++)
        {
            byte[] block = [.. previous, .. info, i];
            previous = HMACSHA256.HashData(prk, block);
            okm.AddRange(previous);
        }
        return okm.Take(length).ToArray();
    }
}

public sealed class IndependentHkdfTests
{
    // RFC 5869, appendix A, test cases 1 and 3.
    [Theory]
    [InlineData("0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b", "000102030405060708090a0b0c", "f0f1f2f3f4f5f6f7f8f9", 42,
        "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865")]
    [InlineData("0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b", "", "", 42,
        "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8")]
    public void Matches_the_RFC_5869_test_vectors(string ikm, string salt, string info, int length, string okm)
    {
        byte[] actual = IndependentHkdf.Sha256(Convert.FromHexString(ikm), Convert.FromHexString(salt), Convert.FromHexString(info), length);

        Assert.Equal(okm, Convert.ToHexStringLower(actual));
    }
}
