import { beforeEach, describe, expect, test } from "bun:test";
import {
  createApifyChargeEvent,
  createApifyStandbyHandler,
  detectStandbyMode,
  resolveStandbyPort,
  startActorEntrypoint,
  type ApifySdkLike,
  type ChargeEventFn,
} from "../apps/apify-actor/src/main.ts";
import { verifyReceiptHash, type EdgarPulseReceiptV1 } from "../packages/core/src/index.ts";
import { LEI_CHILD, mockFetch, resetState, type Route } from "./fixtures.ts";

beforeEach(resetState);

function standby(route?: Route, chargeEvent?: ChargeEventFn) {
  const charges: string[] = [];
  const handler = createApifyStandbyHandler({
    ...mockFetch(route).options,
    chargeEvent: chargeEvent ?? ((eventName) => void charges.push(eventName)),
  });
  const post = (path: string, body: unknown) =>
    handler.fetch(
      new Request(`http://localhost:4321${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  const get = (path: string, headers: Record<string, string> = {}) =>
    handler.fetch(new Request(`http://localhost:4321${path}`, { headers }));
  return { charges, post, get };
}

const mcpCall = (name: string, args: unknown) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args },
});

describe("Apify pay-per-event Actor", () => {
  test("pinned apify SDK exposes the Actor methods used", async () => {
    const { Actor } = await import("apify");
    for (const method of ["init", "exit", "fail", "getInput", "pushData", "charge"] as const) {
      expect(typeof Actor[method]).toBe("function");
    }
  });

  test("charges the mapped event once per successful REST or MCP call", async () => {
    const server = standby();
    const cases: Array<[string, unknown, string]> = [
      ["lookup_company_filings", { ticker_or_cik: "TEST" }, "sec-filings-lookup"],
      ["extract_xbrl_financials", { ticker_or_cik: "TEST" }, "sec-xbrl-financials"],
      ["screen_recent_8k_events", { ticker_or_cik: "TEST" }, "sec-8k-events"],
      ["verify_lei_entity", { lei: LEI_CHILD }, "gleif-lei-verify"],
    ];
    for (const [tool, args, event] of cases) {
      const response = await server.post(`/v1/${tool}`, args);
      expect(response.status).toBe(200);
      expect(await verifyReceiptHash((await response.json()) as EdgarPulseReceiptV1)).toBe(true);
      expect(server.charges.at(-1)).toBe(event);
    }
    await server.post("/mcp", mcpCall("verify_lei_entity", { lei: LEI_CHILD }));
    expect(server.charges).toHaveLength(5);
  });

  test("never charges for probes, discovery, invalid input or upstream failure", async () => {
    const server = standby((url) =>
      url.includes("companyfacts")
        ? new Response("", { status: 500 })
        : url.includes("gleif")
          ? new Promise<Response>(() => {}).then(() => new Response())
          : undefined,
    );
    expect((await server.get("/", { "x-apify-container-server-readiness-probe": "1" })).status).toBe(200);
    expect((await server.get("/health")).status).toBe(200);
    expect((await server.get("/openapi.json")).status).toBe(200);
    expect((await server.get("/.well-known/mcp.json")).status).toBe(200);
    const getMcp = await server.get("/mcp");
    expect(getMcp.status).toBe(405);
    expect(getMcp.headers.get("Allow")).toBe("POST");
    expect((await server.post("/mcp", { jsonrpc: "2.0", method: "ping" })).status).toBe(202);
    await server.post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect((await server.post("/v1/lookup_company_filings", {})).status).toBe(400);
    expect((await server.post("/v1/lookup_company_filings", "{bad")).status).toBe(400);
    expect((await server.post("/v1/lookup_company_filings", "x".repeat(70_000))).status).toBe(400);
    expect((await server.post("/v1/lookup_company_filings", { ticker_or_cik: "NOPE" })).status).toBe(400);
    expect((await server.post("/v1/extract_xbrl_financials", { ticker_or_cik: "TEST" })).status).toBe(502);
    expect((await server.post("/v1/unknown_tool", {})).status).toBe(404);
    const failed = await server.post("/mcp", mcpCall("extract_xbrl_financials", { ticker_or_cik: "TEST" }));
    expect(((await failed.json()) as { result: { isError: boolean } }).result.isError).toBe(true);
    expect(server.charges).toEqual([]);
  });

  test("fails closed with 402 and withholds data when the charge is not confirmed", async () => {
    const outcomes: Array<[unknown, string]> = [
      [null, "APIFY_CHARGE_UNCONFIRMED"],
      [{}, "APIFY_CHARGE_UNCONFIRMED"],
      [{ chargedCount: 0 }, "APIFY_CHARGE_UNDERCHARGED"],
      [{ chargedCount: 0, eventChargeLimitReached: true }, "APIFY_CHARGE_LIMIT_REACHED"],
    ];
    for (const [result, code] of outcomes) {
      const sdk = { Actor: { charge: async () => result } } as unknown as ApifySdkLike;
      const server = standby(undefined, createApifyChargeEvent(sdk, {}));
      const rest = await server.post("/v1/verify_lei_entity", { lei: LEI_CHILD });
      expect(rest.status).toBe(402);
      const restBody = (await rest.json()) as Record<string, unknown>;
      expect(restBody["error"]).toBe(code);
      expect(restBody["receipt_sha256"]).toBeUndefined();

      const mcp = await server.post("/mcp", mcpCall("verify_lei_entity", { lei: LEI_CHILD }));
      expect(mcp.status).toBe(402);
      const body = (await mcp.json()) as { result: { isError: boolean; structuredContent?: unknown } };
      expect(body.result.isError).toBe(true);
      expect(body.result.structuredContent).toBeUndefined();
    }
  });

  test("delivers the receipt on the final budgeted unit", async () => {
    const sdk = {
      Actor: { charge: async () => ({ chargedCount: 1, eventChargeLimitReached: true }) },
    } as unknown as ApifySdkLike;
    const server = standby(undefined, createApifyChargeEvent(sdk, {}));
    expect((await server.post("/v1/verify_lei_entity", { lei: LEI_CHILD })).status).toBe(200);
  });

  function fakeSdk(input: unknown) {
    const log: string[] = [];
    const sdk: ApifySdkLike = {
      Actor: {
        init: async () => void log.push("init"),
        exit: async () => void log.push("exit"),
        fail: async () => void log.push("fail"),
        getInput: async () => input as never,
        pushData: async () => void log.push("push"),
        charge: async ({ eventName }) => {
          log.push(`charge:${eventName}`);
          return { chargedCount: 1 };
        },
      },
    };
    return { sdk, log };
  }

  test("single run charges, then stores the receipt, then exits", async () => {
    const { sdk, log } = fakeSdk({ tool: "verify_lei_entity", arguments: { lei: LEI_CHILD } });
    await startActorEntrypoint({ ...mockFetch().options, env: {}, loadSdk: async () => sdk });
    expect(log).toEqual(["init", "charge:gleif-lei-verify", "push", "exit"]);
  });

  test("single run failure calls fail(), not exit(), and charges nothing", async () => {
    const { sdk, log } = fakeSdk({ tool: "lookup_company_filings", arguments: {} });
    await expect(
      startActorEntrypoint({ ...mockFetch().options, env: {}, loadSdk: async () => sdk }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(log).toEqual(["init", "fail"]);
  });

  test("detects mode and port, and refuses to run unbilled without the SDK", async () => {
    expect(detectStandbyMode({ APIFY_META_ORIGIN: "STANDBY" })).toBe(true);
    expect(detectStandbyMode({ APIFY_META_ORIGIN: "API", ACTOR_WEB_SERVER_PORT: "4321" })).toBe(false);
    expect(detectStandbyMode({ EDGARPULSE_ACTOR_MODE: "standby" })).toBe(true);
    expect(resolveStandbyPort({ ACTOR_WEB_SERVER_PORT: "9000", APIFY_CONTAINER_PORT: "1" })).toBe(9000);
    expect(resolveStandbyPort({})).toBe(4321);
    expect(() => createApifyChargeEvent(null, { APIFY_IS_AT_HOME: "1", EDGARPULSE_APIFY_OFFLINE_DEV: "1" })).toThrow();
    expect(() => createApifyChargeEvent(null, {})).toThrow();
    expect(() => createApifyChargeEvent(null, { EDGARPULSE_APIFY_OFFLINE_DEV: "1" })).not.toThrow();
    expect(() => createApifyChargeEvent({ Actor: {} } as unknown as ApifySdkLike, {})).toThrow();
  });
});
