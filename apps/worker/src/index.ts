import {
  CORS_HEADERS,
  MAX_BATCH_REQUESTS,
  MCP_PROTOCOL_VERSION,
  PRICING_CATALOG,
  SERVER_INFO,
  TOOL_DEFINITIONS,
  buildOpenApiDocument,
  errorResponse,
  handleMcpRequest,
  isEdgarPulseToolName,
  jsonResponse,
  readJsonBody,
  runTool,
  type EdgarPulseToolName,
  type FetchLike,
  type ToolExecutionOptions,
} from "../../../packages/core/src/index.ts";
import {
  evaluatePaymentGate,
  hasValidApiKeyHeader,
  resolvePaymentMode,
  settleX402Payment,
  type WorkerEnv,
  type X402SettlementContext,
} from "./paymentGate.ts";

export interface CreateWorkerHandlerOptions extends ToolExecutionOptions {
  facilitatorFetchImpl?: FetchLike;
}

export function buildDiscoveryManifest(origin: string) {
  return {
    name: SERVER_INFO.name,
    version: SERVER_INFO.version,
    protocolVersion: MCP_PROTOCOL_VERSION,
    description:
      "SEC EDGAR filings, XBRL financials, 8-K event flags and GLEIF LEI verification with SHA-256 receipts.",
    transport: "streamable-http",
    endpoints: {
      mcp: `${origin}/mcp`,
      rest: `${origin}/v1/{tool}`,
      openapi: `${origin}/openapi.json`,
      health: `${origin}/health`,
    },
    pricing: Object.values(PRICING_CATALOG),
    tools: TOOL_DEFINITIONS,
  };
}

function extractMcpToolCalls(payload: unknown): Array<{ batchIndex: number; tool: EdgarPulseToolName }> {
  const items = Array.isArray(payload) ? payload.slice(0, MAX_BATCH_REQUESTS) : [payload];
  const calls: Array<{ batchIndex: number; tool: EdgarPulseToolName }> = [];
  items.forEach((item, batchIndex) => {
    if (!item || typeof item !== "object") return;
    const request = item as Record<string, unknown>;
    if (request["id"] === undefined || request["jsonrpc"] !== "2.0" || request["method"] !== "tools/call") return;
    const params = request["params"] as Record<string, unknown> | undefined;
    const name = params?.["name"];
    if (typeof name === "string" && isEdgarPulseToolName(name)) {
      calls.push({ batchIndex, tool: name });
    }
  });
  return calls;
}

export function createWorkerHandler(options: CreateWorkerHandlerOptions = {}) {
  const execution: ToolExecutionOptions = {
    fetchImpl: options.fetchImpl,
    sleep: options.sleep,
    timeoutMs: options.timeoutMs,
  };

  return {
    async fetch(request: Request, env: WorkerEnv = {}): Promise<Response> {
      const url = new URL(request.url);
      const path = url.pathname;

      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      if (request.method === "GET" && (path === "/" || path === "/health")) {
        return jsonResponse({
          service: SERVER_INFO.name,
          version: SERVER_INFO.version,
          status: "ok",
          payment_mode: resolvePaymentMode(env),
          discovery: `${url.origin}/.well-known/mcp.json`,
          openapi: `${url.origin}/openapi.json`,
          mcp_endpoint: `${url.origin}/mcp`,
          pricing: Object.values(PRICING_CATALOG),
        });
      }

      if (request.method === "GET" && path === "/openapi.json") {
        return jsonResponse(buildOpenApiDocument(url.origin));
      }

      if (request.method === "GET" && path === "/.well-known/mcp.json") {
        return jsonResponse(buildDiscoveryManifest(url.origin));
      }

      if (path === "/mcp" && request.method !== "POST") {
        return jsonResponse(
          { error: "METHOD_NOT_ALLOWED", message: "Streamable HTTP MCP endpoint requires POST /mcp." },
          405,
          { Allow: "POST" },
        );
      }

      if (request.method === "POST" && path.startsWith("/v1/")) {
        const toolName = path.slice("/v1/".length);
        if (!isEdgarPulseToolName(toolName)) {
          return jsonResponse(
            {
              error: "UNKNOWN_TOOL",
              message: `Unknown tool '${toolName}'.`,
              available_tools: TOOL_DEFINITIONS.map((tool) => tool.name),
            },
            404,
          );
        }

        try {
          const body = await readJsonBody(request);
          const gate = await evaluatePaymentGate({
            request,
            tool: toolName,
            env,
            facilitatorFetchImpl: options.facilitatorFetchImpl,
          });
          if (!gate.allowed) return gate.response!;

          const receipt = await runTool(toolName, body, execution);
          const headers: Record<string, string> = {};
          if (gate.settlement) {
            const settlement = await settleX402Payment(gate.settlement);
            if (!settlement.settled) return settlement.response;
            headers["PAYMENT-RESPONSE"] = settlement.paymentResponseHeader;
          }
          return jsonResponse(receipt, 200, headers);
        } catch (error) {
          return errorResponse(error);
        }
      }

      if (request.method === "POST" && path === "/mcp") {
        let payload: unknown;
        try {
          payload = await readJsonBody(request);
        } catch {
          return jsonResponse(
            { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: invalid or oversized body." } },
            400,
          );
        }

        let pendingSettlement: X402SettlementContext | undefined;
        let paidBatchIndex: number | undefined;
        const toolCalls = extractMcpToolCalls(payload);
        const mode = resolvePaymentMode(env);
        const oversizedBatch = Array.isArray(payload) && payload.length > MAX_BATCH_REQUESTS;
        if (mode !== "disabled" && !oversizedBatch && toolCalls.length > 0) {
          const first = toolCalls[0]!;
          const keyed =
            (mode === "api_key" || mode === "hybrid") && (await hasValidApiKeyHeader(request.headers, env));
          if (!keyed && toolCalls.length > 1 && mode !== "api_key") {
            return jsonResponse(
              {
                error: "BATCH_PAID_CALL_LIMIT",
                message: "One x402 payment covers one tools/call; send separate requests or use an API key.",
              },
              400,
            );
          }
          const gate = await evaluatePaymentGate({
            request,
            tool: first.tool,
            env,
            facilitatorFetchImpl: options.facilitatorFetchImpl,
          });
          if (!gate.allowed) return gate.response!;
          pendingSettlement = gate.settlement;
          paidBatchIndex = first.batchIndex;
        }

        let paidToolSucceeded = false;
        const rpcResponse = await handleMcpRequest(payload, {
          ...execution,
          onToolSucceeded: (_tool, _receipt, meta) => {
            if (meta.batchIndex === paidBatchIndex) paidToolSucceeded = true;
          },
        });
        if (rpcResponse === null) {
          return new Response(null, { status: 202, headers: CORS_HEADERS });
        }
        const headers: Record<string, string> = {};
        if (pendingSettlement && paidToolSucceeded) {
          const settlement = await settleX402Payment(pendingSettlement);
          if (!settlement.settled) return settlement.response;
          headers["PAYMENT-RESPONSE"] = settlement.paymentResponseHeader;
        }
        return jsonResponse(rpcResponse, 200, headers);
      }

      return jsonResponse({ error: "NOT_FOUND", message: `Route not found: ${request.method} ${path}` }, 404);
    },
  };
}

export default createWorkerHandler();
