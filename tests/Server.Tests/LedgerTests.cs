using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using Parquet;
using Parquet.Schema;

namespace EncryptedOpfs.Server.Tests;

public sealed partial class LedgerTests(TestServer server) : IClassFixture<TestServer>
{
    [Fact]
    public async Task Parquet_endpoint_requires_sign_in()
    {
        using HttpClient client = await server.ClientAsync();

        HttpResponseMessage response = await client.GetAsync("/api/ledger.parquet");

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Parquet_endpoint_sends_no_store()
    {
        using HttpClient client = await server.ClientAsync("alice");

        HttpResponseMessage response = await client.GetAsync("/api/ledger.parquet");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.True(response.IsNoStore(), $"Cache-Control was '{response.Headers.CacheControl}'");
        byte[] bytes = await response.Content.ReadAsByteArrayAsync();
        Assert.Equal("PAR1"u8.ToArray(), bytes[..4]);
    }

    [Fact]
    public async Task Summary_endpoint_sends_no_store()
    {
        using HttpClient client = await server.ClientAsync("bob");

        HttpResponseMessage response = await client.GetAsync("/api/ledger/summary");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.True(response.IsNoStore(), $"Cache-Control was '{response.Headers.CacheControl}'");
    }

    [Fact]
    public async Task Endpoint_without_no_store_is_off_by_default()
    {
        using HttpClient client = await server.ClientAsync("alice");

        HttpResponseMessage response = await client.GetAsync("/api/testing/ledger-without-no-store.parquet");

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }

    [Fact]
    public async Task Parquet_file_has_the_ledger_schema_and_matches_the_summary()
    {
        using HttpClient client = await server.ClientAsync("alice");
        byte[] bytes = await client.GetByteArrayAsync("/api/ledger.parquet");
        LedgerSummary summary = (await client.GetFromJsonAsync<LedgerSummary>("/api/ledger/summary"))!;

        await using var reader = await ParquetReader.CreateAsync(new MemoryStream(bytes));
        DataField[] fields = reader.Schema.GetDataFields();
        Assert.Equal(["entry_id", "posting_date", "account", "cost_center", "currency", "amount"], fields.Select(f => f.Name));
        var amountField = Assert.IsType<DecimalDataField>(fields[5]);
        Assert.Equal((18, 2), (amountField.Precision, amountField.Scale));

        long rows = 0;
        decimal total = 0;
        for (int g = 0; g < reader.RowGroupCount; g++)
        {
            using ParquetRowGroupReader group = reader.OpenRowGroupReader(g);
            rows += group.RowCount;
            var accounts = new string?[group.RowCount];
            await group.ReadAsync(fields[2], accounts.AsMemory());
            Assert.All(accounts, a => Assert.Matches(AccountPattern(), a));
            var amounts = new decimal[group.RowCount];
            await group.ReadAsync<decimal>(fields[5], amounts.AsMemory());
            total += amounts.Sum();
        }

        Assert.Equal(TestServer.LedgerRows, rows);
        Assert.Equal(summary.Rows, rows);
        Assert.Equal(summary.TotalAmount, total.ToString("0.00", CultureInfo.InvariantCulture));
        Assert.Equal(summary.Bytes, bytes.LongLength);
        Assert.Equal(summary.Sha256, Convert.ToHexStringLower(SHA256.HashData(bytes)));
        Assert.Equal(6, summary.ByCurrency.Count);
        Assert.Equal(10, summary.TopAccounts.Count);
    }

    [GeneratedRegex(@"^ACC-\d{5}$")]
    private static partial Regex AccountPattern();
}
