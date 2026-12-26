import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { YAML } from "bun";
import { createApifyChargeEvent, createApifyStandbyHandler, type ApifySdkLike } from "../apps/apify-actor/src/main.ts";
import { runCli } from "../apps/cli/src/cli.ts";
import { createWorkerHandler } from "../apps/worker/src/index.ts";
import type { WorkerEnv } from "../apps/worker/src/paymentGate.ts";
import {
  CORS_HEADERS,
  MAX_REQUEST_BYTES,
  PRICING_CATALOG,
  UPSTREAM_USER_AGENT,
  buildOpenApiDocument,
  readJsonBody,
  runTool,
  sha256Hex,
  type EdgarPulseReceiptV1,
  type EightKData,
  type FetchLike,
  type XbrlFinancialsData,
} from "../packages/core/src/index.ts";
import { COMPANY_FACTS, LEI_CHILD, jsonOk, mockFetch, resetState, submissions, type Route } from "./fixtures.ts";

beforeEach(resetState);

const root = new URL("../", import.meta.url).pathname;
const readText = (path: string) => Bun.file(`${root}${path}`).text();

const mcpCall = (id: number, name: string, args: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

describe("SEC fair access User-Agent", () => {
  test("sends the 'Name email' form to both SEC hosts", async () => {
    expect(UPSTREAM_USER_AGENT).toBe("EdgarPulse contact@m1vj.com");
    const mock = mockFetch();
    await runTool("lookup_company_filings", { ticker_or_cik: "TEST" }, mock.options);
    expect(mock.requests.map((request) => new URL(request.url).hostname).sort()).toEqual([
      "data.sec.gov",
      "www.sec.gov",
    ]);
    for (const request of mock.requests) {
      expect((request.init!.headers as Record<string, string>)["User-Agent"]).toBe(UPSTREAM_USER_AGENT);
    }
  });
});

describe("API key headers never shadow each other", () => {
  const KEY = "proxy-secret";
  const send = async (path: string, headers: Record<string, string>, mode: string) => {
    const environment: WorkerEnv = {
      EDGARPULSE_PAYMENT_MODE: mode,
      EDGARPULSE_API_KEYS_SHA256: await sha256Hex(KEY),
    };
    const body =
      path === "/mcp" ? mcpCall(1, "verify_lei_entity", { lei: LEI_CHILD }) : { lei: LEI_CHILD };
    return createWorkerHandler(mockFetch().options).fetch(
      new Request(`https://worker.example${path}`, { method: "POST", headers, body: JSON.stringify(body) }),
      environment,
    );
  };
  const consumer = { Authorization: "Bearer consumer-oauth-token" };

  test("accepts any one valid candidate beside invalid ones", async () => {
    const accepted: Array<Record<string, string>> = [
      { "X-RapidAPI-Proxy-Secret": KEY },
      { ...consumer, "X-RapidAPI-Proxy-Secret": KEY },
      { ...consumer, "X-API-Key": KEY },
      { "X-API-Key": "wrong", "X-RapidAPI-Proxy-Secret": KEY },
      { "X-API-Key": "wrong", Authorization: `Bearer ${KEY}` },
      { "X-RapidAPI-Proxy-Secret": "wrong", "X-API-Key": KEY },
    ];
    for (const headers of accepted) {
      for (const mode of ["api_key", "hybrid"]) {
        for (const path of ["/v1/verify_lei_entity", "/mcp"]) {
          expect((await send(path, headers, mode)).status).toBe(200);
        }
      }
    }
  });

  test("still rejects when every candidate is wrong or blank", async () => {
    const wrong = await send(
      "/v1/verify_lei_entity",
      { ...consumer, "X-API-Key": "no", "X-RapidAPI-Proxy-Secret": "no" },
      "api_key",
    );
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as { error: string }).error).toBe("INVALID_API_KEY");
    const blank = await send("/v1/verify_lei_entity", { "X-RapidAPI-Proxy-Secret": "  " }, "api_key");
    expect(((await blank.json()) as { error: string }).error).toBe("MISSING_API_KEY");
    expect((await send("/v1/verify_lei_entity", consumer, "hybrid")).status).toBe(402);
  });

  test("lists the RapidAPI header for CORS", () => {
    expect(CORS_HEADERS["Access-Control-Allow-Headers"]).toContain("X-RapidAPI-Proxy-Secret");
  });
});

describe("XBRL subsequent-event instants", () => {
  const K23 = { accn: "0000123456-24-000001", fy: 2023, fp: "FY", form: "10-K", filed: "2024-02-15" };
  const Q1 = { accn: "0000123456-24-000002", fy: 2024, fp: "Q1", form: "10-Q", filed: "2024-05-01" };
  const Q2 = { accn: "0000123456-24-000008", fy: 2024, fp: "Q2", form: "10-Q", filed: "2024-07-30" };
  const balanceSheet = { ...K23, end: "2023-12-31", val: 700 };

  async function cash(entries: unknown[], netIncome: unknown[] = []) {
    const facts = structuredClone(COMPANY_FACTS);
    facts.facts["us-gaap"].NetIncomeLoss.units.USD.push(...(netIncome as never[]));
    facts.facts["us-gaap"].CashAndCashEquivalentsAtCarryingValue.units.USD = entries as never;
    const mock = mockFetch((url) => (url.includes("companyfacts") ? jsonOk(facts) : undefined));
    const receipt = (await runTool(
      "extract_xbrl_financials",
      { ticker_or_cik: "TEST", metrics: ["cash_and_equivalents"] },
      mock.options,
    )) as EdgarPulseReceiptV1<XbrlFinancialsData>;
    const series = receipt.data.metrics.cash_and_equivalents!;
    return [...series.annual, ...series.quarterly].map((point) => [
      point.fiscal_year,
      point.fiscal_period,
      point.period_end,
      point.value,
    ]);
  }

  const expected = [[2023, "FY", "2023-12-31", 700]];

  test.each([
    ["3 days after year end", { ...K23, end: "2024-01-03", val: 1 }],
    ["5 days after year end", { ...K23, end: "2024-01-05", val: 5 }],
    ["15 days after year end", { ...K23, end: "2024-01-15", val: 2 }],
    ["41 days after year end", { ...K23, end: "2024-02-10", val: 3 }],
    ["repeated as a mid-quarter figure in the next 10-Q", { ...Q1, end: "2024-02-10", val: 4 }],
  ])("neither overwrites nor duplicates the FY value: %s", async (_name, event) => {
    expect(await cash([balanceSheet, event])).toEqual(expected);
    expect(await cash([event, balanceSheet])).toEqual(expected);
  });

  test("prefers the period-end date over a nearby one from another filing", async () => {
    const amendment = { ...K23, form: "10-K/A", accn: "0000123456-24-000051", filed: "2024-03-01" };
    const income = { ...amendment, start: "2023-01-01", end: "2023-12-31", val: 120 };
    expect(await cash([balanceSheet, { ...amendment, end: "2024-01-05", val: 5 }], [income])).toEqual(expected);
  });

  test("drops a footnote date even when no balance-sheet value shares the tag", async () => {
    const mixed = await cash([
      { ...K23, end: "2024-01-15", val: 2 },
      { ...K23, end: "2022-12-31", val: 600 },
    ]);
    expect(mixed).toEqual([[2022, "FY", "2022-12-31", 600]]);
  });

  test("prefers the better-corroborated, then earlier, date between two inferred year ends", async () => {
    const stray = { ...Q1, end: "2024-02-10", val: 9 };
    expect(await cash([{ ...Q1, end: "2023-12-31", val: 700 }, stray])).toEqual(expected);
    expect(
      await cash([{ ...Q1, end: "2023-12-31", val: 700 }, { ...Q2, end: "2023-12-31", val: 700 }, stray]),
    ).toEqual(expected);
  });

  test("withholds a period when one filing gives two values for it, and collapses identical duplicates", async () => {
    const conflict = { ...K23, end: "2023-12-31", val: 800 };
    const prior = { ...K23, end: "2022-12-31", val: 600 };
    const priorPoint = [2022, "FY", "2022-12-31", 600];
    expect(await cash([balanceSheet, conflict, prior])).toEqual([priorPoint]);
    expect(await cash([conflict, balanceSheet, prior])).toEqual([priorPoint]);
    expect(await cash([balanceSheet, { ...balanceSheet }])).toEqual(expected);
    const restatement = { ...K23, form: "10-K/A", accn: "0000123456-24-000051", filed: "2024-03-01", end: "2023-12-31", val: 800 };
    expect(await cash([balanceSheet, restatement])).toEqual([[2023, "FY", "2023-12-31", 800]]);
  });

  test("reports a withheld conflicting period as a finding and partial status, in both input orders", async () => {
    const conflict = { ...K23, end: "2023-12-31", val: 800 };
    const prior = { ...K23, end: "2022-12-31", val: 600 };
    async function receiptFor(entries: unknown[]) {
      const facts = structuredClone(COMPANY_FACTS);
      facts.facts["us-gaap"].CashAndCashEquivalentsAtCarryingValue.units.USD = entries as never;
      const mock = mockFetch((url) => (url.includes("companyfacts") ? jsonOk(facts) : undefined));
      return (await runTool(
        "extract_xbrl_financials",
        { ticker_or_cik: "TEST", metrics: ["cash_and_equivalents"] },
        mock.options,
      )) as EdgarPulseReceiptV1<XbrlFinancialsData>;
    }
    for (const entries of [[balanceSheet, conflict, prior], [conflict, balanceSheet, prior]]) {
      const receipt = await receiptFor(entries);
      const series = receipt.data.metrics.cash_and_equivalents!;
      expect([...series.annual, ...series.quarterly].map((p) => [p.period_end, p.value])).toEqual([
        ["2022-12-31", 600],
      ]);
      expect(receipt.status).toBe("partial");
      expect(receipt.findings.map((f) => f.id)).toContain("CONFLICTING_FILING_VALUES:cash_and_equivalents");
      expect(JSON.stringify(receipt.findings)).toContain("2023-12-31");
    }
    const clean = await receiptFor([balanceSheet, { ...balanceSheet }]);
    expect(clean.findings.map((f) => f.id)).not.toContain("CONFLICTING_FILING_VALUES:cash_and_equivalents");
  });

  test("keeps one cover-page share count per period, newest filing first", async () => {
    const facts = structuredClone(COMPANY_FACTS);
    delete (facts.facts["us-gaap"] as Record<string, unknown>)["CommonStockSharesOutstanding"];
    facts.facts.dei.EntityCommonStockSharesOutstanding.units.shares = [
      { ...K23, end: "2024-02-01", val: 101 },
      { ...K23, form: "10-K/A", accn: "0000123456-24-000050", filed: "2024-04-30", end: "2024-04-15", val: 103 },
    ] as never;
    const mock = mockFetch((url) => (url.includes("companyfacts") ? jsonOk(facts) : undefined));
    const receipt = (await runTool(
      "extract_xbrl_financials",
      { ticker_or_cik: "TEST", metrics: ["shares_outstanding"] },
      mock.options,
    )) as EdgarPulseReceiptV1<XbrlFinancialsData>;
    expect(receipt.data.metrics.shares_outstanding!.annual.map((point) => [point.fiscal_year, point.value])).toEqual([
      [2023, 103],
    ]);
  });
});

describe("Apify Standby billing", () => {
  function standby(charge: ApifySdkLike["Actor"]["charge"], route?: Route) {
    const sdk = { Actor: { charge } } as unknown as ApifySdkLike;
    const handler = createApifyStandbyHandler({
      ...mockFetch(route).options,
      chargeEvent: createApifyChargeEvent(sdk, {}),
    });
    return (path: string, body: unknown, headers: Record<string, string> = {}) =>
      handler.fetch(
        new Request(`http://localhost:4321${path}`, { method: "POST", headers, body: JSON.stringify(body) }),
      );
  }
  const lei = { lei: LEI_CHILD };
  const call = (id: number) => mcpCall(id, "verify_lei_entity", lei);

  test("forwards the platform request ID to Actor.charge on REST and MCP", async () => {
    const seen: unknown[] = [];
    const post = standby(async (params) => {
      seen.push(params);
      return { chargedCount: 1 };
    });
    const eventName = PRICING_CATALOG.verify_lei_entity.apifyEvent;
    const cases: Array<[Record<string, string>, string | undefined]> = [
      [{ "X-Actor-Request-ID": "platform" }, "platform"],
      [{ "apify-request-id": "alias" }, "alias"],
      [{ "X-Actor-Request-ID": "platform", "apify-request-id": "spoofed" }, "platform"],
      [{}, undefined],
    ];
    for (const [headers, requestId] of cases) {
      for (const [path, body] of [
        ["/v1/verify_lei_entity", lei],
        ["/mcp", call(1)],
      ] as const) {
        expect((await post(path, body, headers)).status).toBe(200);
        expect(seen.pop()).toStrictEqual({ eventName, count: 1, ...(requestId ? { requestId } : {}) });
      }
    }
  });

  test("returns 402 without data when the SDK charge call throws", async () => {
    const post = standby(async () => {
      throw new Error("requires `requestId`");
    });
    for (const [path, body] of [
      ["/v1/verify_lei_entity", lei],
      ["/mcp", call(1)],
      ["/mcp", [call(1)]],
    ] as const) {
      const response = await post(path, body);
      expect(response.status).toBe(402);
      const text = await response.text();
      expect(text).toContain("APIFY_CHARGE_FAILED");
      expect(text).not.toContain("receipt_sha256");
    }
  });

  test("keeps a partly billed batch at 200 and upstream tool errors at 200", async () => {
    let calls = 0;
    const partly = standby(async () => ({ chargedCount: calls++ === 0 ? 1 : 0 }));
    const response = await partly("/mcp", [call(1), call(2)]);
    expect(response.status).toBe(200);
    const items = (await response.json()) as Array<{ result: { isError: boolean } }>;
    expect(items.map((entry) => entry.result.isError)).toEqual([false, true]);

    const outage = standby(
      async () => ({ chargedCount: 1 }),
      (url) => (url.includes("gleif") ? new Response("", { status: 500 }) : undefined),
    );
    expect((await outage("/mcp", call(1))).status).toBe(200);
  });

  test("actor manifests expose the monorepo build context, README and MCP path", async () => {
    for (const directory of [".actor", "apps/apify-actor/.actor"]) {
      expect((await Bun.file(`${root}${directory}/actor.json`).json()).webServerMcpPath).toBe("/mcp");
    }
    const base = new URL(`file://${root}apps/apify-actor/.actor/`);
    const actor = await Bun.file(new URL("actor.json", base).pathname).json();
    expect(new URL(`${actor.dockerContextDir}/`, base).pathname).toBe(root);
    expect(new URL(actor.readme, base).pathname).toBe(`${root}apps/apify-actor/.actor/README.md`);
  });
});

describe("RapidAPI OpenAPI compatibility", () => {
  test("emits 3.0.2 with no 3.1-only constructs", () => {
    const document = buildOpenApiDocument("https://example.test");
    expect(document["openapi"]).toBe("3.0.2");
    const walk = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      for (const [key, value] of Object.entries(node)) {
        expect(["const", "identifier", "examples", "$schema", "webhooks"]).not.toContain(key);
        if (key === "type") {
          expect(Array.isArray(value)).toBe(false);
          expect(value).not.toBe("null");
        }
        if (key === "exclusiveMinimum" || key === "exclusiveMaximum") expect(typeof value).toBe("boolean");
        walk(value);
      }
    };
    walk(document);
  });
});

describe("request body cap", () => {
  function streamed(chunks: Uint8Array[], repeatLast = false) {
    const state = { pulls: 0, cancelled: false };
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[state.pulls] ?? (repeatLast ? chunks.at(-1) : undefined);
        state.pulls += 1;
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() {
        state.cancelled = true;
      },
    });
    const request = new Request("https://example.test/mcp", { method: "POST", body: stream });
    return { request, state };
  }

  test("stops reading an unbounded chunked body once it passes the cap", async () => {
    const { request, state } = streamed([new Uint8Array(16 * 1024)], true);
    expect(request.headers.get("content-length")).toBeNull();
    await expect(readJsonBody(request)).rejects.toThrow("exceeds");
    expect(state.cancelled).toBe(true);
    expect(state.pulls).toBeLessThan(10);
  });

  test("accepts exactly the cap, rejects one byte more, and reassembles split characters", async () => {
    const exact = new TextEncoder().encode(`"${"a".repeat(MAX_REQUEST_BYTES - 2)}"`);
    expect(await readJsonBody(streamed([exact]).request)).toHaveLength(MAX_REQUEST_BYTES - 2);
    await expect(readJsonBody(streamed([exact, new Uint8Array([32])]).request)).rejects.toThrow("exceeds");

    const bytes = new TextEncoder().encode(JSON.stringify({ name: "Société" }));
    const split = bytes.indexOf(0xc3) + 1;
    const { request } = streamed([bytes.slice(0, split), bytes.slice(split)]);
    expect(await readJsonBody(request)).toEqual({ name: "Société" });
  });

  test("treats a missing body as invalid JSON", async () => {
    await expect(readJsonBody(new Request("https://example.test", { method: "POST" }))).rejects.toMatchObject({
      code: "INVALID_JSON",
    });
  });
});

describe("legal_name sanitizing", () => {
  test("measures the minimum length after commas and whitespace are stripped", async () => {
    const mock = mockFetch((url) => (url.includes("lei-records?") ? jsonOk({ data: [] }) : undefined));
    for (const legal_name of [",,", ", ,", "a,", ",a , "]) {
      await expect(runTool("verify_lei_entity", { legal_name }, mock.options)).rejects.toMatchObject({
        statusCode: 400,
      });
    }
    expect(mock.requests).toEqual([]);
    await runTool("verify_lei_entity", { legal_name: "a,b" }, mock.options);
    expect(new URL(mock.requests[0]!.url).searchParams.get("filter[entity.legalName]")).toBe("a b");
  });
});

describe("prototype-named keys", () => {
  test("treats them as unrecognized 8-K items with numeric counts", async () => {
    const codes = ["constructor", "toString", "__proto__"];
    const data = submissions();
    data.filings.recent.items[0] = codes.join(",");
    const mock = mockFetch((url) => (url.includes("/submissions/") ? jsonOk(data) : undefined));
    const receipt = (await runTool(
      "screen_recent_8k_events",
      { ticker_or_cik: "TEST", limit: 1 },
      mock.options,
    )) as EdgarPulseReceiptV1<EightKData>;
    expect(receipt.data.events[0]!.items).toEqual(
      codes.map((code) => ({
        code,
        title: "Unrecognized or pre-2004 item code",
        flag: "unrecognized_item",
        risk: "informational",
      })),
    );
    expect(Object.entries(receipt.data.item_counts)).toEqual(codes.map((code) => [code, 1]));
  });

  test("are unknown CLI tools", async () => {
    for (const tool of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      let stderr = "";
      const code = await runCli(["run", tool, "--json", "{}"], {
        stdout: () => {},
        stderr: (text) => (stderr += text),
        readFile: async () => "",
      });
      expect(code).toBe(2);
      expect(stderr).toContain(`unknown tool '${tool}'`);
    }
  });
});

describe("x402 facilitator redirects", () => {
  test("are not followed and fail closed", async () => {
    const redirects: Array<RequestInit["redirect"]> = [];
    const facilitatorFetchImpl: FetchLike = async (_url, init) => {
      redirects.push(init?.redirect);
      return new Response(null, { status: 307, headers: { location: "https://evil.example/verify" } });
    };
    const accepted = {
      scheme: "exact",
      network: "eip155:8453",
      amount: PRICING_CATALOG.verify_lei_entity.usdcAtomicAmount,
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      payTo: "0xabc",
    };
    const upstream = mockFetch();
    const response = await createWorkerHandler({ ...upstream.options, facilitatorFetchImpl }).fetch(
      new Request("https://worker.example/v1/verify_lei_entity", {
        method: "POST",
        headers: { "PAYMENT-SIGNATURE": btoa(JSON.stringify({ x402Version: 2, accepted, payload: {} })) },
        body: JSON.stringify({ lei: LEI_CHILD }),
      }),
      { EDGARPULSE_X402_PAY_TO: "0xabc", EDGARPULSE_X402_FACILITATOR_URL: "https://facilitator.example" },
    );
    expect(response.status).toBe(402);
    expect(redirects).toEqual(["manual"]);
    expect(upstream.requests).toEqual([]);
  });
});

describe("build and release hygiene", () => {
  test("images ship the license from a context that excludes local state", async () => {
    for (const path of ["Dockerfile", "apps/apify-actor/Dockerfile"]) {
      expect(await readText(path)).toContain("COPY LICENSE ./LICENSE");
    }
    const ignored = (await readText(".dockerignore")).split("\n");
    for (const pattern of ["**/node_modules", "**/.env", "**/.env.*", "**/.dev.vars*"]) {
      expect(ignored).toContain(pattern);
    }
    for (const needed of ["LICENSE", "package.json", "bun.lock", "tsconfig.json", "packages", "apps", "README.md"]) {
      expect(ignored).not.toContain(needed);
    }
  });

  async function runStep(workflow: string, stepId: string, env: Record<string, string>) {
    const parsed = YAML.parse(await readText(`.github/workflows/${workflow}`)) as {
      jobs: Record<string, { steps: Array<{ id?: string; run?: string }> }>;
    };
    const script = Object.values(parsed.jobs)
      .flatMap((job) => job.steps)
      .find((step) => step.id === stepId)!.run!;
    const directory = mkdtempSync(`${tmpdir()}/edgarpulse-step-`);
    try {
      const output = `${directory}/output`;
      await Bun.write(output, "");
      const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", script], {
        cwd: root,
        env: { PATH: process.env["PATH"]!, GITHUB_OUTPUT: output, ...env },
      });
      return { code: result.exitCode, output: await Bun.file(output).text() };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  test("Worker deploy needs both Cloudflare secrets", async () => {
    const run = (token: string, account: string) =>
      runStep("deploy-worker.yml", "creds", { CF_TOKEN: token, CF_ACCOUNT_ID: account });
    expect((await run("t", "a")).output).toBe("configured=true\n");
    for (const [token, account] of [
      ["", "a"],
      ["t", ""],
      ["", ""],
    ] as const) {
      expect((await run(token, account)).output).toBe("configured=false\n");
    }
    expect(await readText(".github/workflows/deploy-worker.yml")).toContain(
      "CF_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}",
    );
  });

  test("publishing refuses a tag that differs from server.json", async () => {
    const { version } = await Bun.file(`${root}server.json`).json();
    const run = (type: string, name: string) =>
      runStep("publish-mcp.yml", "meta", { GITHUB_REF_TYPE: type, GITHUB_REF_NAME: name });
    expect(await run("tag", `v${version}`)).toEqual({ code: 0, output: `version=${version}\n` });
    expect(await run("tag", "v9.9.9")).toEqual({ code: 1, output: "" });
    expect((await run("branch", "main")).code).toBe(0);
  });
});
