# EdgarPulse MCP

**[Prepare a request to find SEC filings by ticker](https://m1vj.github.io/agentic-proof-web/tools/#edgarpulse)** in the free input builder. Copy the JSON into [EdgarPulse on Apify](https://apify.com/m1vj/edgarpulse-mcp) to run it for $0.010 per filing lookup. Confirm current pricing before starting.

SEC EDGAR filings, normalized XBRL financials, 8-K event flags and GLEIF LEI checks for agents and diligence pipelines. It runs as an MCP server, a REST API with an OpenAPI 3.0.2 spec, an Apify Standby pay-per-event Actor, and a CLI.

All data comes from official public APIs: `data.sec.gov`, `www.sec.gov` and `api.gleif.org`. No scraping, no browser, no proxy, no LLM. EdgarPulse is independent and is not affiliated with the SEC or GLEIF.

## Tools

| Tool | What you get | Apify event | USD |
|---|---|---|---:|
| `lookup_company_filings` | Company profile (CIK, SIC, exchange, fiscal year end) and recent filings with EDGAR URLs | `sec-filings-lookup` | 0.010 |
| `extract_xbrl_financials` | Annual and quarterly series for revenue, net and operating income, assets, liabilities, cash, long-term debt, diluted EPS and shares outstanding | `sec-xbrl-financials` | 0.020 |
| `screen_recent_8k_events` | 8-K Item codes mapped to flags: cybersecurity (1.05), restatement (4.02), officer change (5.02), auditor change (4.01) and the rest | `sec-8k-events` | 0.015 |
| `verify_lei_entity` | LEI status, jurisdiction, addresses, renewal date, direct and ultimate parent | `gleif-lei-verify` | 0.010 |

```json
{ "ticker_or_cik": "AAPL", "form_types": ["10-K", "8-K"], "limit": 10 }
{ "ticker_or_cik": "320193", "metrics": ["revenue", "eps_diluted"], "years": 5, "quarters": 8 }
{ "ticker_or_cik": "AAPL", "since": "2026-01-01" }
{ "lei": "HWUPKR0MPOU8FGXBT394" }
{ "legal_name": "Apple Inc.", "jurisdiction": "US-CA" }
```

## Receipts

Every successful call returns an `edgarpulse_receipt_v1`:

```json
{
  "schema_version": "edgarpulse_receipt_v1",
  "tool": "verify_lei_entity",
  "timestamp_utc": "2026-12-08T00:00:00.000Z",
  "target_hash": "<sha256>",
  "status": "pass",
  "summary": "LEI HWUPKR0MPOU8FGXBT394 (Apple Inc.) is ISSUED.",
  "data": {},
  "findings": [],
  "sources": [{ "url": "https://api.gleif.org/...", "http_status": 200, "sha256": "<sha256>", "bytes": 3400 }],
  "not_tested": [{ "item": "Sanctions, adverse media, and KYC clearance", "reason": "..." }],
  "receipt_sha256": "<sha256>"
}
```

`receipt_sha256` is the SHA-256 of the key-sorted JSON without that field. It shows the document was not altered; it is not a signature. `sources` records the hash of each upstream response, and `not_tested` states what the answer does not cover.

`status` is `pass`, `partial` (something requested is missing, truncated, stale or ambiguous) or `fail` (an LEI that is lapsed, retired, unknown and so on).

## How the financial series are built

SEC's `companyfacts` labels each fact with the fiscal year of the filing that carried it, so last year's comparative appears under this year's label. EdgarPulse groups by actual period dates and labels each period from the filing where it was current.

- The newest filed value wins. If it differs from the first one filed, `originally_reported` keeps the original.
- Tags fall back per period, so a company that switched revenue tags still has one continuous series. Each point names its tag, form, filing date and accession.
- Only 10-K, 10-Q, 20-F, 40-F, 8-K and their amendments count. Proxy statements retag rounded figures.
- Year-to-date and trailing-twelve-month spans are dropped.
- Nothing is derived. A filer that never tags total liabilities gets `METRIC_NOT_REPORTED`, and Q4 appears only when it was tagged.
- Share counts and per-share values are not split-adjusted.

## What is billed

You pay for a returned receipt. That includes honest negative answers: no 8-K filings in the window, or an LEI or legal name that GLEIF does not have.

You do not pay for:

- invalid input, including a bad LEI checksum, an unknown ticker or CIK, or a company with no US-GAAP XBRL data (`400`)
- SEC or GLEIF errors, rate limiting, timeouts or oversized responses (`502`, `504`)
- `initialize`, `ping`, `tools/list`, health and discovery routes

## Install and test

```bash
bun install
bun run typecheck
bun test
```

Tests use fixtures and never touch the network.

## CLI

```bash
bun apps/cli/src/cli.ts run filings --json '{"ticker_or_cik":"AAPL","limit":5}' --pretty
bun apps/cli/src/cli.ts run financials --input query.json
bun apps/cli/src/cli.ts openapi --server https://your-host.example > openapi.json
bun apps/cli/src/cli.ts mcp-stdio
```

Aliases are `filings`, `financials`, `8k` and `lei`. Exit codes: `0` pass, `1` fail or partial, `2` error.

With Docker:

```bash
docker build -t edgarpulse-mcp . && docker run --rm -i edgarpulse-mcp
```

## HTTP routes

The Worker and the Actor expose the same surface:

- `POST /mcp`: Streamable HTTP MCP (`2025-03-26`), batches up to 10. `GET /mcp` returns `405`.
- `POST /v1/{tool}`: REST
- `GET /openapi.json`: OpenAPI 3.0.2, ready to import into RapidAPI (also committed as [`openapi.json`](openapi.json))
- `GET /.well-known/mcp.json`, `GET /health`

## Cloudflare Worker

Deploy with `wrangler deploy --config apps/worker/wrangler.toml`. Use a paid Workers plan: large `companyfacts` documents exceed the free plan's CPU limit.

| Variable | Purpose |
|---|---|
| `EDGARPULSE_PAYMENT_MODE` | `hybrid` (default), `api_key`, `x402` or `disabled` |
| `EDGARPULSE_API_KEYS_SHA256` | Comma-separated SHA-256 digests of accepted keys (`X-RapidAPI-Proxy-Secret`, `X-API-Key` or `Authorization: Bearer`) |
| `EDGARPULSE_X402_PAY_TO` | Recipient address |
| `EDGARPULSE_X402_FACILITATOR_URL` | x402 v2 facilitator |
| `EDGARPULSE_X402_NETWORK`, `EDGARPULSE_X402_ASSET` | Default to USDC on Base |

With no secrets set, every tool call returns `402`. x402 payments are verified before the tool runs and settled only after it succeeds; if settlement is not confirmed, no data is returned.

For RapidAPI, add the digest of the listing's proxy secret to `EDGARPULSE_API_KEYS_SHA256`; RapidAPI sends it as `X-RapidAPI-Proxy-Secret`. A private key sent as `X-API-Key` works too. A consumer's own `Authorization` header does not override either.

## Apify Actor

`apps/apify-actor` supports Standby and single-run mode. It calls `Actor.charge` once after a tool succeeds and returns `402` without data if the charge is not confirmed.

Before publishing, enable pay-per-event pricing with exactly the four events in `pay_per_event.json`. Without it every call returns `402`, and a misspelled event name is not billed by the platform.

## Upstream behaviour

- Only the three official hosts can be reached, over HTTPS, with redirects refused. No input is ever used as a URL.
- Requests identify themselves with a descriptive `User-Agent`, as SEC fair access requires. If you run your own deployment, change the contact in `packages/core/src/upstream.ts` to your own.
- SEC requests are spaced to stay under 10 per second per process. `429` and `503` are retried twice.
- Responses are capped at 24 MiB while streaming.
- The ticker index is cached in memory for six hours.

## Layout

- `packages/core`: tools, upstream guard, receipts, MCP handler and OpenAPI builder, using Web-standard APIs only
- `apps/worker`: Cloudflare Worker and payment gate
- `apps/apify-actor`: Apify wrapper and Dockerfile
- `apps/cli`: CLI and stdio MCP
- `test`: fixtures and tests

## License

MIT. Copyright (c) 2026 Vj Mabansag.
