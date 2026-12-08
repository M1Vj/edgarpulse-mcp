import { fetchSubmissions, resolveCik, type CompanyProfile, type FilingRecord } from "../company.ts";
import { buildReceipt } from "../receipt.ts";
import type {
  EdgarPulseFinding,
  EdgarPulseReceiptV1,
  ScreenRecent8kEventsInput,
  ToolExecutionOptions,
  UpstreamSource,
} from "../types.ts";

export type EventRisk = "high" | "medium" | "informational";

export interface EightKItemDefinition {
  title: string;
  flag: string;
  risk: EventRisk;
}

function item(title: string, flag: string, risk: EventRisk = "informational"): EightKItemDefinition {
  return { title, flag, risk };
}

export const EIGHT_K_ITEMS: Readonly<Record<string, EightKItemDefinition>> = {
  "1.01": item("Entry into a Material Definitive Agreement", "material_agreement"),
  "1.02": item("Termination of a Material Definitive Agreement", "agreement_termination", "medium"),
  "1.03": item("Bankruptcy or Receivership", "bankruptcy", "high"),
  "1.04": item("Mine Safety - Reporting of Shutdowns and Patterns of Violations", "mine_safety"),
  "1.05": item("Material Cybersecurity Incidents", "cybersecurity_incident", "high"),
  "2.01": item("Completion of Acquisition or Disposition of Assets", "acquisition_or_disposition", "medium"),
  "2.02": item("Results of Operations and Financial Condition", "earnings_results"),
  "2.03": item("Creation of a Direct Financial Obligation or Off-Balance Sheet Obligation", "new_financial_obligation"),
  "2.04": item("Triggering Events That Accelerate or Increase a Financial Obligation", "obligation_acceleration", "high"),
  "2.05": item("Costs Associated with Exit or Disposal Activities", "exit_or_disposal", "medium"),
  "2.06": item("Material Impairments", "material_impairment", "high"),
  "3.01": item("Notice of Delisting or Failure to Satisfy a Listing Rule; Transfer of Listing", "delisting_notice", "high"),
  "3.02": item("Unregistered Sales of Equity Securities", "unregistered_equity_sale"),
  "3.03": item("Material Modification to Rights of Security Holders", "holder_rights_modification", "medium"),
  "4.01": item("Changes in Registrant's Certifying Accountant", "auditor_change", "high"),
  "4.02": item("Non-Reliance on Previously Issued Financial Statements", "non_reliance_restatement", "high"),
  "5.01": item("Changes in Control of Registrant", "change_in_control", "high"),
  "5.02": item("Departure or Appointment of Directors or Certain Officers; Compensatory Arrangements", "director_or_officer_change", "medium"),
  "5.03": item("Amendments to Articles of Incorporation or Bylaws; Change in Fiscal Year", "charter_or_bylaw_change"),
  "5.04": item("Temporary Suspension of Trading Under Employee Benefit Plans", "benefit_plan_blackout"),
  "5.05": item("Amendments to or Waiver of the Code of Ethics", "ethics_code_change"),
  "5.06": item("Change in Shell Company Status", "shell_status_change"),
  "5.07": item("Submission of Matters to a Vote of Security Holders", "shareholder_vote"),
  "5.08": item("Shareholder Director Nominations", "director_nominations"),
  "6.01": item("ABS Informational and Computational Material", "abs_information"),
  "6.02": item("Change of Servicer or Trustee", "abs_servicer_change"),
  "6.03": item("Change in Credit Enhancement or Other External Support", "abs_credit_enhancement_change"),
  "6.04": item("Failure to Make a Required Distribution", "abs_missed_distribution", "medium"),
  "6.05": item("Securities Act Updating Disclosure", "abs_updating_disclosure"),
  "6.06": item("Static Pool", "abs_static_pool"),
  "7.01": item("Regulation FD Disclosure", "regulation_fd"),
  "8.01": item("Other Events", "other_events"),
  "9.01": item("Financial Statements and Exhibits", "exhibits"),
};

export interface EightKEvent {
  form: string;
  filing_date: string;
  report_date: string | null;
  accession_number: string;
  filing_index_url: string | null;
  primary_document_url: string | null;
  items: Array<{ code: string; title: string; flag: string; risk: EventRisk }>;
}

export interface EightKData {
  company: CompanyProfile;
  since: string | null;
  matched_in_recent_window: number;
  events: EightKEvent[];
  risk_flags: string[];
  item_counts: Record<string, number>;
}

function toEvent(filing: FilingRecord): EightKEvent {
  return {
    form: filing.form,
    filing_date: filing.filing_date,
    report_date: filing.report_date,
    accession_number: filing.accession_number,
    filing_index_url: filing.filing_index_url,
    primary_document_url: filing.primary_document_url,
    items: filing.items.map((code) => ({
      code,
      ...(Object.hasOwn(EIGHT_K_ITEMS, code)
        ? EIGHT_K_ITEMS[code]!
        : item("Unrecognized or pre-2004 item code", "unrecognized_item")),
    })),
  };
}

export async function screenRecent8kEvents(
  input: ScreenRecent8kEventsInput,
  options: ToolExecutionOptions = {},
): Promise<EdgarPulseReceiptV1<EightKData>> {
  const sources: UpstreamSource[] = [];
  const cik = await resolveCik(input.ticker_or_cik, options, sources);
  const submissions = await fetchSubmissions(cik, options, sources);

  const matches = submissions.filings.filter(
    (filing) => filing.form.startsWith("8-K") && (!input.since || filing.filing_date >= input.since),
  );
  const events = matches.slice(0, input.limit).map(toEvent);

  const oldest = submissions.oldest_recent_filing_date;
  const windowTooShort =
    submissions.older_history_files > 0 &&
    (input.since ? oldest !== null && input.since < oldest : matches.length < input.limit);
  const truncated = input.since !== undefined && matches.length > events.length;

  const findings: EdgarPulseFinding[] = [];
  const riskFlags = new Set<string>();
  const itemCounts = new Map<string, number>();
  for (const event of events) {
    for (const entry of event.items) {
      itemCounts.set(entry.code, (itemCounts.get(entry.code) ?? 0) + 1);
      if (entry.risk === "informational") continue;
      riskFlags.add(entry.flag);
      findings.push({
        id: `SEC_8K_ITEM_${entry.code}:${event.accession_number}`,
        severity: entry.risk === "high" ? "warning" : "info",
        locator: event.filing_index_url ?? event.accession_number,
        message: `${event.form} filed ${event.filing_date} reports Item ${entry.code}: ${entry.title}.`,
      });
    }
  }
  if (windowTooShort) {
    findings.push({
      id: "OLDER_HISTORY_NOT_SEARCHED",
      severity: "warning",
      locator: `CIK${cik}`,
      message: `The SEC recent-filings window starts at ${oldest}; earlier 8-K filings were not screened.`,
    });
  }
  if (truncated) {
    findings.push({
      id: "RESULTS_TRUNCATED",
      severity: "warning",
      locator: `CIK${cik}`,
      message: `${matches.length} filings match since ${input.since}; only the newest ${events.length} were screened. Raise 'limit' to screen more.`,
    });
  }

  return buildReceipt({
    tool: "screen_recent_8k_events",
    target: { cik, since: input.since ?? null, limit: input.limit },
    status: windowTooShort || truncated ? "partial" : "pass",
    summary: `${events.length} 8-K filing(s) screened for ${submissions.company.name} (CIK ${cik}); ${riskFlags.size} risk flag(s).`,
    data: {
      company: submissions.company,
      since: input.since ?? null,
      matched_in_recent_window: matches.length,
      events,
      risk_flags: [...riskFlags].sort(),
      item_counts: Object.fromEntries(itemCounts),
    },
    findings,
    sources,
    notTested: [
      {
        item: "8-K body text and exhibits",
        reason: "Flags come from the Item codes the filer declared; document text is not read.",
      },
      {
        item: "Events disclosed under Item 7.01 or 8.01",
        reason: "A cybersecurity or other material event reported under a general item is not reclassified.",
      },
      {
        item: "Materiality and event direction",
        reason: "Item 5.02 covers both departures and appointments; the risk level is a fixed per-item label.",
      },
      {
        item: "Filings outside the screened set",
        reason: "Flags cover only the filings listed in data.events.",
      },
    ],
    timestampUtc: input.timestamp_utc,
  });
}
