import { parseCompanyIdentifier } from "./company.ts";
import { FINANCIAL_METRIC_NAMES } from "./tools/xbrlFinancials.ts";
import {
  InvalidInputError,
  type ExtractXbrlFinancialsInput,
  type FinancialMetricName,
  type LookupCompanyFilingsInput,
  type ScreenRecent8kEventsInput,
  type VerifyLeiEntityInput,
} from "./types.ts";
import { isRecord } from "./upstream.ts";

export const DEFAULT_FORM_TYPES = ["10-K", "10-Q", "8-K", "4"];

function objectWithOnly(args: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isRecord(args)) {
    throw new InvalidInputError("Arguments must be a JSON object");
  }
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key) && key !== "timestamp_utc");
  if (unknown.length > 0) {
    throw new InvalidInputError(`Unknown argument(s): ${unknown.join(", ")}`);
  }
  return args;
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new InvalidInputError(`'${key}' is required and must be a non-empty string`);
  }
  return value.trim();
}

function boundedInteger(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const value = args[key];
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    throw new InvalidInputError(`'${key}' must be an integer from ${min} to ${max}`);
  }
  return value as number;
}

function optionalTimestamp(args: Record<string, unknown>): string | undefined {
  const value = args["timestamp_utc"];
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value) ||
    Number.isNaN(Date.parse(value))
  ) {
    throw new InvalidInputError("'timestamp_utc' must be an ISO-8601 UTC timestamp");
  }
  return value;
}

function companyIdentifier(args: Record<string, unknown>): string {
  const value = requiredString(args, "ticker_or_cik");
  parseCompanyIdentifier(value);
  return value;
}

export function parseLookupCompanyFilingsInput(args: unknown): LookupCompanyFilingsInput {
  const input = objectWithOnly(args, ["ticker_or_cik", "form_types", "limit"]);
  const raw = input["form_types"];
  let formTypes = DEFAULT_FORM_TYPES;
  if (raw !== undefined) {
    if (
      !Array.isArray(raw) ||
      raw.length === 0 ||
      raw.length > 20 ||
      !raw.every((form) => typeof form === "string" && /^[A-Za-z0-9][A-Za-z0-9 \-/.]{0,19}$/.test(form))
    ) {
      throw new InvalidInputError("'form_types' must be 1 to 20 SEC form type strings");
    }
    formTypes = [...new Set((raw as string[]).map((form) => form.toUpperCase()))];
  }
  return {
    ticker_or_cik: companyIdentifier(input),
    form_types: formTypes,
    limit: boundedInteger(input, "limit", 1, 100, 20),
    timestamp_utc: optionalTimestamp(input),
  };
}

export function parseExtractXbrlFinancialsInput(args: unknown): ExtractXbrlFinancialsInput {
  const input = objectWithOnly(args, ["ticker_or_cik", "metrics", "years", "quarters"]);
  const raw = input["metrics"];
  let metrics = FINANCIAL_METRIC_NAMES;
  if (raw !== undefined) {
    if (
      !Array.isArray(raw) ||
      raw.length === 0 ||
      !raw.every((metric) => FINANCIAL_METRIC_NAMES.includes(metric as FinancialMetricName))
    ) {
      throw new InvalidInputError(`'metrics' must be a non-empty subset of: ${FINANCIAL_METRIC_NAMES.join(", ")}`);
    }
    metrics = FINANCIAL_METRIC_NAMES.filter((name) => (raw as string[]).includes(name));
  }
  return {
    ticker_or_cik: companyIdentifier(input),
    metrics,
    years: boundedInteger(input, "years", 1, 15, 5),
    quarters: boundedInteger(input, "quarters", 0, 20, 8),
    timestamp_utc: optionalTimestamp(input),
  };
}

export function parseScreenRecent8kEventsInput(args: unknown): ScreenRecent8kEventsInput {
  const input = objectWithOnly(args, ["ticker_or_cik", "since", "limit"]);
  const since = input["since"];
  if (
    since !== undefined &&
    (typeof since !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(since) ||
      Number.isNaN(Date.parse(since)) ||
      new Date(since).toISOString().slice(0, 10) !== since)
  ) {
    throw new InvalidInputError("'since' must be a calendar date in YYYY-MM-DD form");
  }
  return {
    ticker_or_cik: companyIdentifier(input),
    since: since as string | undefined,
    limit: boundedInteger(input, "limit", 1, 50, 20),
    timestamp_utc: optionalTimestamp(input),
  };
}

export function isValidLei(lei: string): boolean {
  if (!/^[A-Z0-9]{18}[0-9]{2}$/.test(lei)) return false;
  let remainder = 0;
  for (const char of lei) {
    const value = parseInt(char, 36);
    remainder = (remainder * (value > 9 ? 100 : 10) + value) % 97;
  }
  return remainder === 1;
}

/** GLEIF reads a comma as "match any of these values", so commas never reach the query. */
export function sanitizeLegalName(name: string): string {
  return name.replace(/[\s,]+/g, " ").trim();
}

export function parseVerifyLeiEntityInput(args: unknown): VerifyLeiEntityInput {
  const input = objectWithOnly(args, ["lei", "legal_name", "jurisdiction", "limit"]);
  if ((input["lei"] === undefined) === (input["legal_name"] === undefined)) {
    throw new InvalidInputError("Provide exactly one of 'lei' or 'legal_name'");
  }
  const limit = boundedInteger(input, "limit", 1, 10, 5);
  const timestamp = optionalTimestamp(input);

  if (input["lei"] !== undefined) {
    if (input["jurisdiction"] !== undefined) {
      throw new InvalidInputError("'jurisdiction' applies only to 'legal_name' search");
    }
    const lei = requiredString(input, "lei").toUpperCase();
    if (!isValidLei(lei)) {
      throw new InvalidInputError("'lei' must be a 20-character ISO 17442 LEI with a valid checksum", "INVALID_LEI");
    }
    return { lei, limit, timestamp_utc: timestamp };
  }

  const legalName = requiredString(input, "legal_name");
  if (sanitizeLegalName(legalName).length < 2 || legalName.length > 200 || /\p{Cc}/u.test(legalName)) {
    throw new InvalidInputError("'legal_name' must be 2 to 200 printable characters");
  }
  const jurisdiction = input["jurisdiction"];
  if (
    jurisdiction !== undefined &&
    (typeof jurisdiction !== "string" || !/^[A-Za-z]{2}(-[A-Za-z0-9]{1,3})?$/.test(jurisdiction))
  ) {
    throw new InvalidInputError("'jurisdiction' must be an ISO 3166 code such as US or US-DE");
  }
  return {
    legal_name: legalName,
    jurisdiction: (jurisdiction as string | undefined)?.toUpperCase(),
    limit,
    timestamp_utc: timestamp,
  };
}
