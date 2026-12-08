import { InvalidInputError, OperationalFetchError, type ToolExecutionOptions, type UpstreamSource } from "./types.ts";
import { fetchUpstreamJson, isRecord, textList, textOrNull } from "./upstream.ts";

export const TICKER_INDEX_URL = "https://www.sec.gov/files/company_tickers.json";
const TICKER_TTL_MS = 6 * 60 * 60 * 1000;

interface TickerIndex {
  expiresAt: number;
  ciks: Map<string, string>;
  source: UpstreamSource;
}

// Caches resolved data, never a pending promise: Workers forbid sharing I/O across requests.
let tickerIndex: TickerIndex | null = null;

export function clearTickerCache(): void {
  tickerIndex = null;
}

export function padCik(cik: string | number): string {
  return String(cik).padStart(10, "0");
}

export function parseCompanyIdentifier(raw: string): { cik: string } | { ticker: string } {
  const value = raw.trim().toUpperCase();
  const cikMatch = /^(?:CIK)?(\d{1,10})$/.exec(value);
  if (cikMatch) {
    if (Number(cikMatch[1]) === 0) {
      throw new InvalidInputError("CIK must be greater than zero");
    }
    return { cik: padCik(cikMatch[1]!) };
  }
  if (/^[A-Z][A-Z0-9]{0,9}([.-][A-Z0-9]{1,4})?$/.test(value)) {
    return { ticker: value.replace(".", "-") };
  }
  throw new InvalidInputError("ticker_or_cik must be a stock ticker (e.g. AAPL) or a CIK of up to 10 digits");
}

async function loadTickerIndex(options: ToolExecutionOptions): Promise<TickerIndex> {
  if (tickerIndex && tickerIndex.expiresAt > Date.now()) {
    return tickerIndex;
  }
  const result = await fetchUpstreamJson(TICKER_INDEX_URL, options);
  const ciks = new Map<string, string>();
  if (isRecord(result.json)) {
    for (const entry of Object.values(result.json)) {
      if (isRecord(entry) && typeof entry["ticker"] === "string" && Number.isInteger(entry["cik_str"])) {
        ciks.set(entry["ticker"].toUpperCase(), padCik(entry["cik_str"] as number));
      }
    }
  }
  if (ciks.size === 0) {
    throw new OperationalFetchError("SEC ticker index was unavailable or had an unexpected shape");
  }
  tickerIndex = { expiresAt: Date.now() + TICKER_TTL_MS, ciks, source: result.source };
  return tickerIndex;
}

export async function resolveCik(
  identifier: string,
  options: ToolExecutionOptions,
  sources: UpstreamSource[],
): Promise<string> {
  const parsed = parseCompanyIdentifier(identifier);
  if ("cik" in parsed) {
    return parsed.cik;
  }
  const index = await loadTickerIndex(options);
  sources.push(index.source);
  const cik = index.ciks.get(parsed.ticker);
  if (!cik) {
    throw new InvalidInputError(`Ticker '${parsed.ticker}' is not in the SEC ticker index`, "TICKER_NOT_FOUND");
  }
  return cik;
}

export interface CompanyProfile {
  cik: string;
  name: string;
  entity_type: string | null;
  sic: string | null;
  sic_description: string | null;
  tickers: string[];
  exchanges: string[];
  fiscal_year_end: string | null;
  state_of_incorporation: string | null;
  filer_category: string | null;
}

export interface FilingRecord {
  form: string;
  accession_number: string;
  filing_date: string;
  report_date: string | null;
  acceptance_datetime: string | null;
  items: string[];
  primary_document_url: string | null;
  filing_index_url: string | null;
  is_xbrl: boolean;
}

export interface Submissions {
  company: CompanyProfile;
  filings: FilingRecord[];
  oldest_recent_filing_date: string | null;
  older_history_files: number;
}

export function filingUrls(
  cik: string,
  accession: string,
  primaryDocument: string | null,
): Pick<FilingRecord, "filing_index_url" | "primary_document_url"> {
  if (!/^\d{10}-\d{2}-\d{6}$/.test(accession)) {
    return { filing_index_url: null, primary_document_url: null };
  }
  const folder = `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession.replaceAll("-", "")}`;
  const segments = primaryDocument?.split("/") ?? [];
  const safeDocument = segments.length > 0 && segments.every((part) => part !== "" && part !== "." && part !== "..");
  return {
    filing_index_url: `${folder}/${accession}-index.htm`,
    primary_document_url: safeDocument ? `${folder}/${segments.map(encodeURIComponent).join("/")}` : null,
  };
}

export async function fetchSubmissions(
  cik: string,
  options: ToolExecutionOptions,
  sources: UpstreamSource[],
): Promise<Submissions> {
  const result = await fetchUpstreamJson(`https://data.sec.gov/submissions/CIK${cik}.json`, options);
  sources.push(result.source);
  if (!result.found) {
    throw new InvalidInputError(`SEC has no filer with CIK ${cik}`, "COMPANY_NOT_FOUND");
  }

  const root = result.json;
  const filingsNode = isRecord(root) && isRecord(root["filings"]) ? root["filings"] : null;
  const recent = filingsNode && isRecord(filingsNode["recent"]) ? filingsNode["recent"] : null;
  const accessions = recent?.["accessionNumber"];
  const forms = recent?.["form"];
  const dates = recent?.["filingDate"];
  if (
    !isRecord(root) ||
    !recent ||
    !Array.isArray(accessions) ||
    !Array.isArray(forms) ||
    !Array.isArray(dates) ||
    forms.length !== accessions.length ||
    dates.length !== accessions.length
  ) {
    throw new OperationalFetchError("SEC submissions response had an unexpected shape");
  }

  const cell = (column: string, row: number): unknown => {
    const values = recent[column];
    return Array.isArray(values) ? values[row] : undefined;
  };

  const filings: FilingRecord[] = accessions.map((rawAccession, row) => {
    const accession = String(rawAccession);
    return {
      form: String(forms[row]),
      accession_number: accession,
      filing_date: String(dates[row]),
      report_date: textOrNull(cell("reportDate", row)),
      acceptance_datetime: textOrNull(cell("acceptanceDateTime", row)),
      items: String(cell("items", row) ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
      is_xbrl: cell("isXBRL", row) === 1,
      ...filingUrls(cik, accession, textOrNull(cell("primaryDocument", row))),
    };
  });
  filings.sort(
    (a, b) => b.filing_date.localeCompare(a.filing_date) || b.accession_number.localeCompare(a.accession_number),
  );

  return {
    company: {
      cik,
      name: textOrNull(root["name"]) ?? "",
      entity_type: textOrNull(root["entityType"]),
      sic: textOrNull(root["sic"]),
      sic_description: textOrNull(root["sicDescription"]),
      tickers: textList(root["tickers"]),
      exchanges: textList(root["exchanges"]),
      fiscal_year_end: textOrNull(root["fiscalYearEnd"]),
      state_of_incorporation: textOrNull(root["stateOfIncorporation"]),
      filer_category: textOrNull(root["category"]),
    },
    filings,
    oldest_recent_filing_date: filings.at(-1)?.filing_date ?? null,
    older_history_files: Array.isArray(filingsNode!["files"]) ? (filingsNode!["files"] as unknown[]).length : 0,
  };
}
