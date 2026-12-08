import { describe, expect, test } from "bun:test";
import { PRICING_CATALOG, SERVER_INFO, TOOL_NAMES, buildOpenApiDocument } from "../packages/core/src/index.ts";

const root = new URL("../", import.meta.url).pathname;
const readJson = (path: string) => Bun.file(`${root}${path}`).json();

describe("release manifests", () => {
  test("pay_per_event.json matches the pricing catalog exactly", async () => {
    const events = (await readJson("apps/apify-actor/.actor/pay_per_event.json")) as Record<
      string,
      { eventPriceUsd: number }
    >;
    expect(Object.keys(events).sort()).toEqual(
      Object.values(PRICING_CATALOG)
        .map((entry) => entry.apifyEvent)
        .sort(),
    );
    for (const entry of Object.values(PRICING_CATALOG)) {
      expect(events[entry.apifyEvent]!.eventPriceUsd).toBe(Number(entry.priceUsd));
      expect(entry.usdcAtomicAmount).toBe(String(Math.round(Number(entry.priceUsd) * 1_000_000)));
    }
  });

  test("actor manifests reference existing files and list every tool", async () => {
    for (const directory of [".actor", "apps/apify-actor/.actor"]) {
      const actor = await readJson(`${directory}/actor.json`);
      expect(actor.usesStandbyMode).toBe(true);
      for (const key of ["input", "output", "dockerfile"]) {
        expect(await Bun.file(new URL(actor[key], `file://${root}${directory}/`).pathname).exists()).toBe(true);
      }
    }
    const input = await readJson("apps/apify-actor/.actor/input_schema.json");
    expect(input.properties.tool.enum).toEqual([...TOOL_NAMES]);
  });

  test("server.json and package versions agree and the description fits the registry", async () => {
    const server = await readJson("server.json");
    expect(server.name).toBe("io.github.M1Vj/edgarpulse-mcp");
    expect(server.description.length).toBeLessThanOrEqual(100);
    expect(server.packages[0].identifier).toEndWith(`:${SERVER_INFO.version}`);
    for (const path of [
      "package.json",
      "server.json",
      "packages/core/package.json",
      "apps/cli/package.json",
      "apps/worker/package.json",
      "apps/apify-actor/package.json",
    ]) {
      expect((await readJson(path)).version).toBe(SERVER_INFO.version);
    }
    expect(await Bun.file(`${root}Dockerfile`).text()).toContain(`io.modelcontextprotocol.server.name="${server.name}"`);
  });

  test("committed openapi.json matches the generated spec for the hosted server", async () => {
    const server = await readJson("server.json");
    const origin = new URL(server.remotes[0].url).origin;
    expect(await readJson("openapi.json")).toEqual(buildOpenApiDocument(origin));
  });

  test("core stays free of runtime-specific APIs", async () => {
    for (const path of new Bun.Glob("packages/core/src/**/*.ts").scanSync(root)) {
      expect(await Bun.file(`${root}${path}`).text()).not.toMatch(/node:|process\.|\bBuffer\b|Bun\./);
    }
  });
});
