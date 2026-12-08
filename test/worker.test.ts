import { beforeEach, describe, expect, test } from "bun:test";
import { createWorkerHandler } from "../apps/worker/src/index.ts";
import type { PaymentRequiredPayload, WorkerEnv } from "../apps/worker/src/paymentGate.ts";
import { PRICING_CATALOG, TOOL_NAMES, sha256Hex, type FetchLike } from "../packages/core/src/index.ts";
import { LEI_CHILD, jsonOk, mockFetch, resetState, type Route } from "./fixtures.ts";

beforeEach(resetState);

const API_KEY = "test-key";
const env = async (mode = "hybrid"): Promise<WorkerEnv> => ({
  EDGARPULSE_PAYMENT_MODE: mode,
  EDGARPULSE_API_KEYS_SHA256: await sha256Hex(API_KEY),
  EDGARPULSE_X402_PAY_TO: "0xabc",
  EDGARPULSE_X402_FACILITATOR_URL: "https://facilitator.example/",
});

function worker(route?: Route, facilitator: { verify?: unknown; settle?: unknown } = {}) {
  const facilitatorCalls: string[] = [];
  const upstream = mockFetch(route);
  const facilitatorFetchImpl: FetchLike = async (url) => {
    facilitatorCalls.push(url);
    return url.endsWith("/verify")
      ? jsonOk(facilitator.verify ?? { isValid: true })
      : jsonOk(facilitator.settle ?? { success: true, transaction: "0xfeed" });
  };
  const handler = createWorkerHandler({ ...upstream.options, facilitatorFetchImpl });
  const send = (path: string, body: unknown, headers: Record<string, string>, environment: WorkerEnv) =>
    handler.fetch(
      new Request(`https://worker.example${path}`, { method: "POST", headers, body: JSON.stringify(body) }),
      environment,
    );
  const get = (path: string, environment: WorkerEnv = {}) =>
    handler.fetch(new Request(`https://worker.example${path}`), environment);
  return { send, get, facilitatorCalls, upstream };
}

function signature(amount: string): string {
  return btoa(
    JSON.stringify({
      x402Version: 2,
      accepted: {
        scheme: "exact",
        network: "eip155:8453",
        amount,
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        payTo: "0xabc",
      },
      payload: { signature: "0x1" },
    }),
  );
}

const paid = (tool: keyof typeof PRICING_CATALOG) => ({
  "PAYMENT-SIGNATURE": signature(PRICING_CATALOG[tool].usdcAtomicAmount),
});

const mcpCall = (id: number, name: string, args: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

describe("Cloudflare Worker", () => {
  test("serves health, discovery and OpenAPI 3.0.2 without payment", async () => {
    const server = worker();
    expect(((await (await server.get("/health")).json()) as { payment_mode: string }).payment_mode).toBe("hybrid");
    const manifest = (await (await server.get("/.well-known/mcp.json")).json()) as { tools: unknown[] };
    expect(manifest.tools).toHaveLength(4);
    const openapi = (await (await server.get("/openapi.json")).json()) as {
      openapi: string;
      servers: Array<{ url: string }>;
      paths: Record<string, unknown>;
    };
    expect(openapi.openapi).toBe("3.0.2");
    expect(openapi.servers[0]!.url).toBe("https://worker.example");
    expect(Object.keys(openapi.paths)).toEqual(["/health", ...TOOL_NAMES.map((name) => `/v1/${name}`)]);
    const getMcp = await server.get("/mcp");
    expect(getMcp.status).toBe(405);
    expect(getMcp.headers.get("Allow")).toBe("POST");
    expect(server.upstream.requests).toEqual([]);
  });

  test("fails closed with an exact x402 v2 402 when unpaid, even with no configuration", async () => {
    const server = worker();
    for (const tool of TOOL_NAMES) {
      const response = await server.send(`/v1/${tool}`, {}, {}, {});
      expect(response.status).toBe(402);
      const body = (await response.json()) as PaymentRequiredPayload;
      expect(body.accepts[0].amount).toBe(PRICING_CATALOG[tool].usdcAtomicAmount);
      expect(JSON.parse(atob(response.headers.get("PAYMENT-REQUIRED")!))).toEqual(body);
    }
    expect(server.upstream.requests).toEqual([]);
  });

  test("accepts API keys and returns 401 in api_key mode", async () => {
    const server = worker();
    const keyHeaders: Array<Record<string, string>> = [
      { Authorization: `Bearer ${API_KEY}` },
      { "X-API-Key": API_KEY },
    ];
    for (const headers of keyHeaders) {
      const response = await server.send("/v1/verify_lei_entity", { lei: LEI_CHILD }, headers, await env("api_key"));
      expect(response.status).toBe(200);
    }
    const wrong = await server.send(
      "/v1/verify_lei_entity",
      { lei: LEI_CHILD },
      { "X-API-Key": "nope" },
      await env("api_key"),
    );
    expect(wrong.status).toBe(401);
    const missing = await server.send("/v1/verify_lei_entity", {}, {}, await env("api_key"));
    expect(missing.status).toBe(401);
    expect(server.facilitatorCalls).toEqual([]);
  });

  test("verifies, executes, then settles an x402 payment", async () => {
    const server = worker();
    const response = await server.send(
      "/v1/verify_lei_entity",
      { lei: LEI_CHILD },
      paid("verify_lei_entity"),
      await env(),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("PAYMENT-RESPONSE")).toBeTruthy();
    expect(server.facilitatorCalls).toEqual([
      "https://facilitator.example/verify",
      "https://facilitator.example/settle",
    ]);
  });

  test("rejects an underpriced signature before calling the facilitator", async () => {
    const server = worker();
    const response = await server.send(
      "/v1/extract_xbrl_financials",
      { ticker_or_cik: "TEST" },
      paid("verify_lei_entity"),
      await env(),
    );
    expect(response.status).toBe(402);
    expect(server.facilitatorCalls).toEqual([]);
  });

  test("never settles on invalid input or upstream failure", async () => {
    const server = worker((url) => (url.includes("submissions") ? new Response("", { status: 503 }) : undefined));
    const invalid = await server.send(
      "/v1/lookup_company_filings",
      {},
      paid("lookup_company_filings"),
      await env(),
    );
    expect(invalid.status).toBe(400);
    const outage = await server.send(
      "/v1/lookup_company_filings",
      { ticker_or_cik: "TEST" },
      paid("lookup_company_filings"),
      await env(),
    );
    expect(outage.status).toBe(502);
    const mcpOutage = await server.send(
      "/mcp",
      mcpCall(1, "lookup_company_filings", { ticker_or_cik: "TEST" }),
      paid("lookup_company_filings"),
      await env(),
    );
    expect(((await mcpOutage.json()) as { result: { isError: boolean } }).result.isError).toBe(true);
    expect(server.facilitatorCalls.filter((url) => url.endsWith("/settle"))).toEqual([]);
  });

  test("withholds data when verification or settlement is not confirmed", async () => {
    for (const facilitator of [{ verify: { isValid: false } }, { settle: { success: true } }]) {
      resetState();
      const server = worker(undefined, facilitator);
      for (const [path, body] of [
        ["/v1/verify_lei_entity", { lei: LEI_CHILD }],
        ["/mcp", mcpCall(1, "verify_lei_entity", { lei: LEI_CHILD })],
      ] as const) {
        const response = await server.send(path, body, paid("verify_lei_entity"), await env());
        expect(response.status).toBe(402);
        expect(await response.text()).not.toContain("receipt_sha256");
      }
    }
  });

  test("gates MCP tool calls but leaves handshake methods free; one x402 payment covers one call", async () => {
    const server = worker();
    const init = await server.send("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize" }, {}, await env());
    expect(init.status).toBe(200);
    const unpaid = await server.send("/mcp", mcpCall(1, "verify_lei_entity", { lei: LEI_CHILD }), {}, await env());
    expect(unpaid.status).toBe(402);

    const two = [
      mcpCall(1, "verify_lei_entity", { lei: LEI_CHILD }),
      mcpCall(2, "extract_xbrl_financials", { ticker_or_cik: "TEST" }),
    ];
    const limited = await server.send("/mcp", two, paid("verify_lei_entity"), await env());
    expect(limited.status).toBe(400);
    const keyless = await server.send("/mcp", two, {}, await env("api_key"));
    expect(keyless.status).toBe(401);
    expect(server.upstream.requests).toEqual([]);

    const keyed = await server.send("/mcp", two, { "X-API-Key": API_KEY }, await env());
    expect(keyed.status).toBe(200);
    expect((await keyed.json()) as unknown[]).toHaveLength(2);
    const notification = await server.send(
      "/mcp",
      { jsonrpc: "2.0", method: "notifications/initialized" },
      {},
      await env(),
    );
    expect(notification.status).toBe(202);
  });

  test("payment mode 'disabled' runs without credentials", async () => {
    const server = worker();
    const response = await server.send("/v1/verify_lei_entity", { lei: LEI_CHILD }, {}, await env("disabled"));
    expect(response.status).toBe(200);
  });
});
