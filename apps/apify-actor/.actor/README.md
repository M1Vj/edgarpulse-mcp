# EdgarPulse MCP

EdgarPulse pulls SEC EDGAR filings, normalized XBRL financials, 8-K event flags and GLEIF Legal Entity Identifier records for agents and diligence pipelines. Every answer comes back as a JSON receipt with the SHA-256 of each upstream response, a `not_tested` list of what the answer does not cover, and a digest of the whole receipt.

All data comes from official public APIs: `data.sec.gov`, `www.sec.gov` and `api.gleif.org`. No scraping, no browser, no LLM. EdgarPulse is independent and is not affiliated with the SEC or GLEIF.

## Tools

| Tool | Arguments | What you get |
|---|---|---|
| `lookup_company_filings` | `ticker_or_cik`, optional `form_types` (up to 20, default `10-K`, `10-Q`, `8-K`, `4`), `limit` (1 to 100, default 20) | Company profile (CIK, SIC, exchange, fiscal year end) and recent filings with EDGAR archive URLs |
| `extract_xbrl_financials` | `ticker_or_cik`, optional `metrics`, `years` (1 to 15, default 5), `quarters` (0 to 20, default 8) | Annual and quarterly US-GAAP series with tag, form, filing date and accession number on every value |
| `screen_recent_8k_events` | `ticker_or_cik`, optional `since` (`YYYY-MM-DD`), `limit` (1 to 50, default 20) | 8-K Item codes mapped to flags such as cybersecurity incident (1.05), auditor change (4.01), non-reliance restatement (4.02) and director or officer change (5.02) |
| `verify_lei_entity` | exactly one of `lei` or `legal_name`, optional `jurisdiction` (ISO 3166, for name search), `limit` (1 to 10, default 5) | Registration status, jurisdiction, legal and headquarters addresses, renewal date, direct and ultimate parent |

`ticker_or_cik` takes a ticker such as `AAPL` or `BRK-B`, or a CIK of up to 10 digits.

Metrics for `extract_xbrl_financials`: `revenue`, `net_income`, `operating_income`, `total_assets`, `total_liabilities`, `cash_and_equivalents`, `long_term_debt`, `eps_diluted` and `shares_outstanding`. All are returned when `metrics` is omitted.

## Run it as an Actor

```json
{
  "tool": "extract_xbrl_financials",
  "arguments": { "ticker_or_cik": "AAPL", "metrics": ["revenue", "eps_diluted"], "years": 5, "quarters": 8 }
}
```

Other argument examples:

```json
{ "ticker_or_cik": "AAPL", "form_types": ["10-K", "8-K"], "limit": 10 }
{ "ticker_or_cik": "AAPL", "since": "2026-01-01" }
{ "lei": "HWUPKR0MPOU8FGXBT394" }
{ "legal_name": "Apple Inc.", "jurisdiction": "US-CA" }
```

Start it from the Apify Console, or call the Apify API and get the receipt back in the response:

```bash
curl -X POST "https://api.apify.com/v2/acts/m1vj~edgarpulse-mcp/run-sync-get-dataset-items" \
  -H "Authorization: Bearer <YOUR_APIFY_TOKEN>" \
  -H "Content-Type: application/json" \
  -d @input.json
```

Each run writes one receipt to the default dataset.

## Connect over MCP (Standby)

In Apify Standby mode the Actor is a Streamable HTTP MCP server (protocol `2025-03-26`, batches of up to 10 messages):

```
https://m1vj--edgarpulse-mcp.apify.actor/mcp
```

```json
{
  "mcpServers": {
    "edgarpulse": {
      "url": "https://m1vj--edgarpulse-mcp.apify.actor/mcp",
      "headers": { "Authorization": "Bearer <YOUR_APIFY_TOKEN>" }
    }
  }
}
```

Standby also exposes:

- `POST /v1/{tool}` with the tool arguments as the JSON body
- `GET /openapi.json` (OpenAPI 3.0.2)
- `GET /.well-known/mcp.json` for discovery
- `GET /health`

`initialize`, `ping`, `tools/list`, health and discovery are free.

## Receipt

A `verify_lei_entity` receipt, with `data` trimmed:

```json
{
  "schema_version": "edgarpulse_receipt_v1",
  "tool": "verify_lei_entity",
  "timestamp_utc": "2026-12-17T00:00:00.000Z",
  "target_hash": "<64-hex sha256>",
  "status": "pass",
  "summary": "LEI HWUPKR0MPOU8FGXBT394 (Apple Inc.) is ISSUED.",
  "data": {
    "query": { "lei": "HWUPKR0MPOU8FGXBT394", "legal_name": null, "jurisdiction": null },
    "found": true,
    "total_matches": 1,
    "record": { "lei": "HWUPKR0MPOU8FGXBT394", "legal_name": "Apple Inc.", "registration_status": "ISSUED" },
    "direct_parent": null,
    "ultimate_parent": null,
    "candidates": []
  },
  "findings": [],
  "sources": [
    { "url": "https://api.gleif.org/api/v1/lei-records/HWUPKR0MPOU8FGXBT394", "http_status": 200, "sha256": "<64-hex sha256>", "bytes": 3400 }
  ],
  "not_tested": [
    { "item": "Beneficial ownership and equity percentages", "reason": "GLEIF parents are accounting-consolidation relationships, not a shareholder register." },
    { "item": "Sanctions, adverse media, and KYC clearance", "reason": "Only the GLEIF LEI registry is queried." },
    { "item": "Child entities", "reason": "Subsidiaries are not enumerated." }
  ],
  "receipt_sha256": "<64-hex sha256>"
}
```

- `status` is `pass`, `partial` (something requested is missing, truncated, stale or ambiguous) or `fail` (for example an LEI that is lapsed or retired).
- `sources` records the URL, HTTP status, byte count and SHA-256 of every upstream response the answer relied on.
- `receipt_sha256` is the SHA-256 of the key-sorted receipt JSON without that field. It shows the receipt was not altered. It is not a signature.

## How the financial series are built

SEC company facts label each value with the fiscal year of the filing that carried it, so last year's comparative shows up under this year's label. EdgarPulse groups values by their actual period dates instead.

- The newest filed value wins. If it differs from the first one filed, `originally_reported` keeps the original and `restated` is `true`.
- Tags fall back per period, so a company that switched revenue tags still gets one continuous series.
- Only 10-K, 10-Q, 20-F, 40-F, 8-K and their amendments count.
- Year-to-date and trailing-twelve-month spans are dropped. Nothing is derived: a filer that never tags total liabilities gets `METRIC_NOT_REPORTED`, and Q4 appears only when it was tagged.
- Share counts and per-share values are not split-adjusted.

## Pricing

Pay-per-event. You pay once per completed receipt. There is no start fee.

| Tool | Event | Price (USD) |
|---|---|---:|
| `lookup_company_filings` | `sec-filings-lookup` | $0.010 |
| `extract_xbrl_financials` | `sec-xbrl-financials` | $0.020 |
| `screen_recent_8k_events` | `sec-8k-events` | $0.015 |
| `verify_lei_entity` | `gleif-lei-verify` | $0.010 |

## Errors and billing

Invalid inputs and runtime failures are never charged. The event is charged only after a receipt is produced.

- Invalid input returns `400` with no charge. That covers a bad LEI checksum, an unknown ticker or CIK, and a company with no US-GAAP XBRL data.
- SEC or GLEIF errors, rate limiting, timeouts and oversized responses return `502` or `504` with no charge.
- An honest negative answer is a result and is charged: no 8-K filings in the window, or an LEI or legal name that GLEIF does not have.
- If Apify cannot confirm the charge, for instance because your spending limit is reached, the receipt is withheld and the call returns an error.

## Safety and fair access

- Only the three official hosts are contacted, over HTTPS, with redirects refused. No input is ever used as a URL.
- Requests carry a descriptive User-Agent, as SEC fair-access rules require, and SEC calls are spaced to stay under 10 per second. `429` and `503` responses are retried twice.
- Upstream responses are capped at 24 MiB. The ticker index is cached in memory for six hours.

## FAQ

**Is this investment advice?**
No. EdgarPulse returns what the filings and registries say, with provenance. It does not interpret or rate companies.

**Why is a quarter missing?**
EdgarPulse never derives values. If a company did not tag Q4 separately, Q4 is absent rather than computed from the annual figure.

**Does `verify_lei_entity` cover sanctions or KYC?**
No. It reads the GLEIF registry only, and the receipt says so in `not_tested`.

**Do foreign private issuers work?**
Filings lookup works for any EDGAR filer; pass `"form_types": ["20-F", "6-K"]` to see their reports. XBRL financials need US-GAAP facts, so IFRS-only filers return `400` and are not charged.
