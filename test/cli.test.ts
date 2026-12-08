import { beforeEach, describe, expect, test } from "bun:test";
import { runCli, type CliIo } from "../apps/cli/src/cli.ts";
import { LEI_CHILD, LEI_UNKNOWN, mockFetch, resetState } from "./fixtures.ts";

beforeEach(resetState);

const ENTRY = new URL("../apps/cli/src/cli.ts", import.meta.url).pathname;

function harness(files: Record<string, string> = {}, stdin: string[] = []) {
  let out = "";
  let err = "";
  const io: CliIo = {
    ...mockFetch().options,
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    readFile: async (path) => {
      const content = files[path];
      if (content === undefined) throw new Error("ENOENT");
      return content;
    },
    stdinLines: () => stdin,
  };
  return { io, out: () => out, err: () => err };
}

describe("CLI", () => {
  test("exit 0 on pass, 1 on fail, 2 on input and usage errors", async () => {
    const pass = harness();
    expect(await runCli(["run", "lei", "--json", JSON.stringify({ lei: LEI_CHILD }), "--pretty"], pass.io)).toBe(0);
    expect(JSON.parse(pass.out()).schema_version).toBe("edgarpulse_receipt_v1");

    const fail = harness({ "in.json": JSON.stringify({ lei: LEI_UNKNOWN }) });
    expect(await runCli(["run", "verify_lei_entity", "--input", "in.json"], fail.io)).toBe(1);

    for (const argv of [
      ["run"],
      ["run", "nope"],
      ["run", "filings"],
      ["run", "filings", "--json"],
      ["run", "filings", "--json", "{bad"],
      ["run", "filings", "--json", "{}"],
      ["run", "filings", "--input", "missing.json"],
      ["run", "filings", "--json", "{}", "--input", "x"],
      ["run", "filings", "--bogus"],
      ["openapi", "--bogus"],
      ["bogus"],
    ]) {
      const result = harness();
      expect(await runCli(argv, result.io)).toBe(2);
      expect(result.err()).toContain("Error");
    }
  });

  test("prints help and an OpenAPI document for a chosen server", async () => {
    const help = harness();
    expect(await runCli([], help.io)).toBe(0);
    expect(help.out()).toContain("mcp-stdio");
    const spec = harness();
    expect(await runCli(["openapi", "--server", "https://api.example"], spec.io)).toBe(0);
    expect(JSON.parse(spec.out()).servers).toEqual([{ url: "https://api.example" }]);
  });

  test("bridges newline-delimited JSON-RPC, including parse errors and notifications", async () => {
    const stdio = harness({}, [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      "",
      "{bad",
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "screen_recent_8k_events", arguments: { ticker_or_cik: "TEST" } },
      }),
    ]);
    expect(await runCli(["mcp-stdio"], stdio.io)).toBe(0);
    const lines = stdio.out().trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.map((line) => line.id)).toEqual([1, null, 2]);
    expect(lines[1].error.code).toBe(-32700);
    expect(lines[2].result.isError).toBe(false);
  });

  test("runs as a real subprocess over stdio without network access", async () => {
    const child = Bun.spawn(["bun", ENTRY, "mcp-stdio"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "verify_lei_entity", arguments: { lei: "bad" } },
      }),
    );
    await child.stdin.end();
    const lines = (await new Response(child.stdout).text()).trim().split("\n").map((line) => JSON.parse(line));
    expect(await child.exited).toBe(0);
    expect(lines[0].result.tools).toHaveLength(4);
    expect(lines[1].result.isError).toBe(true);

    const usage = Bun.spawn(["bun", ENTRY, "run", "lei", "--json", "{}"], { stdout: "pipe", stderr: "pipe" });
    expect(await usage.exited).toBe(2);
    expect(await new Response(usage.stderr).text()).toContain("INVALID_INPUT");
  });
});
