import { fetchSubmissions, resolveCik, type CompanyProfile, type FilingRecord } from "../company.ts";
import { buildReceipt } from "../receipt.ts";
import type {
  EdgarPulseFinding,
  EdgarPulseReceiptV1,
  LookupCompanyFilingsInput,
  ToolExecutionOptions,
  UpstreamSource,
} from "../types.ts";

export interface CompanyFilingsData {
  company: CompanyProfile;
  form_types: string[];
  matched_in_recent_window: number;
  oldest_recent_filing_date: string | null;
  filings: FilingRecord[];
}

export async function lookupCompanyFilings(
  input: LookupCompanyFilingsInput,
  options: ToolExecutionOptions = {},
): Promise<EdgarPulseReceiptV1<CompanyFilingsData>> {
  const sources: UpstreamSource[] = [];
  const cik = await resolveCik(input.ticker_or_cik, options, sources);
  const submissions = await fetchSubmissions(cik, options, sources);

  const wanted = new Set(input.form_types);
  const matches = submissions.filings.filter((filing) => wanted.has(filing.form.toUpperCase()));
  const filings = matches.slice(0, input.limit);
  const incomplete = filings.length < input.limit && submissions.older_history_files > 0;

  const findings: EdgarPulseFinding[] = [];
  if (incomplete) {
    findings.push({
      id: "OLDER_HISTORY_NOT_SEARCHED",
      severity: "warning",
      locator: `CIK${cik}`,
      message: `Only ${filings.length} of ${input.limit} requested filings were found since ${submissions.oldest_recent_filing_date}; older filings exist and were not searched.`,
    });
  }
  if (filings.length === 0) {
    findings.push({
      id: "NO_MATCHING_FILINGS",
      severity: "info",
      locator: `CIK${cik}`,
      message: `No filings of type ${input.form_types.join(", ")} in the SEC recent-filings window.`,
    });
  }

  return buildReceipt({
    tool: "lookup_company_filings",
    target: { cik, form_types: input.form_types, limit: input.limit },
    status: incomplete ? "partial" : "pass",
    summary: `${filings.length} filing(s) returned for ${submissions.company.name} (CIK ${cik}).`,
    data: {
      company: submissions.company,
      form_types: input.form_types,
      matched_in_recent_window: matches.length,
      oldest_recent_filing_date: submissions.oldest_recent_filing_date,
      filings,
    },
    findings,
    sources,
    notTested: [
      {
        item: "Filings older than the SEC recent-filings window",
        reason: "Only filings.recent (at least one year or 1,000 filings) is searched; archive shards are not paged.",
      },
      {
        item: "Amendment forms",
        reason: "Form types match exactly; request '10-K/A' and similar explicitly.",
      },
      { item: "Filing document contents", reason: "Documents are linked, not downloaded or parsed." },
    ],
    timestampUtc: input.timestamp_utc,
  });
}
