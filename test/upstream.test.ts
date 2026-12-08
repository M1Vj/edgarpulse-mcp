import { beforeEach, describe, expect, test } from "bun:test";
import {
  MAX_UPSTREAM_BYTES,
  assertAllowedUpstreamUrl,
  fetchUpstreamJson,
  type FetchLike,
} from "../packages/core/src/index.ts";
import { jsonOk, noSleep, resetState } from "./fixtures.ts";

beforeEach(resetState);

const URL_UNDER_TEST = "https://data.sec.gov/submissions/CIK0000000001.json";

function sequence(responses: Array<() => Response>) {
  let calls = 0;
  const fetchImpl: FetchLike = async () => responses[Math.min(calls++, responses.length - 1)]!();
  return { fetchImpl, calls: () => calls };
}

const status = (code: number, headers: Record<string, string> = {}) => () =>
  new Response("x", { status: code, headers });

describe("upstream guard", () => {
  test("allows only the three official https hosts", () => {
    for (const url of [
      "https://data.sec.gov/a",
      "https://www.sec.gov/a",
      "https://api.gleif.org/a",
    ]) {
      expect(() => assertAllowedUpstreamUrl(url)).not.toThrow();
    }
    for (const url of [
      "http://data.sec.gov/a",
      "https://sec.gov/a",
      "https://data.sec.gov.evil.example/a",
      "https://evil.example/data.sec.gov",
      "https://data.sec.gov:8443/a",
      "https://user:pass@data.sec.gov/a",
      "https://169.254.169.254/latest/meta-data/",
      "file:///etc/passwd",
      "not a url",
    ]) {
      expect(() => assertAllowedUpstreamUrl(url)).toThrow();
    }
  });

  test("retries 429 and 503 politely, honoring Retry-After, then succeeds", async () => {
    const delays: number[] = [];
    const upstream = sequence([status(429, { "retry-after": "2" }), status(503), () => jsonOk({ ok: true })]);
    const result = await fetchUpstreamJson(URL_UNDER_TEST, {
      fetchImpl: upstream.fetchImpl,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    expect(result.json).toEqual({ ok: true });
    expect(upstream.calls()).toBe(3);
    expect(delays).toContain(2000);
    expect(delays).toContain(1200);
  });

  test("gives up after three throttled attempts", async () => {
    const upstream = sequence([status(429)]);
    await expect(
      fetchUpstreamJson(URL_UNDER_TEST, { fetchImpl: upstream.fetchImpl, sleep: noSleep }),
    ).rejects.toMatchObject({ statusCode: 502 });
    expect(upstream.calls()).toBe(3);
  });

  test("does not retry 403/500 and never follows redirects", async () => {
    for (const response of [
      status(403),
      status(500),
      status(302, { location: "http://169.254.169.254/" }),
    ]) {
      const upstream = sequence([response]);
      await expect(
        fetchUpstreamJson(URL_UNDER_TEST, { fetchImpl: upstream.fetchImpl, sleep: noSleep }),
      ).rejects.toMatchObject({ statusCode: 502 });
      expect(upstream.calls()).toBe(1);
    }
  });

  test("rejects instead of queueing past the deadline", async () => {
    const upstream = sequence([() => jsonOk({})]);
    const options = { fetchImpl: upstream.fetchImpl, sleep: noSleep, timeoutMs: 200 };
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => fetchUpstreamJson(URL_UNDER_TEST, options)),
    );
    expect(results.filter((result) => result.status === "rejected").length).toBeGreaterThan(0);
    expect(upstream.calls()).toBeLessThanOrEqual(3);
  });

  test("returns found=false on 404 without parsing the body", async () => {
    const upstream = sequence([() => new Response("<html>", { status: 404 })]);
    const result = await fetchUpstreamJson(URL_UNDER_TEST, { fetchImpl: upstream.fetchImpl });
    expect(result.found).toBe(false);
  });

  test("rejects oversized bodies by declared length and while streaming", async () => {
    const declared = sequence([
      () => new Response("{}", { headers: { "content-length": String(MAX_UPSTREAM_BYTES + 1) } }),
    ]);
    await expect(fetchUpstreamJson(URL_UNDER_TEST, { fetchImpl: declared.fetchImpl })).rejects.toThrow("exceeded");

    let cancelled = false;
    let pulls = 0;
    const chunk = new Uint8Array(1024 * 1024);
    const streamed = sequence([
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              pulls += 1;
              controller.enqueue(chunk);
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
    ]);
    await expect(fetchUpstreamJson(URL_UNDER_TEST, { fetchImpl: streamed.fetchImpl })).rejects.toThrow("exceeded");
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(40);
  });

  test("times out with 504 on a hung request or stalled body", async () => {
    await expect(
      fetchUpstreamJson(URL_UNDER_TEST, { fetchImpl: () => new Promise<Response>(() => {}), timeoutMs: 20 }),
    ).rejects.toMatchObject({ statusCode: 504, code: "OPERATIONAL_FETCH_TIMEOUT" });

    const stalled = sequence([() => new Response(new ReadableStream({ start() {} }))]);
    await expect(
      fetchUpstreamJson(URL_UNDER_TEST, { fetchImpl: stalled.fetchImpl, timeoutMs: 20 }),
    ).rejects.toMatchObject({ statusCode: 504 });
  });

  test("maps transport failures and malformed JSON to 502", async () => {
    await expect(
      fetchUpstreamJson(URL_UNDER_TEST, {
        fetchImpl: async () => {
          throw new Error("ECONNRESET");
        },
      }),
    ).rejects.toMatchObject({ statusCode: 502 });
    const malformed = sequence([() => new Response("{not json")]);
    await expect(fetchUpstreamJson(URL_UNDER_TEST, { fetchImpl: malformed.fetchImpl })).rejects.toThrow("malformed");
  });
});
