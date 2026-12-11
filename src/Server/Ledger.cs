// Ledger.cs  (server)
//
// A synthetic general-ledger extract, generated once at startup with Parquet.Net.
// Everything here is made up: random accounts, cost centres and amounts from a fixed seed.

using System.Globalization;
using System.Security.Cryptography;
using Parquet;
using Parquet.Schema;

namespace EncryptedOpfs.Server;

public sealed class LedgerOptions
{
    public const string SectionName = "Ledger";

    /// <summary>Number of rows to generate. 1,000,000 by default.</summary>
    public int Rows { get; set; } = 1_000_000;

    /// <summary>Random seed, so the same settings always produce the same file.</summary>
    public int Seed { get; set; } = 42;
}

/// <summary>The generated Parquet file plus totals computed in C# while generating it, for checking query results.</summary>
public sealed class LedgerFile(byte[] bytes, LedgerSummary summary)
{
    public byte[] Bytes { get; } = bytes;
    public LedgerSummary Summary { get; } = summary;
}

public sealed record LedgerSummary(
    long Rows,
    long Bytes,
    string Sha256,
    string TotalAmount,
    IReadOnlyList<LedgerGroupTotal> ByCurrency,
    IReadOnlyList<LedgerGroupTotal> TopAccounts);

/// <summary>Amounts are strings with two decimals ("1234.50"), so nothing is lost to floating point.</summary>
public sealed record LedgerGroupTotal(string Key, long Entries, string Total);

public static class LedgerGenerator
{
    private const int RowGroupSize = 250_000;

    private static readonly string[] Accounts = Enumerable.Range(1, 2000)
        .Select(id => string.Create(CultureInfo.InvariantCulture, $"ACC-{id:D5}")).ToArray();
    private static readonly string[] CostCenters = Enumerable.Range(100, 40)
        .Select(id => string.Create(CultureInfo.InvariantCulture, $"CC-{id}")).ToArray();
    private static readonly string[] Currencies = ["USD", "EUR", "GBP", "INR", "JPY", "CHF"];
    private static readonly int[] CurrencyWeights = [40, 25, 15, 10, 5, 5];

    public static readonly ParquetSchema Schema = new(
        new DataField<long>("entry_id"),
        new DataField<DateOnly>("posting_date"),
        new DataField<string>("account"),
        new DataField<string>("cost_center"),
        new DataField<string>("currency"),
        new DecimalDataField("amount", precision: 18, scale: 2));

    public static async Task<LedgerFile> GenerateAsync(int rows, int seed, CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(rows);

        var random = new Random(seed);
        var start = new DateOnly(2025, 1, 1);
        DataField[] fields = Schema.GetDataFields();

        decimal total = 0;
        var byCurrency = new Dictionary<string, (long Entries, decimal Total)>(StringComparer.Ordinal);
        var byAccount = new Dictionary<string, (long Entries, decimal Total)>(StringComparer.Ordinal);

        using var stream = new MemoryStream();
        var options = new ParquetOptions { CompressionMethod = CompressionMethod.Snappy };
        await using (ParquetWriter writer = await ParquetWriter.CreateAsync(Schema, stream, options, cancellationToken: ct))
        {
            for (int offset = 0; offset < rows; offset += RowGroupSize)
            {
                int n = Math.Min(RowGroupSize, rows - offset);
                var entryIds = new long[n];
                var dates = new DateOnly[n];
                var accounts = new string[n];
                var costCenters = new string[n];
                var currencies = new string[n];
                var amounts = new decimal[n];

                for (int i = 0; i < n; i++)
                {
                    entryIds[i] = offset + i + 1;
                    dates[i] = start.AddDays(random.Next(365));

                    // Skewed towards low account numbers so the "top 10 accounts" query has a clear answer.
                    double u = random.NextDouble();
                    accounts[i] = Accounts[(int)(u * u * Accounts.Length)];
                    costCenters[i] = CostCenters[random.Next(CostCenters.Length)];
                    currencies[i] = PickCurrency(random);

                    // Mostly debits, some credits, in cents so the value is exact.
                    long cents = random.Next(100) < 85
                        ? random.NextInt64(1_00, 25_000_00)
                        : -random.NextInt64(1_00, 10_000_00);
                    amounts[i] = cents / 100m;

                    total += amounts[i];
                    Add(byCurrency, currencies[i], amounts[i]);
                    Add(byAccount, accounts[i], amounts[i]);
                }

                using ParquetRowGroupWriter group = writer.CreateRowGroup();
                await group.WriteAsync<long>(fields[0], entryIds, cancellationToken: ct);
                await group.WriteAsync<DateOnly>(fields[1], dates, cancellationToken: ct);
                await group.WriteAsync(fields[2], accounts);
                await group.WriteAsync(fields[3], costCenters);
                await group.WriteAsync(fields[4], currencies);
                await group.WriteAsync<decimal>(fields[5], amounts, cancellationToken: ct);
            }
        }

        byte[] bytes = stream.ToArray();
        var summary = new LedgerSummary(
            Rows: rows,
            Bytes: bytes.LongLength,
            Sha256: Convert.ToHexStringLower(SHA256.HashData(bytes)),
            TotalAmount: Format(total),
            ByCurrency: byCurrency
                .OrderBy(kv => kv.Key, StringComparer.Ordinal)
                .Select(kv => new LedgerGroupTotal(kv.Key, kv.Value.Entries, Format(kv.Value.Total)))
                .ToList(),
            TopAccounts: byAccount
                .OrderByDescending(kv => kv.Value.Total)
                .ThenBy(kv => kv.Key, StringComparer.Ordinal)
                .Take(10)
                .Select(kv => new LedgerGroupTotal(kv.Key, kv.Value.Entries, Format(kv.Value.Total)))
                .ToList());

        return new LedgerFile(bytes, summary);
    }

    private static string PickCurrency(Random random)
    {
        int roll = random.Next(100);
        for (int i = 0; i < Currencies.Length; i++)
        {
            if (roll < CurrencyWeights[i]) return Currencies[i];
            roll -= CurrencyWeights[i];
        }
        return Currencies[^1];
    }

    private static void Add(Dictionary<string, (long Entries, decimal Total)> totals, string key, decimal amount)
    {
        totals.TryGetValue(key, out var t);
        totals[key] = (t.Entries + 1, t.Total + amount);
    }

    private static string Format(decimal value) => value.ToString("0.00", CultureInfo.InvariantCulture);
}
