import { beforeEach, describe, expect, test } from "bun:test";
import {
  MAX_BATCH_REQUESTS,
  handleMcpRequest,
  verifyReceiptHash,
  type EdgarPulseReceiptV1,
  type JsonRpcResponse,
} from "../packages/core/src/index.ts";
import { mockFetch, resetState } from "./fixtures.ts";

beforeEach(resetState);

const call = (id: number, name: string, args: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

describe("MCP 2025-03-26 handler", () => {
  test("initialize, ping and tools/list", async () => {
    const init = (await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" })) as JsonRpcResponse;
    expect(init.result).toMatchObject({
      protocolVersion: "2025-03-26",
      serverInfo: { name: "edgarpulse-mcp", version: "1.0.0" },
    });
    const ping = (await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "ping" })) as JsonRpcResponse;
    expect(ping.result).toEqual({});
    const list = (await handleMcpRequest({ jsonrpc: "2.0", id: 3, method: "tools/list" })) as JsonRpcResponse;
    const tools = (list.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }).tools;
    expect(tools.map((tool) => tool.name)).toEqual([
      "lookup_company_filings",
      "extract_xbrl_financials",
      "screen_recent_8k_events",
      "verify_lei_entity",
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema["type"]).toBe("object");
      for (const combinator of ["oneOf", "anyOf", "allOf"]) expect(tool.inputSchema[combinator]).toBeUndefined();
    }
  });

  test("tools/call returns a verifiable receipt and reports success to the billing hook", async () => {
    const succeeded: string[] = [];
    const response = (await handleMcpRequest(call(1, "screen_recent_8k_events", { ticker_or_cik: "TEST" }), {
      ...mockFetch().options,
      onToolSucceeded: (tool) => {
        succeeded.push(tool);
      },
    })) as JsonRpcResponse;
    const result = response.result as {
      isError: boolean;
      structuredContent: EdgarPulseReceiptV1;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent);
    expect(await verifyReceiptHash(result.structuredContent)).toBe(true);
    expect(succeeded).toEqual(["screen_recent_8k_events"]);
  });

  test("errors are isError results or JSON-RPC errors and never reach the billing hook", async () => {
    let billed = 0;
    const options = {
      ...mockFetch((url) => (url.includes("sec.gov") ? new Response("", { status: 500 }) : undefined)).options,
      onToolSucceeded: () => {
        billed += 1;
      },
    };
    for (const args of [{}, { ticker_or_cik: "TEST" }]) {
      const response = (await handleMcpRequest(call(1, "lookup_company_filings", args), options)) as JsonRpcResponse;
      expect((response.result as { isError: boolean }).isError).toBe(true);
    }
    const unknownTool = (await handleMcpRequest(call(2, "nope", {}), options)) as JsonRpcResponse;
    expect(unknownTool.error!.code).toBe(-32602);
    const unknownMethod = (await handleMcpRequest(
      { jsonrpc: "2.0", id: 3, method: "resources/list" },
      options,
    )) as JsonRpcResponse;
    expect(unknownMethod.error!.code).toBe(-32601);
    const invalid = (await handleMcpRequest("nope", options)) as JsonRpcResponse;
    expect(invalid.error!.code).toBe(-32600);
    expect(billed).toBe(0);
  });

  test("notifications get no response; batches are supported and bounded", async () => {
    expect(await handleMcpRequest({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    expect(await handleMcpRequest([{ jsonrpc: "2.0", method: "ping" }])).toBeNull();
    const batch = (await handleMcpRequest([
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", method: "ping" },
      { jsonrpc: "2.0", id: 2, method: "ping" },
    ])) as JsonRpcResponse[];
    expect(batch.map((response) => response.id)).toEqual([1, 2]);

    let billed = 0;
    const oversized = (await handleMcpRequest(
      Array.from({ length: MAX_BATCH_REQUESTS + 1 }, (_, id) =>
        call(id, "screen_recent_8k_events", { ticker_or_cik: "TEST" }),
      ),
      {
        ...mockFetch().options,
        onToolSucceeded: () => {
          billed += 1;
        },
      },
    )) as JsonRpcResponse;
    expect(oversized.error!.code).toBe(-32600);
    expect(billed).toBe(0);
    expect(((await handleMcpRequest([])) as JsonRpcResponse).error!.code).toBe(-32600);
  });
});
