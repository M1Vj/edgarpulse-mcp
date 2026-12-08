import { sha256Hex } from "./receipt.ts";
import {
  OperationalFetchError,
  type ToolExecutionOptions,
  type UpstreamSource,
} from "./types.ts";

export const ALLOWED_UPSTREAM_HOSTS: ReadonlySet<string> = new Set([
  "data.sec.gov",
  "www.sec.gov",
  "api.gleif.org",
]);

// SEC's WAF rejects URL-style product tokens with 403; keep the "Name email" form it documents.
export const UPSTREAM_USER_AGENT = "EdgarPulse contact@m1vj.com";

export const MAX_UPSTREAM_BYTES = 24 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 25_000;

const MAX_ATTEMPTS = 3;
const MAX_RETRY_DELAY_MS = 5_000;
// SEC fair access allows 10 requests/second; stay below it.
const SEC_MIN_INTERVAL_MS = 125;

let nextSecSlot = 0;

export function resetUpstreamThrottle(): void {
  nextSecSlot = 0;
}

export function assertAllowedUpstreamUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new OperationalFetchError("Refusing malformed upstream URL");
  }
  if (
    url.protocol !== "https:" ||
    !ALLOWED_UPSTREAM_HOSTS.has(url.hostname) ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new OperationalFetchError(`Refusing non-allowlisted upstream URL: ${url.protocol}//${url.host}`);
  }
  return url;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, host: string): Promise<T> {
  const timeout = () => new OperationalFetchError(`Upstream ${host} timed out`, 504);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(timeout());
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(signal.aborted ? timeout() : error);
      },
    );
  });
}

function discardBody(response: Response): void {
  response.body?.cancel().catch(() => {});
}

function retryDelayMs(response: Response, attempt: number): number {
  const retryAfter = Number(response.headers.get("retry-after"));
  const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 600 * 2 ** (attempt - 1);
  return Math.min(delay, MAX_RETRY_DELAY_MS);
}

async function readCapped(
  response: Response,
  signal: AbortSignal,
  host: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () =>
    new OperationalFetchError(`Upstream ${host} response exceeded ${MAX_UPSTREAM_BYTES} bytes`);
  const declared = Number(response.headers.get("content-length"));
  if (declared > MAX_UPSTREAM_BYTES) {
    discardBody(response);
    throw tooLarge();
  }
  if (!response.body) {
    return new Uint8Array(0);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await raceAbort(reader.read(), signal, host);
      if (done) break;
      total += value.byteLength;
      if (total > MAX_UPSTREAM_BYTES) {
        throw tooLarge();
      }
      chunks.push(value);
    }
  } catch (error) {
    reader.cancel().catch(() => {});
    if (error instanceof OperationalFetchError) throw error;
    throw new OperationalFetchError(`Upstream ${host} response stream failed`);
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export interface UpstreamResult {
  found: boolean;
  json: unknown;
  source: UpstreamSource;
}

export async function fetchUpstreamJson(
  rawUrl: string,
  options: ToolExecutionOptions = {},
): Promise<UpstreamResult> {
  const url = assertAllowedUpstreamUrl(rawUrl);
  const host = url.hostname;
  const fetchImpl = options.fetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    for (let attempt = 1; ; attempt++) {
      if (host.endsWith(".sec.gov")) {
        const now = Date.now();
        const slot = Math.max(now, nextSecSlot);
        // A request that cannot start before its deadline must not consume a slot.
        if (slot >= deadline) throw new OperationalFetchError(`Upstream ${host} request queue is full`, 504);
        nextSecSlot = slot + SEC_MIN_INTERVAL_MS;
        if (slot > now) await raceAbort(sleep(slot - now), controller.signal, host);
      }

      let response: Response;
      try {
        response = await raceAbort(
          fetchImpl(url.toString(), {
            method: "GET",
            headers: { "User-Agent": UPSTREAM_USER_AGENT, Accept: "application/json" },
            redirect: "manual",
            signal: controller.signal,
          }),
          controller.signal,
          host,
        );
      } catch (error) {
        if (error instanceof OperationalFetchError) throw error;
        throw new OperationalFetchError(`Upstream ${host} request failed`);
      }

      if ((response.status === 429 || response.status === 503) && attempt < MAX_ATTEMPTS) {
        const delay = retryDelayMs(response, attempt);
        if (Date.now() + delay < deadline) {
          discardBody(response);
          await raceAbort(sleep(delay), controller.signal, host);
          continue;
        }
      }

      if (response.status === 404) {
        discardBody(response);
        return {
          found: false,
          json: null,
          source: { url: url.toString(), http_status: 404, sha256: null, bytes: 0 },
        };
      }

      if (response.status !== 200) {
        discardBody(response);
        throw new OperationalFetchError(`Upstream ${host} returned HTTP ${response.status}`);
      }

      const body = await readCapped(response, controller.signal, host);
      const source = {
        url: url.toString(),
        http_status: 200,
        sha256: await sha256Hex(body),
        bytes: body.byteLength,
      };
      try {
        return { found: true, json: JSON.parse(new TextDecoder().decode(body)), source };
      } catch {
        throw new OperationalFetchError(`Upstream ${host} returned malformed JSON`);
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

export function textList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => textOrNull(item) !== null) : [];
}
