export type EdgarPulseToolName =
  | "lookup_company_filings"
  | "extract_xbrl_financials"
  | "screen_recent_8k_events"
  | "verify_lei_entity";

export type FindingSeverity = "error" | "warning" | "info";

export type EdgarPulseStatus = "pass" | "fail" | "partial";

export interface EdgarPulseFinding {
  id: string;
  severity: FindingSeverity;
  locator: string;
  message: string;
}

export interface NotTestedItem {
  item: string;
  reason: string;
}

export interface UpstreamSource {
  url: string;
  http_status: number;
  sha256: string | null;
  bytes: number;
}

export interface EdgarPulseReceiptV1<TData = unknown> {
  schema_version: "edgarpulse_receipt_v1";
  tool: EdgarPulseToolName;
  timestamp_utc: string;
  target_hash: string;
  status: EdgarPulseStatus;
  summary: string;
  data: TData;
  findings: EdgarPulseFinding[];
  sources: UpstreamSource[];
  not_tested: NotTestedItem[];
  receipt_sha256: string;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ToolExecutionOptions {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

export class EdgarPulseError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = "EdgarPulseError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class InvalidInputError extends EdgarPulseError {
  constructor(message: string, code = "INVALID_INPUT") {
    super(code, message, 400);
    this.name = "InvalidInputError";
  }
}

export class OperationalFetchError extends EdgarPulseError {
  constructor(message: string, statusCode: 502 | 504 = 502) {
    super(statusCode === 504 ? "OPERATIONAL_FETCH_TIMEOUT" : "OPERATIONAL_FETCH_ERROR", message, statusCode);
    this.name = "OperationalFetchError";
  }
}

export interface LookupCompanyFilingsInput {
  ticker_or_cik: string;
  form_types: string[];
  limit: number;
  timestamp_utc?: string;
}

export type FinancialMetricName =
  | "revenue"
  | "net_income"
  | "operating_income"
  | "total_assets"
  | "total_liabilities"
  | "cash_and_equivalents"
  | "long_term_debt"
  | "eps_diluted"
  | "shares_outstanding";

export interface ExtractXbrlFinancialsInput {
  ticker_or_cik: string;
  metrics: FinancialMetricName[];
  years: number;
  quarters: number;
  timestamp_utc?: string;
}

export interface ScreenRecent8kEventsInput {
  ticker_or_cik: string;
  since?: string;
  limit: number;
  timestamp_utc?: string;
}

export interface VerifyLeiEntityInput {
  lei?: string;
  legal_name?: string;
  jurisdiction?: string;
  limit: number;
  timestamp_utc?: string;
}
