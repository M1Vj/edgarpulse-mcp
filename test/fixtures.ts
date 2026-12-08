import { clearTickerCache, resetUpstreamThrottle, type FetchLike } from "../packages/core/src/index.ts";

export const FIXED_TIME = "2024-09-01T00:00:00Z";
export const CIK = "0000123456";

export function resetState(): void {
  clearTickerCache();
  resetUpstreamThrottle();
}

export const noSleep = async () => {};

export function makeLei(base18: string): string {
  let remainder = 0;
  for (const char of `${base18}00`) {
    const value = parseInt(char, 36);
    remainder = (remainder * (value > 9 ? 100 : 10) + value) % 97;
  }
  return `${base18}${String(98 - remainder).padStart(2, "0")}`;
}

export const LEI_CHILD = makeLei("529900TESTCHILD001");
export const LEI_PARENT = makeLei("529900TESTPARENT01");
export const LEI_UNKNOWN = makeLei("529900TESTMISSING1");

export const TICKERS = {
  "0": { cik_str: 123456, ticker: "TEST", title: "Test Corp" },
  "1": { cik_str: 1067983, ticker: "BRK-B", title: "Berkshire Hathaway" },
};

const filingRows = [
  ["0000123456-24-000010", "2024-08-20", "2024-08-19", "8-K", "1.05,9.01", "cyber.htm"],
  ["0000123456-24-000009", "2024-08-05", "2024-08-01", "4", "", "xslF345X05/form4.xml"],
  ["0000123456-24-000008", "2024-07-30", "2024-06-30", "10-Q", "", "q2.htm"],
  ["0000123456-24-000007", "2024-06-10", "2024-06-07", "8-K/A", "4.02", "restate.htm"],
  ["0000123456-24-000006", "2024-05-15", "2024-05-14", "8-K", "5.02,8.01", "officer.htm"],
  ["0000123456-24-000002", "2024-05-01", "2024-03-31", "10-Q", "", "q1.htm"],
  ["0000123456-24-000001", "2024-02-15", "2023-12-31", "10-K", "", "annual.htm"],
  ["0000123456-24-000000", "2024-02-14", "2024-02-14", "8-K", "2.02,99", ""],
];

export function submissions(olderFiles: Array<{ name: string }> = []) {
  const column = (index: number) => filingRows.map((row) => row[index]);
  return {
    cik: CIK,
    entityType: "operating",
    sic: "3571",
    sicDescription: "Electronic Computers",
    name: "Test Corp",
    tickers: ["TEST"],
    exchanges: ["Nasdaq"],
    fiscalYearEnd: "1231",
    stateOfIncorporation: "DE",
    category: "Large accelerated filer",
    filings: {
      recent: {
        accessionNumber: column(0),
        filingDate: column(1),
        reportDate: column(2),
        form: column(3),
        items: column(4),
        primaryDocument: column(5),
        acceptanceDateTime: filingRows.map((row) => `${row[1]}T16:30:00.000Z`),
        isXBRL: filingRows.map((row) => (row[3]!.startsWith("10-") ? 1 : 0)),
      },
      files: olderFiles,
    },
  };
}

interface Filing {
  accn: string;
  fy: number;
  fp: string;
  form: string;
  filed: string;
}

const K22: Filing = { accn: "0000123456-23-000001", fy: 2022, fp: "FY", form: "10-K", filed: "2023-02-15" };
const K23: Filing = { accn: "0000123456-24-000001", fy: 2023, fp: "FY", form: "10-K", filed: "2024-02-15" };
const Q1: Filing = { accn: "0000123456-24-000002", fy: 2024, fp: "Q1", form: "10-Q", filed: "2024-05-01" };
const Q2: Filing = { accn: "0000123456-24-000008", fy: 2024, fp: "Q2", form: "10-Q", filed: "2024-07-30" };

const duration = (filing: Filing, start: string, end: string, val: number) => ({ ...filing, start, end, val });
const instant = (filing: Filing, end: string, val: number) => ({ ...filing, end, val });
const year = (filing: Filing, fiscalYear: number, val: number) =>
  duration(filing, `${fiscalYear}-01-01`, `${fiscalYear}-12-31`, val);

export const COMPANY_FACTS = {
  cik: 123456,
  entityName: "Test Corp",
  facts: {
    dei: {
      EntityCommonStockSharesOutstanding: {
        units: { shares: [instant(K23, "2024-02-01", 101), instant(Q1, "2024-04-20", 102)] },
      },
    },
    "us-gaap": {
      RevenueFromContractWithCustomerExcludingAssessedTax: {
        units: {
          USD: [
            year(K22, 2022, 990),
            year(K23, 2022, 1000),
            year(K23, 2023, 1200),
            duration(K23, "2023-10-01", "2023-12-31", 340),
            duration(Q1, "2023-01-01", "2023-03-31", 280),
            duration(Q1, "2024-01-01", "2024-03-31", 320),
            duration(Q2, "2024-04-01", "2024-06-30", 330),
            duration(Q2, "2024-01-01", "2024-06-30", 650),
            duration(Q2, "2023-07-01", "2024-06-30", 1290),
          ],
        },
      },
      SalesRevenueNet: { units: { USD: [year(K22, 2021, 900), year(K22, 2022, 111)] } },
      NetIncomeLoss: {
        units: {
          USD: [
            year(K23, 2022, 100),
            year(K23, 2023, 120),
            { ...year(K23, 2023, 100), accn: "0000123456-24-000099", form: "DEF 14A", filed: "2024-04-06" },
          ],
        },
      },
      OperatingIncomeLoss: { units: { USD: [year(K23, 2023, 150)] } },
      EarningsPerShareDiluted: { units: { "USD/shares": [year(K23, 2023, 1.19)] } },
      Assets: {
        units: {
          USD: [
            instant(K22, "2022-12-31", 4500),
            instant(K23, "2022-12-31", 4500),
            instant(K23, "2023-12-31", 5000),
            instant(Q1, "2023-12-31", 5000),
            instant(Q1, "2024-03-31", 5100),
          ],
        },
      },
      CashAndCashEquivalentsAtCarryingValue: { units: { USD: [instant(K23, "2023-12-31", 700)] } },
      LongTermDebtNoncurrent: { units: { USD: [instant(K23, "2023-12-31", 800)] } },
      LongTermDebt: { units: { USD: [instant(K23, "2023-12-31", 950)] } },
      CommonStockSharesOutstanding: { units: { shares: [instant(K23, "2023-12-31", 100)] } },
    },
  },
};

export function leiResource(
  lei: string,
  overrides: {
    name?: string;
    status?: string;
    entityStatus?: string;
    nextRenewalDate?: string;
    successors?: Array<{ lei: string | null; name: string | null }>;
    parents?: "reported" | "exception" | "none";
  } = {},
) {
  const base = `https://api.gleif.org/api/v1/lei-records/${lei}`;
  const parents = overrides.parents ?? "none";
  const relationship = (level: string) =>
    parents === "none"
      ? undefined
      : {
          links:
            parents === "reported"
              ? { "lei-record": `${base}/${level}-parent` }
              : { "reporting-exception": `${base}/${level}-parent-reporting-exception` },
        };
  return {
    type: "lei-records",
    id: lei,
    attributes: {
      lei,
      entity: {
        legalName: { name: overrides.name ?? "Test Corp" },
        legalAddress: { addressLines: ["1 Legal Way"], city: "Dover", region: "US-DE", country: "US", postalCode: "19901" },
        headquartersAddress: { addressLines: ["2 HQ Road"], city: "Austin", region: "US-TX", country: "US", postalCode: "73301" },
        jurisdiction: "US-DE",
        category: "GENERAL",
        registeredAs: "123",
        status: overrides.entityStatus ?? "ACTIVE",
        successorEntities: overrides.successors ?? [],
      },
      registration: {
        status: overrides.status ?? "ISSUED",
        initialRegistrationDate: "2015-01-01T00:00:00Z",
        lastUpdateDate: "2024-01-01T00:00:00Z",
        nextRenewalDate: overrides.nextRenewalDate ?? "2025-01-01T00:00:00Z",
        corroborationLevel: "FULLY_CORROBORATED",
      },
    },
    relationships: { "direct-parent": relationship("direct"), "ultimate-parent": relationship("ultimate") },
  };
}

export function jsonOk(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export type Route = (url: string) => Response | Promise<Response> | undefined;

export function mockFetch(override?: Route) {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    requests.push({ url, init });
    const custom = await override?.(url);
    if (custom) return custom;
    if (url === "https://www.sec.gov/files/company_tickers.json") return jsonOk(TICKERS);
    if (url === `https://data.sec.gov/submissions/CIK${CIK}.json`) return jsonOk(submissions());
    if (url === `https://data.sec.gov/api/xbrl/companyfacts/CIK${CIK}.json`) return jsonOk(COMPANY_FACTS);
    if (url === `https://api.gleif.org/api/v1/lei-records/${LEI_CHILD}`) {
      return jsonOk({ data: leiResource(LEI_CHILD) });
    }
    return new Response("<html>Not Found</html>", { status: 404 });
  };
  return { fetchImpl, requests, options: { fetchImpl, sleep: noSleep } };
}
