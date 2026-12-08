// CacheKeyEndpoints.cs  (server: ASP.NET Core Minimal API, .NET 10)
//
// Gives each signed-in user an AES-256 key for encrypting the Parquet cache in OPFS.
// The key is derived from one server secret plus the user's id (HKDF), so nothing is
// stored per user: the same user always gets the same key until you bump Version,
// and nobody can work it out without the server secret.
//
// Program.cs:
//     builder.Services.AddOpfsCacheKey(builder.Configuration);
//     ...
//     app.MapOpfsCacheKey();
//     app.MapGet("/api/your-parquet-endpoint", ...).RequireAuthorization().WithNoStore();

using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Extensions.Options;

namespace EncryptedOpfs.Server;

public sealed class OpfsCacheKeyOptions
{
    public const string SectionName = "OpfsCacheKey";

    /// <summary>Base64 of at least 32 random bytes. Keep it in your secrets store, never in source control.</summary>
    public string MasterSecret { get; set; } = "";

    /// <summary>Bump to rotate. Every cached file then fails to decrypt and is simply downloaded again.</summary>
    public int Version { get; set; } = 1;
}

public static class OpfsCacheKeyEndpoints
{
    public static IServiceCollection AddOpfsCacheKey(this IServiceCollection services, IConfiguration config)
    {
        services.AddOptions<OpfsCacheKeyOptions>()
            .Bind(config.GetSection(OpfsCacheKeyOptions.SectionName))
            .Validate(o => TryDecodeBase64(o.MasterSecret)?.Length >= 32,
                $"{OpfsCacheKeyOptions.SectionName}:MasterSecret must be base64 of at least 32 bytes.")
            .ValidateOnStart();
        return services;
    }

    public static IEndpointRouteBuilder MapOpfsCacheKey(this IEndpointRouteBuilder app)
    {
        app.MapGet("/api/cache-key", (ClaimsPrincipal user, IOptions<OpfsCacheKeyOptions> options, HttpContext http) =>
        {
            string? userId = GetStableUserId(user);
            if (string.IsNullOrEmpty(userId))
                return Results.Forbid();

            OpfsCacheKeyOptions o = options.Value;
            byte[] key = HKDF.DeriveKey(
                HashAlgorithmName.SHA256,
                ikm: Convert.FromBase64String(o.MasterSecret),
                outputLength: 32,
                salt: null,
                info: Encoding.UTF8.GetBytes($"opfs-parquet-cache|v{o.Version}|{userId}"));

            // The key must never land in the browser's disk cache next to the encrypted file.
            http.Response.Headers.CacheControl = "no-store";
            return Results.Bytes(key, "application/octet-stream");
        })
        .RequireAuthorization();

        return app;
    }

    /// <summary>
    /// Put this on the endpoint that serves the Parquet file. Without it the browser may keep a
    /// plaintext copy of the response in its HTTP cache, which would make the OPFS encryption pointless.
    /// </summary>
    public static TBuilder WithNoStore<TBuilder>(this TBuilder builder) where TBuilder : IEndpointConventionBuilder =>
        builder.AddEndpointFilter(async (context, next) =>
        {
            context.HttpContext.Response.Headers.CacheControl = "no-store";
            return await next(context);
        });

    // Use whichever stable id your authentication provides.
    private static string? GetStableUserId(ClaimsPrincipal user) =>
        user.FindFirstValue("oid")                                                              // Entra ID object id
        ?? user.FindFirstValue("http://schemas.microsoft.com/identity/claims/objectidentifier") // same, when claims are mapped
        ?? user.FindFirstValue(ClaimTypes.NameIdentifier)
        ?? user.Identity?.Name;                                                                 // e.g. DOMAIN\user with Windows auth

    private static byte[]? TryDecodeBase64(string value)
    {
        try { return Convert.FromBase64String(value); }
        catch (FormatException) { return null; }
    }
}
