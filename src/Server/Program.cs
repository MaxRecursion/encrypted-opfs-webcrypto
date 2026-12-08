using EncryptedOpfs.Server;
using Microsoft.Extensions.Options;

var builder = WebApplication.CreateBuilder(args);

// Per-user AES-256 cache keys (CacheKeyEndpoints.cs). Refuses to start without a valid MasterSecret:
// in Development, set it with dotnet user-secrets (see README). Never commit it.
builder.Services.AddOpfsCacheKey(builder.Configuration);

// DEMO ONLY sign-in with two fake users (DemoAuth.cs).
builder.Services.AddDemoAuth();

builder.Services.AddOptions<LedgerOptions>().Bind(builder.Configuration.GetSection(LedgerOptions.SectionName));
builder.Services.AddSingleton(sp =>
{
    LedgerOptions o = sp.GetRequiredService<IOptions<LedgerOptions>>().Value;
    return LedgerGenerator.GenerateAsync(o.Rows, o.Seed).GetAwaiter().GetResult();
});

var app = builder.Build();

// Generate the synthetic ledger once, at startup.
LedgerFile ledger = app.Services.GetRequiredService<LedgerFile>();
app.Logger.LogInformation("Synthetic ledger ready: {Rows:N0} rows, {Bytes:N0} bytes of Parquet.",
    ledger.Summary.Rows, ledger.Summary.Bytes);

if (app.Environment.IsDevelopment())
    app.UseWebAssemblyDebugging();

app.UseAuthentication();
app.UseAuthorization();

app.MapStaticAssets();

app.MapOpfsCacheKey();
app.MapDemoAuth();

// The Parquet file. WithNoStore() keeps a plaintext copy out of the browser's HTTP cache on disk.
app.MapGet("/api/ledger.parquet", (LedgerFile l) => Results.Bytes(l.Bytes, "application/vnd.apache.parquet"))
    .RequireAuthorization()
    .WithNoStore();

// Totals computed in C# while generating the file, so the client can check its query results.
app.MapGet("/api/ledger/summary", (LedgerFile l) => l.Summary)
    .RequireAuthorization()
    .WithNoStore();

// TESTS ONLY, off by default: the same file WITHOUT no-store. The browser tests turn it on to show
// that the HTTP cache would otherwise keep a plaintext copy in the profile on disk.
if (app.Configuration.GetValue<bool>("Testing:ExposeLedgerWithoutNoStore"))
{
    app.MapGet("/api/testing/ledger-without-no-store.parquet",
            (LedgerFile l) => Results.Bytes(l.Bytes, "application/vnd.apache.parquet"))
        .RequireAuthorization();
}

app.MapFallbackToFile("index.html");

app.Run();

public partial class Program;
