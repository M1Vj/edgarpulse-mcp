import { beforeEach, describe, expect, test } from "bun:test";
import {
  runTool,
  verifyReceiptHash,
  type CompanyFilingsData,
  type EdgarPulseReceiptV1,
  type EightKData,
  type LeiEntityData,
  type XbrlFinancialsData,
} from "../packages/core/src/index.ts";
import {
  CIK,
  COMPANY_FACTS,
  FIXED_TIME,
  LEI_CHILD,
  LEI_PARENT,
  LEI_UNKNOWN,
  jsonOk,
  leiResource,
  mockFetch,
  resetState,
  submissions,
} from "./fixtures.ts";

beforeEach(resetState);

describe("lookup_company_filings", () => {
  test("resolves a ticker, filters forms, builds EDGAR URLs and hashes the receipt", async () => {
    const mock = mockFetch();
    const receipt = (await runTool(
      "lookup_company_filings",
      { ticker_or_cik: "test", form_types: ["10-K", "4"], limit: 5, timestamp_utc: FIXED_TIME },
      mock.options,
    )) as EdgarPulseReceiptV1<CompanyFilingsData>;

    expect(receipt.schema_version).toBe("edgarpulse_receipt_v1");
    expect(receipt.status).toBe("pass");
    expect(receipt.data.company).toMatchObject({
      cik: CIK,
      name: "Test Corp",
      sic: "3571",
      exchanges: ["Nasdaq"],
      fiscal_year_end: "1231",
    });
    expect(receipt.data.filings.map((filing) => filing.form)).toEqual(["4", "10-K"]);
    expect(receipt.data.filings[0]!.primary_document_url).toBe(
      "https://www.sec.gov/Archives/edgar/data/123456/000012345624000009/xslF345X05/form4.xml",
    );
    expect(receipt.data.filings[1]!.filing_index_url).toBe(
      "https://www.sec.gov/Archives/edgar/data/123456/000012345624000001/0000123456-24-000001-index.htm",
    );
    expect(receipt.sources.map((source) => source.url)).toEqual([
      `https://data.sec.gov/submissions/CIK${CIK}.json`,
      "https://www.sec.gov/files/company_tickers.json",
    ]);
    expect(receipt.sources.every((source) => /^[a-f0-9]{64}$/.test(source.sha256!))).toBe(true);
    expect(receipt.not_tested.length).toBeGreaterThan(0);
    expect(await verifyReceiptHash(receipt)).toBe(true);
    expect(await verifyReceiptHash({ ...receipt, summary: "tampered" })).toBe(false);

    for (const request of mock.requests) {
      expect((request.init!.headers as Record<string, string>)["User-Agent"]).toBe(
        "EdgarPulse contact@m1vj.com",
      );
      expect(request.init!.redirect).toBe("manual");
    }
  });

  test("caches the ticker index and stays deterministic across cached and cold runs", async () => {
    const mock = mockFetch();
    const args = { ticker_or_cik: "TEST", timestamp_utc: FIXED_TIME };
    const first = await runTool("lookup_company_filings", args, mock.options);
    const second = await runTool("lookup_company_filings", args, mock.options);
    expect(second.receipt_sha256).toBe(first.receipt_sha256);
    expect(mock.requests.filter((request) => request.url.includes("company_tickers"))).toHaveLength(1);
  });

  test("pads numeric CIKs and skips the ticker index", async () => {
    const mock = mockFetch();
    await runTool("lookup_company_filings", { ticker_or_cik: "CIK123456" }, mock.options);
    expect(mock.requests.map((request) => request.url)).toEqual([`https://data.sec.gov/submissions/CIK${CIK}.json`]);
  });

  test("reports partial when older history exists and the limit was not filled", async () => {
    const mock = mockFetch((url) =>
      url.includes("/submissions/") ? jsonOk(submissions([{ name: "older.json" }])) : undefined,
    );
    const receipt = await runTool("lookup_company_filings", { ticker_or_cik: "TEST", limit: 50 }, mock.options);
    expect(receipt.status).toBe("partial");
    expect(receipt.findings.map((finding) => finding.id)).toContain("OLDER_HISTORY_NOT_SEARCHED");
  });

  test("maps dotted share classes and rejects unknown tickers and CIKs", async () => {
    const mock = mockFetch();
    await expect(runTool("lookup_company_filings", { ticker_or_cik: "brk.b" }, mock.options)).rejects.toMatchObject({
      code: "COMPANY_NOT_FOUND",
      statusCode: 400,
    });
    expect(mock.requests.at(-1)!.url).toBe("https://data.sec.gov/submissions/CIK0001067983.json");
    await expect(runTool("lookup_company_filings", { ticker_or_cik: "NOPE" }, mock.options)).rejects.toMatchObject({
      code: "TICKER_NOT_FOUND",
      statusCode: 400,
    });
  });

  test("rejects invalid arguments before any network request", async () => {
    const mock = mockFetch();
    const invalid: unknown[] = [
      null,
      {},
      { ticker_or_cik: "" },
      { ticker_or_cik: "../etc/passwd" },
      { ticker_or_cik: "https://evil.example" },
      { ticker_or_cik: "0" },
      { ticker_or_cik: "12345678901" },
      { ticker_or_cik: "TEST", limit: 0 },
      { ticker_or_cik: "TEST", limit: 101 },
      { ticker_or_cik: "TEST", form_types: [] },
      { ticker_or_cik: "TEST", url: "https://evil.example" },
      { ticker_or_cik: "TEST", timestamp_utc: "yesterday" },
    ];
    for (const args of invalid) {
      await expect(runTool("lookup_company_filings", args, mock.options)).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(mock.requests).toEqual([]);
  });

  test("treats an unexpected submissions shape as an unbilled upstream error", async () => {
    const mock = mockFetch((url) => (url.includes("/submissions/") ? jsonOk({ name: "x" }) : undefined));
    await expect(runTool("lookup_company_filings", { ticker_or_cik: "TEST" }, mock.options)).rejects.toMatchObject({
      statusCode: 502,
    });
  });
});

describe("extract_xbrl_financials", () => {
  async function extract(args: Record<string, unknown> = {}) {
    return (await runTool(
      "extract_xbrl_financials",
      { ticker_or_cik: "TEST", timestamp_utc: FIXED_TIME, ...args },
      mockFetch().options,
    )) as EdgarPulseReceiptV1<XbrlFinancialsData>;
  }

  test("labels comparatives by their own period, keeps revisions and falls back tags per period", async () => {
    const receipt = await extract();
    const revenue = receipt.data.metrics.revenue!;
    expect(revenue.annual.map((point) => [point.fiscal_year, point.value, point.tag.split(":")[1]])).toEqual([
      [2023, 1200, "RevenueFromContractWithCustomerExcludingAssessedTax"],
      [2022, 1000, "RevenueFromContractWithCustomerExcludingAssessedTax"],
      [2021, 900, "SalesRevenueNet"],
    ]);
    expect(revenue.annual[1]).toMatchObject({
      restated: true,
      originally_reported: { value: 990, accession_number: "0000123456-23-000001", filed: "2023-02-15" },
      accession_number: "0000123456-24-000001",
      filed: "2024-02-15",
      unit: "USD",
      period_start: "2022-01-01",
      period_end: "2022-12-31",
    });
    expect(receipt.findings.map((finding) => finding.id)).toContain("VALUES_REVISED:revenue");
  });

  test("excludes year-to-date and trailing-twelve-month spans and marks discrete Q4", async () => {
    const revenue = (await extract()).data.metrics.revenue!;
    expect(revenue.quarterly.map((point) => [point.fiscal_year, point.fiscal_period, point.value])).toEqual([
      [2024, "Q2", 330],
      [2024, "Q1", 320],
      [2023, "Q4", 340],
      [2023, "Q1", 280],
    ]);
    expect(revenue.annual.map((point) => point.value)).not.toContain(1290);
  });

  test("splits balance-sheet instants, prefers noncurrent debt and de-duplicates share counts", async () => {
    const metrics = (await extract()).data.metrics;
    expect(metrics.total_assets!.annual.map((point) => [point.fiscal_year, point.value])).toEqual([
      [2023, 5000],
      [2022, 4500],
    ]);
    expect(metrics.total_assets!.quarterly.map((point) => [point.fiscal_period, point.value])).toEqual([["Q1", 5100]]);
    expect(metrics.long_term_debt!.annual.map((point) => point.value)).toEqual([800]);
    expect(metrics.shares_outstanding!.annual.map((point) => point.value)).toEqual([100]);
    expect(metrics.shares_outstanding!.quarterly.map((point) => [point.tag, point.value])).toEqual([
      ["dei:EntityCommonStockSharesOutstanding", 102],
    ]);
    expect(metrics.eps_diluted!.unit).toBe("USD/shares");
    expect(metrics.eps_diluted!.annual[0]!.value).toBe(1.19);
  });

  test("reports missing metrics as partial and honors metrics, years and quarters", async () => {
    const full = await extract();
    expect(full.status).toBe("partial");
    expect(full.findings.map((finding) => finding.id)).toContain("METRIC_NOT_REPORTED:total_liabilities");

    const narrow = await extract({ metrics: ["revenue"], years: 1, quarters: 0 });
    expect(narrow.status).toBe("pass");
    expect(Object.keys(narrow.data.metrics)).toEqual(["revenue"]);
    expect(narrow.data.metrics.revenue!.annual).toHaveLength(1);
    expect(narrow.data.metrics.revenue!.quarterly).toEqual([]);
    expect(await verifyReceiptHash(narrow)).toBe(true);
  });

  test("labels values identically whichever metrics are requested", async () => {
    const all = await extract();
    const only = await extract({ metrics: ["total_assets"] });
    expect(only.data.metrics.total_assets).toEqual(all.data.metrics.total_assets);
  });

  test("ignores rounded proxy-statement figures filed after the 10-K", async () => {
    const netIncome = (await extract({ metrics: ["net_income"] })).data.metrics.net_income!;
    expect(netIncome.annual[0]).toMatchObject({ value: 120, form: "10-K", restated: false });
  });

  test("merges one period dated a day apart across filings", async () => {
    const facts = structuredClone(COMPANY_FACTS);
    const filing = { fy: 2023, fp: "FY", form: "10-K", filed: "2024-02-15", accn: "0000123456-24-000001" };
    facts.facts["us-gaap"].CommonStockSharesOutstanding.units.shares = [
      { ...filing, end: "2023-12-30", val: 100 },
      { ...filing, fy: 2024, fp: "Q1", form: "10-Q", filed: "2024-05-01", accn: "0000123456-24-000002", end: "2023-12-31", val: 300 },
    ];
    const mock = mockFetch((url) => (url.includes("companyfacts") ? jsonOk(facts) : undefined));
    const receipt = (await runTool(
      "extract_xbrl_financials",
      { ticker_or_cik: "TEST", metrics: ["shares_outstanding"] },
      mock.options,
    )) as EdgarPulseReceiptV1<XbrlFinancialsData>;
    const annual = receipt.data.metrics.shares_outstanding!.annual;
    expect(annual).toHaveLength(1);
    expect(annual[0]).toMatchObject({ fiscal_year: 2023, value: 300, restated: true });
    expect(annual[0]!.originally_reported!.value).toBe(100);
  });

  test("flags a metric whose tags stopped while the filer kept reporting", async () => {
    const facts = structuredClone(COMPANY_FACTS);
    facts.facts["us-gaap"].OperatingIncomeLoss.units.USD = [
      { accn: "0000123456-20-000001", fy: 2019, fp: "FY", form: "10-K", filed: "2020-02-15", start: "2019-01-01", end: "2019-12-31", val: 5 },
    ];
    const mock = mockFetch((url) => (url.includes("companyfacts") ? jsonOk(facts) : undefined));
    const receipt = await runTool(
      "extract_xbrl_financials",
      { ticker_or_cik: "TEST", metrics: ["operating_income"], timestamp_utc: FIXED_TIME },
      mock.options,
    );
    expect(receipt.status).toBe("partial");
    expect(receipt.findings.map((finding) => finding.id)).toContain("STALE_METRIC:operating_income");
  });

  test("flags stale annual data", async () => {
    const receipt = await extract({ metrics: ["revenue"], timestamp_utc: "2027-01-01T00:00:00Z" });
    expect(receipt.findings.map((finding) => finding.id)).toContain("STALE_ANNUAL_DATA");
  });

  test("raises unbilled NO_XBRL_DATA when facts are absent or empty", async () => {
    for (const response of [
      () => new Response("missing", { status: 404 }),
      () => jsonOk({ entityName: "Foreign Co", facts: { "ifrs-full": {} } }),
    ]) {
      resetState();
      const mock = mockFetch((url) => (url.includes("companyfacts") ? response() : undefined));
      await expect(runTool("extract_xbrl_financials", { ticker_or_cik: "TEST" }, mock.options)).rejects.toMatchObject({
        code: "NO_XBRL_DATA",
        statusCode: 400,
      });
    }
  });

  test("rejects unknown metrics", async () => {
    await expect(
      runTool("extract_xbrl_financials", { ticker_or_cik: "TEST", metrics: ["ebitda"] }, mockFetch().options),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe("screen_recent_8k_events", () => {
  async function screen(args: Record<string, unknown> = {}, route?: Parameters<typeof mockFetch>[0]) {
    return (await runTool(
      "screen_recent_8k_events",
      { ticker_or_cik: "TEST", timestamp_utc: FIXED_TIME, ...args },
      mockFetch(route).options,
    )) as EdgarPulseReceiptV1<EightKData>;
  }

  test("maps Item codes to titled flags with risk levels, including amendments", async () => {
    const receipt = await screen();
    expect(receipt.status).toBe("pass");
    expect(receipt.data.events.map((event) => event.form)).toEqual(["8-K", "8-K/A", "8-K", "8-K"]);
    expect(receipt.data.risk_flags).toEqual([
      "cybersecurity_incident",
      "director_or_officer_change",
      "non_reliance_restatement",
    ]);
    expect(receipt.data.events[0]!.items[0]).toEqual({
      code: "1.05",
      title: "Material Cybersecurity Incidents",
      flag: "cybersecurity_incident",
      risk: "high",
    });
    expect(receipt.data.events[3]!.items.map((entry) => entry.flag)).toEqual(["earnings_results", "unrecognized_item"]);
    expect(receipt.data.item_counts["9.01"]).toBe(1);
    expect(receipt.findings.filter((finding) => finding.severity === "warning")).toHaveLength(2);
    expect(await verifyReceiptHash(receipt)).toBe(true);
  });

  test("applies since and marks truncation and short history as partial", async () => {
    const since = await screen({ since: "2024-06-01" });
    expect(since.data.events).toHaveLength(2);
    expect(since.status).toBe("pass");

    const truncated = await screen({ since: "2024-01-01", limit: 1 });
    expect(truncated.status).toBe("partial");
    expect(truncated.findings.map((finding) => finding.id)).toContain("RESULTS_TRUNCATED");

    resetState();
    const short = await screen({ since: "2001-01-01" }, (url) =>
      url.includes("/submissions/") ? jsonOk(submissions([{ name: "older.json" }])) : undefined,
    );
    expect(short.status).toBe("partial");
    expect(short.findings.map((finding) => finding.id)).toContain("OLDER_HISTORY_NOT_SEARCHED");
  });

  test("rejects impossible dates", async () => {
    for (const since of ["2024-02-30", "2024-13-01", "06/01/2024"]) {
      await expect(screen({ since })).rejects.toMatchObject({ statusCode: 400 });
    }
  });
});

describe("verify_lei_entity", () => {
  async function verify(args: Record<string, unknown>, route?: Parameters<typeof mockFetch>[0]) {
    const mock = mockFetch(route);
    const receipt = (await runTool(
      "verify_lei_entity",
      { timestamp_utc: FIXED_TIME, ...args },
      mock.options,
    )) as EdgarPulseReceiptV1<LeiEntityData>;
    return { receipt, mock };
  }

  const single = (resource: unknown) => (url: string) =>
    url === `https://api.gleif.org/api/v1/lei-records/${LEI_CHILD}` ? jsonOk({ data: resource }) : undefined;

  test("passes an ISSUED LEI and resolves reported parents", async () => {
    const { receipt } = await verify({ lei: LEI_CHILD.toLowerCase() }, (url) => {
      if (url.endsWith("-parent")) return jsonOk({ data: leiResource(LEI_PARENT, { name: "Parent Holdings" }) });
      return single(leiResource(LEI_CHILD, { parents: "reported" }))(url);
    });
    expect(receipt.status).toBe("pass");
    expect(receipt.data.record).toMatchObject({
      registration_status: "ISSUED",
      jurisdiction: "US-DE",
      next_renewal_date: "2025-01-01T00:00:00Z",
    });
    expect(receipt.data.record!.headquarters_address!.city).toBe("Austin");
    expect(receipt.data.direct_parent).toMatchObject({
      relationship: "reported",
      lei: LEI_PARENT,
      legal_name: "Parent Holdings",
    });
    expect(receipt.data.ultimate_parent!.link).toBe(
      `https://api.gleif.org/api/v1/lei-records/${LEI_CHILD}/ultimate-parent`,
    );
    expect(receipt.sources).toHaveLength(3);
    expect(await verifyReceiptHash(receipt)).toBe(true);
  });

  test("reports parent reporting exceptions", async () => {
    const { receipt } = await verify({ lei: LEI_CHILD }, (url) => {
      if (url.endsWith("reporting-exception")) return jsonOk({ data: { attributes: { reason: "NATURAL_PERSONS" } } });
      return single(leiResource(LEI_CHILD, { parents: "exception" }))(url);
    });
    expect(receipt.data.direct_parent).toMatchObject({
      relationship: "exception",
      exception_reason: "NATURAL_PERSONS",
    });
  });

  test("fails LAPSED, MERGED and inactive entities; warns on overdue renewal", async () => {
    for (const status of ["LAPSED", "MERGED"]) {
      const { receipt } = await verify({ lei: LEI_CHILD }, single(leiResource(LEI_CHILD, { status })));
      expect(receipt.status).toBe("fail");
      expect(receipt.findings.map((finding) => finding.id)).toContain(`LEI_${status}`);
    }
    const inactive = await verify(
      { lei: LEI_CHILD },
      single(leiResource(LEI_CHILD, { entityStatus: "INACTIVE", successors: [{ lei: LEI_PARENT, name: "Next" }] })),
    );
    expect(inactive.receipt.findings.map((finding) => finding.id)).toEqual([
      "ENTITY_NOT_ACTIVE",
      "SUCCESSOR_ENTITY_REPORTED",
    ]);
    const overdue = await verify(
      { lei: LEI_CHILD },
      single(leiResource(LEI_CHILD, { nextRenewalDate: "2024-01-01T00:00:00Z" })),
    );
    expect(overdue.receipt.status).toBe("pass");
    expect(overdue.receipt.findings.map((finding) => finding.id)).toEqual(["LEI_RENEWAL_OVERDUE"]);
  });

  test("returns a fail receipt for an unregistered LEI", async () => {
    const { receipt } = await verify({ lei: LEI_UNKNOWN });
    expect(receipt.status).toBe("fail");
    expect(receipt.data.found).toBe(false);
    expect(receipt.findings.map((finding) => finding.id)).toEqual(["LEI_NOT_FOUND"]);
    expect(receipt.sources[0]).toMatchObject({ http_status: 404, sha256: null });
  });

  test("name search ranks exact matches and flags ambiguity", async () => {
    const search = (names: string[]) => (url: string) =>
      url.includes("lei-records?")
        ? jsonOk({
            meta: { pagination: { total: names.length } },
            data: names.map((name, index) => leiResource(index === 0 ? LEI_PARENT : LEI_CHILD, { name })),
          })
        : undefined;

    const exact = await verify(
      { legal_name: "Test Corp", jurisdiction: "us-de", limit: 1 },
      search(["Test Corp Holdings", "TEST CORP."]),
    );
    expect(exact.receipt.status).toBe("pass");
    expect(exact.receipt.data.record!.lei).toBe(LEI_CHILD);
    expect(exact.receipt.data.candidates).toHaveLength(1);
    expect(exact.receipt.data.total_matches).toBe(2);
    const url = new URL(exact.mock.requests[0]!.url);
    expect(url.hostname).toBe("api.gleif.org");
    expect(url.searchParams.get("filter[entity.legalName]")).toBe("Test Corp");
    expect(url.searchParams.get("filter[entity.jurisdiction]")).toBe("US-DE");

    const ambiguous = await verify({ legal_name: "Test Corp" }, search(["Test Corp", "Test Corp"]));
    expect(ambiguous.receipt.status).toBe("partial");
    expect(ambiguous.receipt.findings[0]!.id).toBe("AMBIGUOUS_NAME");

    const fuzzy = await verify({ legal_name: "Test Corp" }, search(["Test Corp Holdings"]));
    expect(fuzzy.receipt.status).toBe("partial");
    expect(fuzzy.receipt.data.record).toBeNull();

    const none = await verify({ legal_name: "Zzz" }, search([]));
    expect(none.receipt.status).toBe("fail");
    expect(none.receipt.findings[0]!.id).toBe("LEI_NO_NAME_MATCH");
  });

  test("keeps hostile legal names inside the query string", async () => {
    const { mock } = await verify({ legal_name: "x&filter[lei]=1#@evil.example/" }, (url) =>
      url.includes("lei-records?") ? jsonOk({ data: [] }) : undefined,
    );
    const url = new URL(mock.requests[0]!.url);
    expect(url.host).toBe("api.gleif.org");
    expect(url.searchParams.get("filter[entity.legalName]")).toBe("x&filter[lei]=1#@evil.example/");
    expect(url.searchParams.has("filter[lei]")).toBe(false);
  });

  test("strips commas that GLEIF would treat as alternatives", async () => {
    const { receipt, mock } = await verify({ legal_name: "Test, Inc." }, (url) =>
      url.includes("lei-records?")
        ? jsonOk({ data: [leiResource(LEI_CHILD, { name: "TEST, INC." })] })
        : undefined,
    );
    expect(new URL(mock.requests[0]!.url).searchParams.get("filter[entity.legalName]")).toBe("Test Inc.");
    expect(receipt.data.record!.lei).toBe(LEI_CHILD);
  });

  test("rejects bad checksums and conflicting arguments without network requests", async () => {
    const mock = mockFetch();
    const badChecksum = `${LEI_CHILD.slice(0, 18)}${LEI_CHILD.endsWith("11") ? "12" : "11"}`;
    for (const args of [
      { lei: badChecksum },
      { lei: "SHORT" },
      {},
      { lei: LEI_CHILD, legal_name: "x y" },
      { lei: LEI_CHILD, jurisdiction: "US" },
      { legal_name: "a" },
      { legal_name: "Test", jurisdiction: "Delaware" },
    ]) {
      await expect(runTool("verify_lei_entity", args, mock.options)).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(mock.requests).toEqual([]);
  });

  test("accepts a real published LEI checksum", async () => {
    const { mock } = await verify({ lei: "HWUPKR0MPOU8FGXBT394" });
    expect(mock.requests).toHaveLength(1);
  });
});
