import { resolveCik } from "../company.ts";
import { buildReceipt } from "../receipt.ts";
import {
  InvalidInputError,
  OperationalFetchError,
  type EdgarPulseFinding,
  type EdgarPulseReceiptV1,
  type ExtractXbrlFinancialsInput,
  type FinancialMetricName,
  type ToolExecutionOptions,
  type UpstreamSource,
} from "../types.ts";
import { fetchUpstreamJson, isRecord, textOrNull } from "../upstream.ts";

interface MetricDefinition {
  unit: "USD" | "USD/shares" | "shares";
  kind: "duration" | "instant";
  tags: string[];
}

const usGaap = (...names: string[]) => names.map((name) => `us-gaap:${name}`);

export const FINANCIAL_METRICS: Readonly<Record<FinancialMetricName, MetricDefinition>> = {
  revenue: {
    unit: "USD",
    kind: "duration",
    tags: usGaap(
      "Revenues",
      "RevenueFromContractWithCustomerExcludingAssessedTax",
      "RevenueFromContractWithCustomerIncludingAssessedTax",
      "SalesRevenueNet",
      "SalesRevenueGoodsNet",
      "RevenuesNetOfInterestExpense",
    ),
  },
  net_income: {
    unit: "USD",
    kind: "duration",
    tags: usGaap("NetIncomeLoss", "ProfitLoss", "NetIncomeLossAvailableToCommonStockholdersBasic"),
  },
  operating_income: { unit: "USD", kind: "duration", tags: usGaap("OperatingIncomeLoss") },
  total_assets: { unit: "USD", kind: "instant", tags: usGaap("Assets") },
  total_liabilities: { unit: "USD", kind: "instant", tags: usGaap("Liabilities") },
  cash_and_equivalents: {
    unit: "USD",
    kind: "instant",
    tags: usGaap(
      "CashAndCashEquivalentsAtCarryingValue",
      "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents",
      "Cash",
    ),
  },
  long_term_debt: {
    unit: "USD",
    kind: "instant",
    tags: usGaap(
      "LongTermDebtNoncurrent",
      "LongTermDebtAndCapitalLeaseObligations",
      "LongTermDebt",
      "LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities",
    ),
  },
  eps_diluted: {
    unit: "USD/shares",
    kind: "duration",
    tags: usGaap("EarningsPerShareDiluted", "EarningsPerShareBasicAndDiluted"),
  },
  shares_outstanding: {
    unit: "shares",
    kind: "instant",
    tags: [...usGaap("CommonStockSharesOutstanding"), "dei:EntityCommonStockSharesOutstanding"],
  },
};

export const FINANCIAL_METRIC_NAMES = Object.keys(FINANCIAL_METRICS) as FinancialMetricName[];

export interface FinancialPoint {
  fiscal_year: number;
  fiscal_period: string;
  period_start: string | null;
  period_end: string;
  value: number;
  unit: string;
  tag: string;
  form: string;
  filed: string;
  accession_number: string;
  restated: boolean;
  originally_reported: { value: number; filed: string; accession_number: string } | null;
}

export interface MetricSeries {
  unit: string;
  annual: FinancialPoint[];
  quarterly: FinancialPoint[];
}

export interface XbrlFinancialsData {
  cik: string;
  entity_name: string;
  metrics: Partial<Record<FinancialMetricName, MetricSeries>>;
}

interface RawFact {
  start: string | null;
  end: string;
  val: number;
  accn: string;
  fy: number | null;
  fp: string | null;
  form: string;
  filed: string;
}

type FactsRoot = Record<string, unknown>;

interface PeriodLabel {
  fiscalYear: number;
  fiscalPeriod: string;
  inferred: boolean;
  distance: number;
}

const DAY_MS = 86_400_000;
const PERIODIC_FORM = /^(10-K|10-KT|10-Q|10-QT|20-F|40-F)(\/A)?$/;
// Proxy statements retag rounded figures (pay-versus-performance) and must not override filed financials.
const FINANCIAL_FORM = /^(10-K|10-KT|10-Q|10-QT|20-F|40-F|8-K)(\/A)?$/;

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
}

function samePeriod(
  a: { start: string | null; end: string },
  b: { start: string | null; end: string },
  toleranceDays: number,
): boolean {
  const near = (from: string, to: string) => Math.abs(daysBetween(from, to)) <= toleranceDays;
  if (a.start === null || b.start === null) return a.start === b.start && near(a.end, b.end);
  return near(a.start, b.start) && near(a.end, b.end);
}

function readFacts(facts: FactsRoot, qualifiedTag: string, unit: string): RawFact[] {
  const [taxonomy, name] = qualifiedTag.split(":") as [string, string];
  const taxonomyNode = facts[taxonomy];
  const tagNode = isRecord(taxonomyNode) ? taxonomyNode[name] : undefined;
  const units = isRecord(tagNode) ? tagNode["units"] : undefined;
  const entries = isRecord(units) ? units[unit] : undefined;
  if (!Array.isArray(entries)) return [];

  const result: RawFact[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const end = textOrNull(entry["end"]);
    const filed = textOrNull(entry["filed"]);
    const accn = textOrNull(entry["accn"]);
    const val = entry["val"];
    if (!end || !filed || !accn || typeof val !== "number" || !Number.isFinite(val)) continue;
    const form = textOrNull(entry["form"]) ?? "";
    if (end > filed || Number.isNaN(Date.parse(end)) || !FINANCIAL_FORM.test(form)) continue;
    result.push({
      start: textOrNull(entry["start"]),
      end,
      val,
      accn,
      fy: Number.isInteger(entry["fy"]) ? (entry["fy"] as number) : null,
      fp: textOrNull(entry["fp"]),
      form,
      filed,
    });
  }
  return result;
}

/**
 * Latest period end each filing reports. Income-statement durations decide it; balance-sheet
 * instants are only a fallback because subsequent-event dates can run past the period end.
 */
function currentPeriodEnds(facts: FactsRoot): Map<string, string> {
  const durationEnds = new Map<string, string>();
  const instantEnds = new Map<string, string>();
  for (const metric of Object.values(FINANCIAL_METRICS)) {
    for (const tag of metric.tags) {
      if (!tag.startsWith("us-gaap:")) continue;
      for (const fact of readFacts(facts, tag, metric.unit)) {
        const ends = fact.start ? durationEnds : instantEnds;
        const known = ends.get(fact.accn);
        if (!known || fact.end > known) ends.set(fact.accn, fact.end);
      }
    }
  }
  return new Map([...instantEnds, ...durationEnds]);
}

/**
 * companyfacts `fy`/`fp` describe the filing, not the fact, so a prior-year comparative carries the
 * newer filing's labels. Label each period from the filing in which it was the current period.
 */
function labelPeriod(
  group: RawFact[],
  periodEnds: Map<string, string>,
  isCoverPageFact: boolean,
): PeriodLabel | null {
  const offsetFrom = (fact: RawFact) => daysBetween(fact.end, periodEnds.get(fact.accn) ?? fact.end);
  const current = group.find(
    (fact) =>
      fact.fy !== null &&
      fact.fp !== null &&
      PERIODIC_FORM.test(fact.form) &&
      (isCoverPageFact || Math.abs(offsetFrom(fact)) <= 7),
  );
  if (current) {
    // Cover-page dates trail the period end by design, so their distance carries no signal.
    const distance = isCoverPageFact ? 0 : Math.abs(offsetFrom(current));
    return { fiscalYear: current.fy!, fiscalPeriod: current.fp!, inferred: false, distance };
  }

  const first = group.find((fact) => fact.fy !== null && fact.fp !== null && PERIODIC_FORM.test(fact.form));
  if (!first) return null;
  // A non-positive offset is a subsequent-event date past the period end, never a reporting period.
  const offsetDays = offsetFrom(first);
  const wholeYears = Math.round(offsetDays / 365.25);
  if (offsetDays > 0 && Math.abs(offsetDays - wholeYears * 365.25) <= 20) {
    return { fiscalYear: first.fy! - wholeYears, fiscalPeriod: first.fp!, inferred: true, distance: 0 };
  }
  if (!first.start && first.form.startsWith("10-Q") && offsetDays > 0 && offsetDays < 366) {
    return { fiscalYear: first.fy! - 1, fiscalPeriod: "FY", inferred: true, distance: 0 };
  }
  return null;
}

interface InstantCandidate {
  label: PeriodLabel;
  reports: number;
  point: FinancialPoint;
}

/** Orders two instants that claim one fiscal period; a negative result means `a` is the balance sheet. */
function compareInstants(a: InstantCandidate, b: InstantCandidate): number {
  if (a.label.inferred !== b.label.inferred) return a.label.inferred ? 1 : -1;
  if (a.label.inferred) {
    return b.reports - a.reports || a.point.period_end.localeCompare(b.point.period_end);
  }
  return a.label.distance - b.label.distance || b.point.filed.localeCompare(a.point.filed);
}

/**
 * One filing dating an instant both at its period end and a few days after is reporting a balance
 * sheet and a footnote; the day-apart clustering below must not merge them.
 */
function withoutTrailingFootnotes(facts: RawFact[], periodEnds: Map<string, string>): RawFact[] {
  return facts.filter((fact) => {
    const periodEnd = periodEnds.get(fact.accn);
    if (fact.start !== null || periodEnd === undefined || fact.end <= periodEnd) return true;
    return !facts.some(
      (other) => other.accn === fact.accn && other.end <= periodEnd && daysBetween(other.end, fact.end) <= 7,
    );
  });
}

function buildPoints(
  facts: FactsRoot,
  metric: MetricDefinition,
  periodEnds: Map<string, string>,
): { annual: FinancialPoint[]; quarterly: FinancialPoint[]; conflicts: { end: string; accn: string }[] } {
  const annual: FinancialPoint[] = [];
  const quarterly: FinancialPoint[] = [];
  const conflicts: { end: string; accn: string }[] = [];

  for (const tag of metric.tags) {
    // Filers sometimes date one period a day apart across filings, so cluster rather than key exactly.
    const groups: RawFact[][] = [];
    for (const fact of withoutTrailingFootnotes(readFacts(facts, tag, metric.unit), periodEnds)) {
      if ((metric.kind === "duration") !== (fact.start !== null)) continue;
      const group = groups.find((candidate) => samePeriod(candidate[0]!, fact, 3));
      if (group) group.push(fact);
      else groups.push([fact]);
    }

    const higherPriority = [...annual, ...quarterly];
    const instants = new Map<string, InstantCandidate>();
    for (const group of groups) {
      group.sort((a, b) => a.filed.localeCompare(b.filed) || a.accn.localeCompare(b.accn));
      // One filing reporting two different values for the same period has no revision order: withhold it.
      const conflicting = group.find((a) => group.some((b) => a.accn === b.accn && a.val !== b.val));
      if (conflicting) {
        conflicts.push({ end: group[0]!.end, accn: conflicting.accn });
        continue;
      }
      const original = group[0]!;
      const latest = group.at(-1)!;
      const label = labelPeriod(group, periodEnds, tag.startsWith("dei:"));
      if (!label) continue;

      let { fiscalPeriod } = label;
      let bucket: FinancialPoint[];
      if (metric.kind === "duration") {
        // Inclusive day count; year-to-date spans (about 180 and 270 days) match neither band.
        const days = daysBetween(latest.start!, latest.end) + 1;
        if (days >= 340 && days <= 390) {
          // A 12-month span labelled with a quarter is a trailing-twelve-month figure.
          if (fiscalPeriod !== "FY") continue;
          bucket = annual;
        } else if (days >= 75 && days <= 120) {
          if (fiscalPeriod === "FY") fiscalPeriod = "Q4";
          bucket = quarterly;
        } else {
          continue;
        }
      } else {
        bucket = fiscalPeriod === "FY" ? annual : quarterly;
      }

      const covered = higherPriority.some(
        (point) =>
          samePeriod({ start: point.period_start, end: point.period_end }, latest, 7) ||
          (metric.kind === "instant" &&
            point.fiscal_year === label.fiscalYear &&
            point.fiscal_period === fiscalPeriod),
      );
      if (covered) continue;

      const restated = original.val !== latest.val;
      const point: FinancialPoint = {
        fiscal_year: label.fiscalYear,
        fiscal_period: fiscalPeriod,
        period_start: latest.start,
        period_end: latest.end,
        value: latest.val,
        unit: metric.unit,
        tag,
        form: latest.form,
        filed: latest.filed,
        accession_number: latest.accn,
        restated,
        originally_reported: restated
          ? { value: original.val, filed: original.filed, accession_number: original.accn }
          : null,
      };
      if (metric.kind === "duration") {
        bucket.push(point);
        continue;
      }
      const key = `${point.fiscal_year}:${point.fiscal_period}`;
      const candidate = { label, reports: group.length, point };
      const kept = instants.get(key);
      if (!kept || compareInstants(candidate, kept) < 0) instants.set(key, candidate);
    }
    for (const { point } of instants.values()) {
      (point.fiscal_period === "FY" ? annual : quarterly).push(point);
    }
  }

  const newestFirst = (a: FinancialPoint, b: FinancialPoint) => b.period_end.localeCompare(a.period_end);
  return { annual: annual.sort(newestFirst), quarterly: quarterly.sort(newestFirst), conflicts };
}

export async function extractXbrlFinancials(
  input: ExtractXbrlFinancialsInput,
  options: ToolExecutionOptions = {},
): Promise<EdgarPulseReceiptV1<XbrlFinancialsData>> {
  const sources: UpstreamSource[] = [];
  const cik = await resolveCik(input.ticker_or_cik, options, sources);
  const result = await fetchUpstreamJson(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, options);
  sources.push(result.source);
  const noData = () =>
    new InvalidInputError(`SEC has no US-GAAP XBRL facts for the requested metrics (CIK ${cik})`, "NO_XBRL_DATA");
  if (!result.found) throw noData();

  const root = result.json;
  if (!isRecord(root) || !isRecord(root["facts"])) {
    throw new OperationalFetchError("SEC companyfacts response had an unexpected shape");
  }
  const facts = root["facts"];
  const periodEnds = currentPeriodEnds(facts);
  const newestFiledEnd = [...periodEnds.values()].sort().at(-1);
  const asOf = input.timestamp_utc ?? new Date().toISOString();

  const metrics: XbrlFinancialsData["metrics"] = {};
  const findings: EdgarPulseFinding[] = [];
  let missing = 0;
  let stale = 0;
  let conflicted = 0;
  let latestAnnualEnd = "";

  for (const name of input.metrics) {
    const definition = FINANCIAL_METRICS[name];
    const points = buildPoints(facts, definition, periodEnds);
    if (points.annual.length === 0 && points.quarterly.length === 0) {
      missing += 1;
      findings.push({
        id: `METRIC_NOT_REPORTED:${name}`,
        severity: "warning",
        locator: name,
        message: `No usable value under ${definition.tags.join(", ")}.`,
      });
    }
    if (points.conflicts.length > 0) {
      conflicted += 1;
      findings.push({
        id: `CONFLICTING_FILING_VALUES:${name}`,
        severity: "warning",
        locator: name,
        message: `Withheld ${points.conflicts.length} period(s) that one filing reports with two values: ${points.conflicts
          .map((conflict) => `${conflict.end} (${conflict.accn})`)
          .join("; ")}.`,
      });
    }
    const newestPoint = [points.annual[0]?.period_end, points.quarterly[0]?.period_end]
      .filter((end) => end !== undefined)
      .sort()
      .at(-1);
    if (newestPoint && newestFiledEnd && daysBetween(newestPoint, newestFiledEnd) > 400) {
      stale += 1;
      findings.push({
        id: `STALE_METRIC:${name}`,
        severity: "warning",
        locator: name,
        message: `Newest value ends ${newestPoint} although the filer reports through ${newestFiledEnd}; it likely moved to another tag.`,
      });
    }
    const series = {
      unit: definition.unit,
      annual: points.annual.slice(0, input.years),
      quarterly: points.quarterly.slice(0, input.quarters),
    };
    metrics[name] = series;

    const newest = points.annual[0]?.period_end ?? "";
    if (newest > latestAnnualEnd) latestAnnualEnd = newest;
    const restated = [...series.annual, ...series.quarterly].filter((point) => point.restated).length;
    if (restated > 0) {
      findings.push({
        id: `VALUES_REVISED:${name}`,
        severity: "info",
        locator: name,
        message: `${restated} returned period(s) differ from the originally filed value; see originally_reported.`,
      });
    }
  }

  if (missing === input.metrics.length) throw noData();

  if (latestAnnualEnd && daysBetween(latestAnnualEnd, asOf.slice(0, 10)) > 480) {
    findings.push({
      id: "STALE_ANNUAL_DATA",
      severity: "warning",
      locator: `CIK${cik}`,
      message: `The newest annual period ends ${latestAnnualEnd}.`,
    });
  }

  const entityName = textOrNull(root["entityName"]) ?? "";
  return buildReceipt({
    tool: "extract_xbrl_financials",
    target: { cik, metrics: input.metrics, years: input.years, quarters: input.quarters },
    status: missing + stale + conflicted > 0 ? "partial" : "pass",
    summary: `${input.metrics.length - missing}/${input.metrics.length} metric(s) extracted for ${entityName} (CIK ${cik}).`,
    data: { cik, entity_name: entityName, metrics },
    findings,
    sources,
    notTested: [
      {
        item: "Derived fourth quarters",
        reason: "Q4 appears only when the filer tagged a discrete quarter; it is not computed from annual totals.",
      },
      {
        item: "Comparability across tags",
        reason: "Fallback tags can differ in definition (for example total versus noncurrent debt); check each point's tag.",
      },
      {
        item: "Company-specific, segment, and IFRS facts",
        reason: "Only non-dimensional us-gaap and dei facts from the SEC companyfacts API are read.",
      },
      {
        item: "Stock split adjustments",
        reason: "Per-share and share-count values are as last filed, so older periods can be on a pre-split basis.",
      },
      {
        item: "Accounting correctness",
        reason: "Values are reproduced as filed; they are not audited or recomputed.",
      },
    ],
    timestampUtc: input.timestamp_utc,
  });
}
