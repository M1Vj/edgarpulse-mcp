import {
  PRICING_CATALOG,
  constantTimeEqual,
  jsonResponse,
  sha256Hex,
  type EdgarPulseToolName,
  type FetchLike,
} from "../../../packages/core/src/index.ts";

export type PaymentMode = "disabled" | "api_key" | "x402" | "hybrid";

export interface WorkerEnv {
  EDGARPULSE_PAYMENT_MODE?: string;
  EDGARPULSE_X402_PAY_TO?: string;
  EDGARPULSE_X402_NETWORK?: string;
  EDGARPULSE_X402_ASSET?: string;
  EDGARPULSE_X402_ASSET_NAME?: string;
  EDGARPULSE_X402_FACILITATOR_URL?: string;
  EDGARPULSE_API_KEYS_SHA256?: string;
}

const DEFAULT_X402_NETWORK = "eip155:8453";
const DEFAULT_BASE_USDC_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const FACILITATOR_TIMEOUT_MS = 8_000;

export function resolvePaymentMode(env: WorkerEnv): PaymentMode {
  const raw = (env.EDGARPULSE_PAYMENT_MODE ?? "hybrid").trim().toLowerCase();
  if (raw === "disabled" || raw === "api_key" || raw === "x402" || raw === "hybrid") {
    return raw;
  }
  return "hybrid";
}

export interface X402PaymentRequirement {
  scheme: "exact";
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { name: string; version: "2" };
}

export interface PaymentRequiredPayload {
  x402Version: 2;
  error: string;
  resource: { url: string; description: string; mimeType: "application/json" };
  accepts: [X402PaymentRequirement];
  extensions: Record<string, unknown>;
}

export interface X402PaymentPayload {
  x402Version: 2;
  accepted: Record<string, unknown>;
  payload: Record<string, unknown>;
}

function encodeBase64Utf8(input: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(input)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function decodeBase64Utf8(encoded: string): string {
  const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function decodeAndValidatePaymentSignature(
  rawHeader: string,
  expected: X402PaymentRequirement,
): { ok: true; paymentPayload: X402PaymentPayload } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeBase64Utf8(rawHeader));
  } catch {
    return { ok: false, error: "PAYMENT-SIGNATURE header is not base64-encoded JSON." };
  }
  if (!isPlainObject(parsed) || parsed["x402Version"] !== 2) {
    return { ok: false, error: "PAYMENT-SIGNATURE must be an object with x402Version: 2." };
  }
  if (!isPlainObject(parsed["payload"])) {
    return { ok: false, error: "PAYMENT-SIGNATURE must include a non-null payload object." };
  }
  const accepted = parsed["accepted"];
  if (
    !isPlainObject(accepted) ||
    accepted["scheme"] !== expected.scheme ||
    accepted["network"] !== expected.network ||
    accepted["amount"] !== expected.amount ||
    accepted["asset"] !== expected.asset ||
    accepted["payTo"] !== expected.payTo
  ) {
    return { ok: false, error: "PAYMENT-SIGNATURE accepted requirements do not match server paymentRequirements." };
  }
  return { ok: true, paymentPayload: parsed as unknown as X402PaymentPayload };
}

export function buildPaymentRequiredPayload(
  tool: EdgarPulseToolName,
  resourceUrl: string,
  env: WorkerEnv,
  errorMessage: string,
): PaymentRequiredPayload {
  const pricing = PRICING_CATALOG[tool];
  const network = env.EDGARPULSE_X402_NETWORK?.trim() || DEFAULT_X402_NETWORK;
  const assetName =
    env.EDGARPULSE_X402_ASSET_NAME?.trim() ||
    (network === DEFAULT_X402_NETWORK ? "USD Coin" : "USDC");
  return {
    x402Version: 2,
    error: errorMessage,
    resource: {
      url: resourceUrl,
      description: `EdgarPulse (${tool}): $${pricing.priceUsd} USD`,
      mimeType: "application/json",
    },
    accepts: [
      {
        scheme: "exact",
        network,
        amount: pricing.usdcAtomicAmount,
        asset: env.EDGARPULSE_X402_ASSET?.trim() || DEFAULT_BASE_USDC_ASSET,
        payTo: env.EDGARPULSE_X402_PAY_TO?.trim() ?? "",
        maxTimeoutSeconds: 60,
        extra: { name: assetName, version: "2" },
      },
    ],
    extensions: {},
  };
}

export function build402Response(
  tool: EdgarPulseToolName,
  resourceUrl: string,
  env: WorkerEnv,
  errorMessage: string,
): Response {
  const payload = buildPaymentRequiredPayload(tool, resourceUrl, env, errorMessage);
  return jsonResponse(payload, 402, {
    "PAYMENT-REQUIRED": encodeBase64Utf8(JSON.stringify(payload)),
    "Cache-Control": "no-store",
  });
}

function apiKeyRejection(error: "MISSING_API_KEY" | "INVALID_API_KEY"): Response {
  return jsonResponse({ error, message: "A valid API key is required." }, 401, {
    "WWW-Authenticate": 'Bearer realm="edgarpulse-mcp"',
    "Cache-Control": "no-store",
  });
}

// RapidAPI forwards the consumer's own Authorization header, so no candidate may shadow another.
function extractPresentedApiKeys(headers: Headers): string[] {
  const bearer = /^Bearer\s+(.+)$/i.exec(headers.get("authorization")?.trim() ?? "")?.[1];
  return [headers.get("x-rapidapi-proxy-secret"), headers.get("x-api-key"), bearer]
    .map((key) => key?.trim() ?? "")
    .filter((key) => key !== "");
}

export async function hasValidApiKeyHeader(headers: Headers, env: WorkerEnv): Promise<boolean> {
  const presented = extractPresentedApiKeys(headers);
  if (presented.length === 0) return false;
  const allowed = (env.EDGARPULSE_API_KEYS_SHA256 ?? "")
    .split(",")
    .map((hash) => hash.trim().toLowerCase())
    .filter((hash) => /^[a-f0-9]{64}$/.test(hash));
  let matched = false;
  for (const presentedHash of await Promise.all(presented.map((key) => sha256Hex(key)))) {
    for (const hash of allowed) {
      if (constantTimeEqual(presentedHash, hash)) matched = true;
    }
  }
  return matched;
}

export interface X402SettlementContext {
  facilitatorUrl: string;
  paymentPayload: X402PaymentPayload;
  paymentRequirements: X402PaymentRequirement;
  tool: EdgarPulseToolName;
  resourceUrl: string;
  env: WorkerEnv;
  facilitatorFetchImpl?: FetchLike;
}

async function callFacilitator(
  context: X402SettlementContext,
  action: "verify" | "settle",
): Promise<Record<string, unknown>> {
  const fetchImpl = context.facilitatorFetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FACILITATOR_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${context.facilitatorUrl}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        x402Version: 2,
        paymentPayload: context.paymentPayload,
        paymentRequirements: context.paymentRequirements,
      }),
      redirect: "manual",
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const body: unknown = await response.json();
    return isPlainObject(body) ? body : {};
  } finally {
    clearTimeout(timer);
  }
}

export type SettlementResult =
  | { settled: true; paymentResponseHeader: string }
  | { settled: false; response: Response };

export async function settleX402Payment(context: X402SettlementContext): Promise<SettlementResult> {
  const failed = (message: string): SettlementResult => ({
    settled: false,
    response: build402Response(context.tool, context.resourceUrl, context.env, message),
  });
  try {
    const data = await callFacilitator(context, "settle");
    if (data["success"] !== true || typeof data["transaction"] !== "string" || data["transaction"] === "") {
      return failed("Payment settlement was not confirmed with a transaction hash; failing closed.");
    }
    return { settled: true, paymentResponseHeader: encodeBase64Utf8(JSON.stringify(data)) };
  } catch (error) {
    return failed(`Payment settlement failed (${error instanceof Error ? error.message : String(error)}).`);
  }
}

export interface PaymentGateResult {
  allowed: boolean;
  response?: Response;
  settlement?: X402SettlementContext;
}

export interface EvaluatePaymentGateOptions {
  request: Request;
  tool: EdgarPulseToolName;
  env: WorkerEnv;
  facilitatorFetchImpl?: FetchLike;
}

export async function evaluatePaymentGate(options: EvaluatePaymentGateOptions): Promise<PaymentGateResult> {
  const { request, tool, env } = options;
  const mode = resolvePaymentMode(env);
  if (mode === "disabled") return { allowed: true };

  const deny = (message: string): PaymentGateResult => ({
    allowed: false,
    response: build402Response(tool, request.url, env, message),
  });

  if (mode === "api_key" || mode === "hybrid") {
    if (await hasValidApiKeyHeader(request.headers, env)) return { allowed: true };
    if (mode === "api_key") {
      const missing = extractPresentedApiKeys(request.headers).length === 0;
      return {
        allowed: false,
        response: apiKeyRejection(missing ? "MISSING_API_KEY" : "INVALID_API_KEY"),
      };
    }
  }

  const header = request.headers.get("payment-signature")?.trim();
  if (!header) {
    return deny(`Payment required ($${PRICING_CATALOG[tool].priceUsd} USD) or valid API key.`);
  }

  const facilitatorUrl = (env.EDGARPULSE_X402_FACILITATOR_URL ?? "").trim().replace(/\/$/, "");
  if (!facilitatorUrl || !env.EDGARPULSE_X402_PAY_TO?.trim()) {
    return deny("x402 facilitator or payTo address is not configured; failing closed.");
  }

  const paymentRequirements = buildPaymentRequiredPayload(tool, request.url, env, "").accepts[0];
  const decoded = decodeAndValidatePaymentSignature(header, paymentRequirements);
  if (!decoded.ok) return deny(decoded.error);

  const settlement: X402SettlementContext = {
    facilitatorUrl,
    paymentPayload: decoded.paymentPayload,
    paymentRequirements,
    tool,
    resourceUrl: request.url,
    env,
    facilitatorFetchImpl: options.facilitatorFetchImpl,
  };
  try {
    const verification = await callFacilitator(settlement, "verify");
    if (verification["isValid"] !== true) {
      return deny("Payment signature could not be verified by facilitator.");
    }
  } catch (error) {
    return deny(`Payment verification failed (${error instanceof Error ? error.message : String(error)}).`);
  }
  return { allowed: true, settlement };
}
