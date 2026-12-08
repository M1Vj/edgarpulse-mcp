import {
  CORS_HEADERS,
  EdgarPulseError,
  InvalidInputError,
  MAX_REQUEST_BYTES,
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
  type ApifyPpeEventName,
  type EdgarPulseReceiptV1,
  type ToolExecutionOptions,
} from "../../../packages/core/src/index.ts";

export type ChargeEventFn = (eventName: ApifyPpeEventName, count: number, requestId?: string) => Promise<void> | void;

// Apify sends X-Actor-Request-ID; multi-tenant Standby runs cannot bill the caller without it.
function apifyRequestId(headers: Headers): string | undefined {
  return headers.get("x-actor-request-id") || headers.get("apify-request-id") || undefined;
}

export interface ApifyStandbyHandlerOptions extends ToolExecutionOptions {
  chargeEvent: ChargeEventFn;
}

export function createApifyStandbyHandler(options: ApifyStandbyHandlerOptions) {
  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const path = url.pathname;

      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      // Apify Standby readiness probe
      if (request.headers.get("x-apify-container-server-readiness-probe")) {
        return new Response("ok", { status: 200 });
      }

      if (request.method === "GET" && (path === "/" || path === "/health")) {
        return jsonResponse({
          service: SERVER_INFO.name,
          version: SERVER_INFO.version,
          runtime: "apify-standby",
          status: "ok",
          mcp_endpoint: `${url.origin}/mcp`,
          openapi: `${url.origin}/openapi.json`,
          pricing: Object.values(PRICING_CATALOG),
        });
      }

      if (request.method === "GET" && path === "/openapi.json") {
        return jsonResponse(buildOpenApiDocument(url.origin));
      }

      if (request.method === "GET" && path === "/.well-known/mcp.json") {
        return jsonResponse({
          name: SERVER_INFO.name,
          version: SERVER_INFO.version,
          protocolVersion: MCP_PROTOCOL_VERSION,
          transport: "streamable-http",
          endpoints: { mcp: `${url.origin}/mcp`, rest: `${url.origin}/v1/{tool}` },
          tools: TOOL_DEFINITIONS,
        });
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
          return jsonResponse({ error: "UNKNOWN_TOOL", message: `Unknown tool '${toolName}'.` }, 404);
        }
        try {
          const body = await readJsonBody(request);
          const receipt = await runTool(toolName, body, options);
          await options.chargeEvent(PRICING_CATALOG[toolName].apifyEvent, 1, apifyRequestId(request.headers));
          return jsonResponse(receipt);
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

        let chargeAttempts = 0;
        let chargeFailed = false;
        const rpcResponse = await handleMcpRequest(payload, {
          fetchImpl: options.fetchImpl,
          sleep: options.sleep,
          timeoutMs: options.timeoutMs,
          onToolSucceeded: async (toolName) => {
            chargeAttempts += 1;
            try {
              await options.chargeEvent(PRICING_CATALOG[toolName].apifyEvent, 1, apifyRequestId(request.headers));
            } catch (error) {
              chargeFailed = true;
              throw error;
            }
          },
        });

        if (rpcResponse === null) {
          return new Response(null, { status: 202, headers: CORS_HEADERS });
        }
        // A partly billed batch stays 200 so receipts already paid for are not discarded.
        return jsonResponse(rpcResponse, chargeFailed && chargeAttempts === 1 ? 402 : 200);
      }

      return jsonResponse({ error: "NOT_FOUND", message: `Route not found: ${request.method} ${path}` }, 404);
    },
  };
}

export interface SingleActorRunInput {
  tool: string;
  arguments: Record<string, unknown>;
}

export interface RunSingleActorOptions extends ToolExecutionOptions {
  input: SingleActorRunInput | null;
  chargeEvent: ChargeEventFn;
  pushData: (item: EdgarPulseReceiptV1) => Promise<void> | void;
}

export async function runSingleActorMode(options: RunSingleActorOptions): Promise<EdgarPulseReceiptV1> {
  const input = options.input;
  if (!input || typeof input !== "object" || typeof input.tool !== "string") {
    throw new InvalidInputError("Actor input must specify 'tool' and 'arguments'");
  }
  if (!isEdgarPulseToolName(input.tool)) {
    throw new InvalidInputError(`Unsupported tool: '${input.tool}'`);
  }

  const receipt = await runTool(input.tool, input.arguments ?? {}, options);
  await options.chargeEvent(PRICING_CATALOG[input.tool].apifyEvent, 1);
  await options.pushData(receipt);
  return receipt;
}

export interface ApifyChargeResult {
  eventChargeLimitReached?: boolean;
  chargedCount?: number;
  [key: string]: unknown;
}

export interface ApifySdkLike {
  Actor: {
    init: () => Promise<void>;
    exit: (message?: string) => Promise<void>;
    fail?: (message?: string) => Promise<void>;
    getInput: <T>() => Promise<T | null>;
    pushData: (data: unknown) => Promise<unknown>;
    charge: (params: {
      eventName: string;
      count?: number;
      requestId?: string;
    }) => Promise<ApifyChargeResult | null | undefined | void>;
  };
}

type Env = Record<string, string | undefined>;

export function isApifyProductionRuntime(env: Env = process.env): boolean {
  return (
    env["APIFY_IS_AT_HOME"] === "1" ||
    env["APIFY_META_ORIGIN"] === "STANDBY" ||
    Boolean(env["ACTOR_STANDBY_PORT"]) ||
    Boolean(env["ACTOR_WEB_SERVER_PORT"]) ||
    Boolean(env["APIFY_CONTAINER_PORT"])
  );
}

export function detectStandbyMode(env: Env = process.env): boolean {
  if (env["EDGARPULSE_ACTOR_MODE"] === "standby") return true;
  if (env["EDGARPULSE_ACTOR_MODE"] === "single-run") return false;
  if (env["APIFY_META_ORIGIN"]) return env["APIFY_META_ORIGIN"] === "STANDBY";
  return Boolean(env["ACTOR_STANDBY_PORT"] || env["ACTOR_WEB_SERVER_PORT"]);
}

export function resolveStandbyPort(env: Env = process.env): number {
  return Number(env["ACTOR_WEB_SERVER_PORT"] || env["ACTOR_STANDBY_PORT"] || env["APIFY_CONTAINER_PORT"] || 4321);
}

export function createApifyChargeEvent(sdk: ApifySdkLike | null, env: Env = process.env): ChargeEventFn {
  if (!sdk) {
    if (isApifyProductionRuntime(env)) {
      throw new Error(
        "Apify SDK ('apify') could not be loaded in Apify runtime; failing closed to prevent unbilled execution.",
      );
    }
    if (env["EDGARPULSE_APIFY_OFFLINE_DEV"] !== "1") {
      throw new Error(
        "Apify SDK ('apify') is unavailable; set EDGARPULSE_APIFY_OFFLINE_DEV=1 explicitly for offline dev no-op mode.",
      );
    }
    return async () => {};
  }

  if (!sdk.Actor || typeof sdk.Actor.charge !== "function") {
    throw new Error("Loaded Apify SDK does not expose Actor.charge(); failing closed to prevent unbilled execution.");
  }

  return async (eventName, count, requestId) => {
    let result: ApifyChargeResult | null | undefined | void;
    try {
      result = await sdk.Actor.charge({ eventName, count, ...(requestId ? { requestId } : {}) });
    } catch (error) {
      console.error(`Apify charge for '${eventName}' failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new EdgarPulseError(
        "APIFY_CHARGE_FAILED",
        `Apify pay-per-event charge failed for event '${eventName}'.`,
        402,
      );
    }
    if (result == null || typeof result !== "object") {
      throw new EdgarPulseError(
        "APIFY_CHARGE_UNCONFIRMED",
        `Apify pay-per-event charge returned an empty result for event '${eventName}'.`,
        402,
      );
    }
    if (typeof result.chargedCount !== "number" || !Number.isFinite(result.chargedCount)) {
      throw new EdgarPulseError(
        "APIFY_CHARGE_UNCONFIRMED",
        `Apify pay-per-event charge omitted a numeric chargedCount for event '${eventName}'.`,
        402,
      );
    }
    if (result.chargedCount < count) {
      throw new EdgarPulseError(
        result.eventChargeLimitReached === true ? "APIFY_CHARGE_LIMIT_REACHED" : "APIFY_CHARGE_UNDERCHARGED",
        `Apify pay-per-event charged ${result.chargedCount} of ${count} requested event(s) for '${eventName}'.`,
        402,
      );
    }
  };
}

async function loadApifySdk(): Promise<ApifySdkLike | null> {
  try {
    const moduleName = "apify";
    return (await import(moduleName)) as unknown as ApifySdkLike;
  } catch {
    return null;
  }
}

export interface StartActorEntrypointOptions extends ToolExecutionOptions {
  loadSdk?: () => Promise<ApifySdkLike | null>;
  env?: Env;
  offlineInput?: SingleActorRunInput | null;
  serve?: (port: number, fetch: (request: Request) => Promise<Response>) => void;
}

export async function startActorEntrypoint(options: StartActorEntrypointOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  const sdk = await (options.loadSdk ?? loadApifySdk)();
  const chargeEvent = createApifyChargeEvent(sdk, env);
  const execution: ToolExecutionOptions = {
    fetchImpl: options.fetchImpl,
    sleep: options.sleep,
    timeoutMs: options.timeoutMs,
  };

  if (sdk) {
    await sdk.Actor.init();
  }

  if (detectStandbyMode(env)) {
    const port = resolveStandbyPort(env);
    const handler = createApifyStandbyHandler({ ...execution, chargeEvent });
    if (options.serve) {
      options.serve(port, (request) => handler.fetch(request));
    } else {
      Bun.serve({
        port,
        maxRequestBodySize: MAX_REQUEST_BYTES,
        idleTimeout: 120,
        fetch: (request) => handler.fetch(request),
      });
    }
    console.log(`EdgarPulse MCP Standby server listening on port ${port}`);
    return;
  }

  try {
    const input = sdk ? await sdk.Actor.getInput<SingleActorRunInput>() : (options.offlineInput ?? null);
    await runSingleActorMode({
      ...execution,
      input,
      chargeEvent,
      pushData: async (receipt) => {
        if (sdk) {
          await sdk.Actor.pushData(receipt);
        } else {
          console.log(JSON.stringify(receipt, null, 2));
        }
      },
    });
  } catch (error) {
    if (sdk && typeof sdk.Actor.fail === "function") {
      await sdk.Actor.fail(error instanceof Error ? error.message : String(error));
    }
    throw error;
  }

  if (sdk) {
    await sdk.Actor.exit();
  }
}

if (import.meta.main) {
  startActorEntrypoint().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
