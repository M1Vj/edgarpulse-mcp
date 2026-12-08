import { canonicalizeJson } from "./receipt.ts";
import { lookupCompanyFilings } from "./tools/companyFilings.ts";
import { screenRecent8kEvents } from "./tools/eightKEvents.ts";
import { verifyLeiEntity } from "./tools/leiEntity.ts";
import { extractXbrlFinancials, FINANCIAL_METRIC_NAMES } from "./tools/xbrlFinancials.ts";
import {
  EdgarPulseError,
  InvalidInputError,
  type EdgarPulseReceiptV1,
  type EdgarPulseToolName,
  type ToolExecutionOptions,
} from "./types.ts";
import {
  DEFAULT_FORM_TYPES,
  parseExtractXbrlFinancialsInput,
  parseLookupCompanyFilingsInput,
  parseScreenRecent8kEventsInput,
  parseVerifyLeiEntityInput,
} from "./validation.ts";

export const SERVER_INFO = {
  name: "edgarpulse-mcp",
  version: "1.0.0",
} as const;

export const MCP_PROTOCOL_VERSION = "2025-03-26" as const;
export const MAX_BATCH_REQUESTS = 10;

export interface McpToolDefinition {
  name: EdgarPulseToolName;
  title: string;
  description: string;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: true;
  };
  inputSchema: Record<string, unknown>;
}

const ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const COMPANY_PROPERTY = {
  type: "string",
  description: "Stock ticker (AAPL, BRK-B) or SEC CIK of up to 10 digits.",
};

const TIMESTAMP_PROPERTY = {
  type: "string",
  description: "Optional ISO-8601 UTC timestamp override for reproducible receipts.",
};

function objectSchema(properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    ...(required.length > 0 ? { required } : {}),
    properties: { ...properties, timestamp_utc: TIMESTAMP_PROPERTY },
  };
}

export const TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: "lookup_company_filings",
    title: "Look Up SEC Company Filings",
    description:
      "Resolve a ticker or CIK and return SEC company metadata plus recent filings (10-K, 10-Q, 8-K, Form 4 and others) with canonical EDGAR archive URLs.",
    annotations: ANNOTATIONS,
    inputSchema: objectSchema(
      {
        ticker_or_cik: COMPANY_PROPERTY,
        form_types: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          items: { type: "string" },
          default: DEFAULT_FORM_TYPES,
          description: "Exact SEC form types to include.",
        },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
      ["ticker_or_cik"],
    ),
  },
  {
    name: "extract_xbrl_financials",
    title: "Extract XBRL Financial Time Series",
    description:
      "Normalized annual and quarterly US-GAAP series (revenue, net income, assets, debt, diluted EPS and more) from SEC XBRL company facts, with tag, filing date and accession for every value.",
    annotations: ANNOTATIONS,
    inputSchema: objectSchema(
      {
        ticker_or_cik: COMPANY_PROPERTY,
        metrics: {
          type: "array",
          minItems: 1,
          items: { type: "string", enum: FINANCIAL_METRIC_NAMES },
          description: "Defaults to all metrics.",
        },
        years: { type: "integer", minimum: 1, maximum: 15, default: 5 },
        quarters: { type: "integer", minimum: 0, maximum: 20, default: 8 },
      },
      ["ticker_or_cik"],
    ),
  },
  {
    name: "screen_recent_8k_events",
    title: "Screen Recent 8-K Events",
    description:
      "Map a company's recent 8-K Item codes to structured event and risk flags such as cybersecurity incidents, restatements, auditor changes and officer departures.",
    annotations: ANNOTATIONS,
    inputSchema: objectSchema(
      {
        ticker_or_cik: COMPANY_PROPERTY,
        since: { type: "string", description: "Only filings on or after this date (YYYY-MM-DD)." },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
      ["ticker_or_cik"],
    ),
  },
  {
    name: "verify_lei_entity",
    title: "Verify LEI Legal Entity",
    description:
      "Check a Legal Entity Identifier against GLEIF: registration status, jurisdiction, addresses, renewal dates and direct/ultimate parents. Provide exactly one of 'lei' or 'legal_name'.",
    annotations: ANNOTATIONS,
    inputSchema: objectSchema({
      lei: { type: "string", description: "20-character LEI." },
      legal_name: { type: "string", description: "Legal entity name to search." },
      jurisdiction: { type: "string", description: "Optional ISO 3166 filter for name search, e.g. US-DE." },
      limit: { type: "integer", minimum: 1, maximum: 10, default: 5 },
    }),
  },
];

export const TOOL_NAMES: readonly EdgarPulseToolName[] = TOOL_DEFINITIONS.map((tool) => tool.name);

export function isEdgarPulseToolName(value: string): value is EdgarPulseToolName {
  return (TOOL_NAMES as readonly string[]).includes(value);
}

export async function runTool(
  name: EdgarPulseToolName,
  args: unknown,
  options: ToolExecutionOptions = {},
): Promise<EdgarPulseReceiptV1> {
  switch (name) {
    case "lookup_company_filings":
      return lookupCompanyFilings(parseLookupCompanyFilingsInput(args), options);
    case "extract_xbrl_financials":
      return extractXbrlFinancials(parseExtractXbrlFinancialsInput(args), options);
    case "screen_recent_8k_events":
      return screenRecent8kEvents(parseScreenRecent8kEventsInput(args), options);
    case "verify_lei_entity":
      return verifyLeiEntity(parseVerifyLeiEntityInput(args), options);
    default: {
      const exhaustive: never = name;
      throw new InvalidInputError(`Unknown tool: ${String(exhaustive)}`);
    }
  }
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface McpHandlerOptions extends ToolExecutionOptions {
  onToolSucceeded?: (
    tool: EdgarPulseToolName,
    receipt: EdgarPulseReceiptV1,
    meta: { batchIndex: number },
  ) => Promise<void> | void;
}

function rpcError(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

async function handleSingleMcpRequest(
  payload: unknown,
  options: McpHandlerOptions,
  batchIndex: number,
): Promise<JsonRpcResponse | null> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return rpcError(null, -32600, "Invalid JSON-RPC request object");
  }

  const request = payload as Record<string, unknown>;
  const hasId = request["id"] !== undefined;
  const id = hasId ? (request["id"] as string | number | null) : null;
  const method = request["method"];

  if (request["jsonrpc"] !== "2.0" || typeof method !== "string") {
    return rpcError(id, -32600, "Request must specify jsonrpc: '2.0' and string method");
  }

  // JSON-RPC 2.0 & MCP 2025-03-26: an object without "id" is a notification and gets no response.
  if (!hasId) {
    return null;
  }

  const result = (value: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result: value });

  if (method === "ping" || method.startsWith("notifications/")) {
    return result({});
  }
  if (method === "initialize") {
    return result({
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
    });
  }
  if (method === "tools/list") {
    return result({ tools: TOOL_DEFINITIONS });
  }
  if (method !== "tools/call") {
    return rpcError(id, -32601, `Method not found: '${method}'`);
  }

  const params = request["params"] as Record<string, unknown> | undefined;
  const toolName = params?.["name"];
  if (typeof toolName !== "string") {
    return rpcError(id, -32602, "tools/call requires params.name string");
  }
  if (!isEdgarPulseToolName(toolName)) {
    return rpcError(id, -32602, `Unknown tool: '${toolName}'`);
  }

  try {
    const receipt = await runTool(toolName, params!["arguments"] ?? {}, options);
    await options.onToolSucceeded?.(toolName, receipt, { batchIndex });
    return result({
      content: [{ type: "text", text: canonicalizeJson(receipt) }],
      structuredContent: receipt,
      isError: false,
    });
  } catch (error) {
    if (error instanceof EdgarPulseError) {
      return result({
        content: [{ type: "text", text: JSON.stringify({ error: error.code, message: error.message }) }],
        isError: true,
      });
    }
    return rpcError(id, -32603, "Internal error");
  }
}

export async function handleMcpRequest(
  payload: unknown,
  options: McpHandlerOptions = {},
): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  if (!Array.isArray(payload)) {
    return handleSingleMcpRequest(payload, options, 0);
  }
  if (payload.length === 0 || payload.length > MAX_BATCH_REQUESTS) {
    return rpcError(null, -32600, `Invalid Request: batch must contain 1 to ${MAX_BATCH_REQUESTS} requests`);
  }
  const responses: JsonRpcResponse[] = [];
  for (let i = 0; i < payload.length; i++) {
    const response = await handleSingleMcpRequest(payload[i], options, i);
    if (response !== null) responses.push(response);
  }
  return responses.length > 0 ? responses : null;
}
