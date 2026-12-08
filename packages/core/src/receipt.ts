import type {
  EdgarPulseFinding,
  EdgarPulseReceiptV1,
  EdgarPulseStatus,
  EdgarPulseToolName,
  FindingSeverity,
  NotTestedItem,
  UpstreamSource,
} from "./types.ts";

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  error: 0,
  warning: 1,
  info: 2,
};

function serializeCanonicalJson(value: unknown): string | undefined {
  if (value === null) {
    return "null";
  }

  if (typeof value === "object" && typeof (value as { toJSON?: unknown }).toJSON === "function") {
    return serializeCanonicalJson((value as { toJSON: () => unknown }).toJSON());
  }

  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      return Number.isFinite(value) ? JSON.stringify(value) : "null";
    case "string":
      return JSON.stringify(value);
    case "bigint":
      throw new TypeError("Do not know how to serialize a BigInt");
    case "object": {
      if (Array.isArray(value)) {
        const items: string[] = [];
        for (let i = 0; i < value.length; i++) {
          items.push(serializeCanonicalJson(value[i]) ?? "null");
        }
        return `[${items.join(",")}]`;
      }

      const record = value as Record<string, unknown>;
      const parts: string[] = [];
      for (const key of Object.keys(record).sort()) {
        const serialized = serializeCanonicalJson(record[key]);
        if (serialized !== undefined) {
          parts.push(`${JSON.stringify(key)}:${serialized}`);
        }
      }
      return `{${parts.join(",")}}`;
    }
    default:
      return undefined;
  }
}

export function canonicalizeJson(value: unknown): string {
  return serializeCanonicalJson(value) ?? "null";
}

export async function sha256Hex(input: string | Uint8Array<ArrayBuffer>): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortFindings(findings: readonly EdgarPulseFinding[]): EdgarPulseFinding[] {
  return [...findings].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      compare(a.id, b.id) ||
      compare(a.locator, b.locator),
  );
}

export interface BuildReceiptParams<TData> {
  tool: EdgarPulseToolName;
  target: unknown;
  status: EdgarPulseStatus;
  summary: string;
  data: TData;
  findings: EdgarPulseFinding[];
  sources: UpstreamSource[];
  notTested: NotTestedItem[];
  timestampUtc?: string;
}

const COMMON_NOT_TESTED: NotTestedItem[] = [
  {
    item: "Receipt authorship",
    reason: "receipt_sha256 detects modification of this document; it is not a digital signature.",
  },
];

export async function buildReceipt<TData>(
  params: BuildReceiptParams<TData>,
): Promise<EdgarPulseReceiptV1<TData>> {
  const uniqueSources = new Map(params.sources.map((source) => [source.url, source]));
  const unsigned: Omit<EdgarPulseReceiptV1<TData>, "receipt_sha256"> = {
    schema_version: "edgarpulse_receipt_v1",
    tool: params.tool,
    timestamp_utc: params.timestampUtc ?? new Date().toISOString(),
    target_hash: await sha256Hex(canonicalizeJson(params.target)),
    status: params.status,
    summary: params.summary,
    data: params.data,
    findings: sortFindings(params.findings),
    sources: [...uniqueSources.values()].sort((a, b) => compare(a.url, b.url)),
    not_tested: [...params.notTested, ...COMMON_NOT_TESTED],
  };
  return { ...unsigned, receipt_sha256: await sha256Hex(canonicalizeJson(unsigned)) };
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function verifyReceiptHash(receipt: EdgarPulseReceiptV1): Promise<boolean> {
  const { receipt_sha256: provided, ...unsigned } = receipt;
  if (typeof provided !== "string" || !/^[a-f0-9]{64}$/.test(provided)) {
    return false;
  }
  return constantTimeEqual(await sha256Hex(canonicalizeJson(unsigned)), provided);
}
