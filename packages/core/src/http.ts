import { EdgarPulseError, InvalidInputError } from "./types.ts";

export const MAX_REQUEST_BYTES = 64 * 1024;

export const CORS_HEADERS: Readonly<Record<string, string>> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, X-RapidAPI-Proxy-Secret, PAYMENT-SIGNATURE, Mcp-Session-Id, MCP-Protocol-Version",
  "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE",
};

export function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS, ...extraHeaders },
  });
}

export function errorResponse(error: unknown): Response {
  if (error instanceof EdgarPulseError) {
    return jsonResponse({ error: error.code, message: error.message }, error.statusCode);
  }
  return jsonResponse({ error: "INTERNAL_ERROR", message: "Internal error" }, 500);
}

export async function readJsonBody(request: Request): Promise<unknown> {
  const tooLarge = () => new InvalidInputError(`Request body exceeds ${MAX_REQUEST_BYTES} bytes`);
  if (Number(request.headers.get("content-length")) > MAX_REQUEST_BYTES) throw tooLarge();
  // Chunked requests declare no length, so the cap has to be enforced while reading.
  const chunks: BlobPart[] = [];
  let total = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_REQUEST_BYTES) {
      reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value as Uint8Array<ArrayBuffer>);
  }
  const text = await new Blob(chunks).text();
  try {
    return JSON.parse(text);
  } catch {
    throw new InvalidInputError("Request body must be valid JSON", "INVALID_JSON");
  }
}
