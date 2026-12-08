import { buildReceipt } from "../receipt.ts";
import {
  OperationalFetchError,
  type EdgarPulseFinding,
  type EdgarPulseReceiptV1,
  type EdgarPulseStatus,
  type NotTestedItem,
  type ToolExecutionOptions,
  type UpstreamSource,
  type VerifyLeiEntityInput,
} from "../types.ts";
import { fetchUpstreamJson, isRecord, textList, textOrNull } from "../upstream.ts";
import { sanitizeLegalName } from "../validation.ts";

const GLEIF_RECORDS = "https://api.gleif.org/api/v1/lei-records";
const NAME_SEARCH_PAGE_SIZE = 50;

export interface LeiAddress {
  lines: string[];
  city: string | null;
  region: string | null;
  country: string | null;
  postal_code: string | null;
}

export interface LeiParent {
  relationship: "reported" | "exception" | "not_reported";
  lei: string | null;
  legal_name: string | null;
  exception_reason: string | null;
  link: string | null;
}

export interface LeiRecord {
  lei: string;
  legal_name: string | null;
  exact_name_match: boolean | null;
  entity_status: string | null;
  registration_status: string | null;
  jurisdiction: string | null;
  category: string | null;
  registered_as: string | null;
  legal_address: LeiAddress | null;
  headquarters_address: LeiAddress | null;
  initial_registration_date: string | null;
  last_update_date: string | null;
  next_renewal_date: string | null;
  corroboration_level: string | null;
  successor_entities: Array<{ lei: string | null; name: string | null }>;
  direct_parent_link: string | null;
  ultimate_parent_link: string | null;
}

export interface LeiEntityData {
  query: { lei: string | null; legal_name: string | null; jurisdiction: string | null };
  found: boolean;
  total_matches: number;
  record: LeiRecord | null;
  direct_parent: LeiParent | null;
  ultimate_parent: LeiParent | null;
  candidates: LeiRecord[];
}

function address(value: unknown): LeiAddress | null {
  if (!isRecord(value)) return null;
  return {
    lines: textList(value["addressLines"]),
    city: textOrNull(value["city"]),
    region: textOrNull(value["region"]),
    country: textOrNull(value["country"]),
    postal_code: textOrNull(value["postalCode"]),
  };
}

function relationshipLinks(resource: Record<string, unknown>, name: string): Record<string, unknown> {
  const relationships = resource["relationships"];
  const relationship = isRecord(relationships) ? relationships[name] : undefined;
  const links = isRecord(relationship) ? relationship["links"] : undefined;
  return isRecord(links) ? links : {};
}

function gleifLink(value: unknown): string | null {
  const link = textOrNull(value);
  return link?.startsWith("https://api.gleif.org/") ? link : null;
}

function parseRecord(resource: unknown): LeiRecord {
  const attributes = isRecord(resource) && isRecord(resource["attributes"]) ? resource["attributes"] : null;
  const entity = attributes && isRecord(attributes["entity"]) ? attributes["entity"] : null;
  const registration = attributes && isRecord(attributes["registration"]) ? attributes["registration"] : null;
  const lei = textOrNull(attributes?.["lei"]);
  if (!isRecord(resource) || !entity || !registration || !lei) {
    throw new OperationalFetchError("GLEIF record had an unexpected shape");
  }

  const legalName = isRecord(entity["legalName"]) ? textOrNull(entity["legalName"]["name"]) : null;
  const successors = Array.isArray(entity["successorEntities"]) ? entity["successorEntities"] : [];
  const direct = relationshipLinks(resource, "direct-parent");
  const ultimate = relationshipLinks(resource, "ultimate-parent");

  return {
    lei,
    legal_name: legalName,
    exact_name_match: null,
    entity_status: textOrNull(entity["status"]),
    registration_status: textOrNull(registration["status"]),
    jurisdiction: textOrNull(entity["jurisdiction"]),
    category: textOrNull(entity["category"]),
    registered_as: textOrNull(entity["registeredAs"]),
    legal_address: address(entity["legalAddress"]),
    headquarters_address: address(entity["headquartersAddress"]),
    initial_registration_date: textOrNull(registration["initialRegistrationDate"]),
    last_update_date: textOrNull(registration["lastUpdateDate"]),
    next_renewal_date: textOrNull(registration["nextRenewalDate"]),
    corroboration_level: textOrNull(registration["corroborationLevel"]),
    successor_entities: successors.filter(isRecord).map((successor) => ({
      lei: textOrNull(successor["lei"]),
      name: textOrNull(successor["name"]),
    })),
    direct_parent_link: gleifLink(direct["lei-record"] ?? direct["reporting-exception"]),
    ultimate_parent_link: gleifLink(ultimate["lei-record"] ?? ultimate["reporting-exception"]),
  };
}

async function resolveParent(
  resource: Record<string, unknown>,
  lei: string,
  level: "direct" | "ultimate",
  options: ToolExecutionOptions,
  sources: UpstreamSource[],
): Promise<LeiParent> {
  const links = relationshipLinks(resource, `${level}-parent`);
  const none: LeiParent = {
    relationship: "not_reported",
    lei: null,
    legal_name: null,
    exception_reason: null,
    link: null,
  };
  const isReported = links["lei-record"] !== undefined;
  if (!isReported && links["reporting-exception"] === undefined) return none;

  // Built from the validated LEI rather than followed from the response body.
  const url = `${GLEIF_RECORDS}/${lei}/${level}-parent${isReported ? "" : "-reporting-exception"}`;
  const result = await fetchUpstreamJson(url, options);
  sources.push(result.source);
  const data = isRecord(result.json) ? result.json["data"] : undefined;
  if (!result.found || !isRecord(data)) return { ...none, link: url };

  if (isReported) {
    const parent = parseRecord(data);
    return {
      relationship: "reported",
      lei: parent.lei,
      legal_name: parent.legal_name,
      exception_reason: null,
      link: url,
    };
  }
  const attributes = isRecord(data["attributes"]) ? data["attributes"] : {};
  return { ...none, relationship: "exception", exception_reason: textOrNull(attributes["reason"]), link: url };
}

function assessRecord(record: LeiRecord, asOf: string): EdgarPulseFinding[] {
  const findings: EdgarPulseFinding[] = [];
  const add = (id: string, severity: EdgarPulseFinding["severity"], message: string) =>
    findings.push({ id, severity, locator: record.lei, message });

  const status = record.registration_status ?? "UNKNOWN";
  if (status === "PENDING_TRANSFER" || status === "PENDING_ARCHIVAL") {
    add(`LEI_${status}`, "warning", `LEI registration status is ${status}.`);
  } else if (status !== "ISSUED") {
    add(`LEI_${status}`, "error", `LEI registration status is ${status}, not ISSUED.`);
  }
  if (record.entity_status && record.entity_status !== "ACTIVE") {
    add("ENTITY_NOT_ACTIVE", "error", `GLEIF entity status is ${record.entity_status}.`);
  }
  if (status === "ISSUED" && record.next_renewal_date && Date.parse(record.next_renewal_date) < Date.parse(asOf)) {
    add("LEI_RENEWAL_OVERDUE", "warning", `Renewal was due ${record.next_renewal_date}.`);
  }
  if (record.successor_entities.some((successor) => successor.lei || successor.name)) {
    add("SUCCESSOR_ENTITY_REPORTED", "info", "GLEIF reports a successor entity.");
  }
  return findings;
}

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[.,]/g, "").replace(/\s+/g, " ").trim();
}

const NOT_TESTED: NotTestedItem[] = [
  {
    item: "Beneficial ownership and equity percentages",
    reason: "GLEIF parents are accounting-consolidation relationships, not a shareholder register.",
  },
  {
    item: "Sanctions, adverse media, and KYC clearance",
    reason: "Only the GLEIF LEI registry is queried.",
  },
  {
    item: "Child entities",
    reason: "Subsidiaries are not enumerated.",
  },
];

export async function verifyLeiEntity(
  input: VerifyLeiEntityInput,
  options: ToolExecutionOptions = {},
): Promise<EdgarPulseReceiptV1<LeiEntityData>> {
  const sources: UpstreamSource[] = [];
  const asOf = input.timestamp_utc ?? new Date().toISOString();
  const data: LeiEntityData = {
    query: {
      lei: input.lei ?? null,
      legal_name: input.legal_name ?? null,
      jurisdiction: input.jurisdiction ?? null,
    },
    found: false,
    total_matches: 0,
    record: null,
    direct_parent: null,
    ultimate_parent: null,
    candidates: [],
  };
  const findings: EdgarPulseFinding[] = [];
  let ambiguous = false;
  let summary: string;

  if (input.lei) {
    const result = await fetchUpstreamJson(`${GLEIF_RECORDS}/${input.lei}`, options);
    sources.push(result.source);
    if (!result.found) {
      findings.push({
        id: "LEI_NOT_FOUND",
        severity: "error",
        locator: input.lei,
        message: "GLEIF has no record for this LEI.",
      });
      summary = `LEI ${input.lei} is not registered with GLEIF.`;
    } else {
      const resource = isRecord(result.json) ? result.json["data"] : undefined;
      const record = parseRecord(resource);
      data.found = true;
      data.total_matches = 1;
      data.record = record;
      const raw = resource as Record<string, unknown>;
      data.direct_parent = await resolveParent(raw, input.lei, "direct", options, sources);
      data.ultimate_parent = await resolveParent(raw, input.lei, "ultimate", options, sources);
      findings.push(...assessRecord(record, asOf));
      summary = `LEI ${record.lei} (${record.legal_name}) is ${record.registration_status}.`;
    }
  } else {
    const name = input.legal_name!;
    const url = new URL(GLEIF_RECORDS);
    url.searchParams.set("filter[entity.legalName]", sanitizeLegalName(name));
    if (input.jurisdiction) url.searchParams.set("filter[entity.jurisdiction]", input.jurisdiction);
    url.searchParams.set("page[size]", String(NAME_SEARCH_PAGE_SIZE));

    const result = await fetchUpstreamJson(url.toString(), options);
    sources.push(result.source);
    const body = result.json;
    if (!result.found || !isRecord(body) || !Array.isArray(body["data"])) {
      throw new OperationalFetchError("GLEIF search response had an unexpected shape");
    }
    const wanted = normalizeName(name);
    const records = body["data"].map((resource) => {
      const record = parseRecord(resource);
      return { ...record, exact_name_match: normalizeName(record.legal_name ?? "") === wanted };
    });
    const exact = records.filter((record) => record.exact_name_match);
    const meta = isRecord(body["meta"]) ? body["meta"] : {};
    const pagination = isRecord(meta["pagination"]) ? meta["pagination"] : {};

    data.found = records.length > 0;
    data.total_matches = typeof pagination["total"] === "number" ? pagination["total"] : records.length;
    data.candidates = [...exact, ...records.filter((record) => !record.exact_name_match)].slice(0, input.limit);

    if (records.length === 0) {
      findings.push({
        id: "LEI_NO_NAME_MATCH",
        severity: "error",
        locator: name,
        message: "GLEIF returned no LEI record for this legal name.",
      });
      summary = `No LEI record matches '${name}'.`;
    } else if (exact.length === 1) {
      data.record = exact[0]!;
      findings.push(...assessRecord(exact[0]!, asOf));
      summary = `'${name}' matches LEI ${exact[0]!.lei}, status ${exact[0]!.registration_status}.`;
    } else {
      ambiguous = true;
      findings.push({
        id: exact.length === 0 ? "NO_EXACT_NAME_MATCH" : "AMBIGUOUS_NAME",
        severity: "warning",
        locator: name,
        message:
          exact.length === 0
            ? "No candidate has exactly this legal name. Review candidates and re-run with the chosen LEI."
            : `${exact.length} records share this legal name. Add a jurisdiction or re-run with the chosen LEI.`,
      });
      summary = `'${name}' does not identify a single entity; ${data.candidates.length} candidate(s) returned.`;
    }
  }

  const status: EdgarPulseStatus = findings.some((finding) => finding.severity === "error")
    ? "fail"
    : ambiguous
      ? "partial"
      : "pass";

  return buildReceipt({
    tool: "verify_lei_entity",
    target: { ...data.query, limit: input.limit },
    status,
    summary,
    data,
    findings,
    sources,
    notTested: input.lei
      ? NOT_TESTED
      : [
          ...NOT_TESTED,
          {
            item: "Parent entity names",
            reason: "Name search returns relationship links only; re-run with an LEI to resolve parents.",
          },
        ],
    timestampUtc: input.timestamp_utc,
  });
}
