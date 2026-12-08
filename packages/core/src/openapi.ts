import { SERVER_INFO, TOOL_DEFINITIONS } from "./mcp.ts";
import { PRICING_CATALOG } from "./pricing.ts";

const jsonContent = (schema: Record<string, unknown>) => ({ "application/json": { schema } });
const errorResponseSpec = (description: string) => ({
  description,
  content: jsonContent({ $ref: "#/components/schemas/Error" }),
});

const EXAMPLES: Record<string, Record<string, unknown>> = {
  lookup_company_filings: { ticker_or_cik: "AAPL", form_types: ["10-K", "10-Q"], limit: 5 },
  extract_xbrl_financials: { ticker_or_cik: "AAPL", metrics: ["revenue", "net_income"], years: 3 },
  screen_recent_8k_events: { ticker_or_cik: "AAPL", limit: 10 },
  verify_lei_entity: { lei: "HWUPKR0MPOU8FGXBT394" },
};

export function buildOpenApiDocument(serverUrl: string): Record<string, unknown> {
  const paths: Record<string, unknown> = {
    "/health": {
      get: {
        operationId: "health",
        summary: "Service status",
        security: [],
        responses: { "200": { description: "Service is up", content: jsonContent({ type: "object" }) } },
      },
    },
  };

  for (const tool of TOOL_DEFINITIONS) {
    paths[`/v1/${tool.name}`] = {
      post: {
        operationId: tool.name,
        summary: tool.title,
        description: tool.description,
        "x-price-usd": PRICING_CATALOG[tool.name].priceUsd,
        requestBody: {
          required: true,
          content: { "application/json": { schema: tool.inputSchema, example: EXAMPLES[tool.name] } },
        },
        responses: {
          "200": {
            description: "Evidence receipt",
            content: jsonContent({ $ref: "#/components/schemas/Receipt" }),
          },
          "400": errorResponseSpec("Invalid input or unknown company. Not billed."),
          "401": errorResponseSpec("Missing or invalid API key."),
          "402": errorResponseSpec("Payment required or payment could not be confirmed."),
          "502": errorResponseSpec("SEC or GLEIF request failed. Not billed."),
          "504": errorResponseSpec("SEC or GLEIF request timed out. Not billed."),
        },
      },
    };
  }

  return {
    openapi: "3.0.2",
    info: {
      title: "EdgarPulse API",
      version: SERVER_INFO.version,
      description:
        "SEC EDGAR filings, normalized XBRL financials, 8-K event flags and GLEIF LEI verification, returned as hashed edgarpulse_receipt_v1 JSON.",
      license: { name: "MIT", url: "https://opensource.org/licenses/MIT" },
    },
    servers: [{ url: serverUrl }],
    security: [{ ApiKeyAuth: [] }, { BearerAuth: [] }],
    paths,
    components: {
      securitySchemes: {
        ApiKeyAuth: { type: "apiKey", in: "header", name: "X-API-Key" },
        BearerAuth: { type: "http", scheme: "bearer" },
      },
      schemas: {
        Receipt: {
          type: "object",
          required: [
            "schema_version",
            "tool",
            "timestamp_utc",
            "target_hash",
            "status",
            "summary",
            "data",
            "findings",
            "sources",
            "not_tested",
            "receipt_sha256",
          ],
          properties: {
            schema_version: { type: "string", enum: ["edgarpulse_receipt_v1"] },
            tool: { type: "string", enum: TOOL_DEFINITIONS.map((tool) => tool.name) },
            timestamp_utc: { type: "string", format: "date-time" },
            target_hash: { type: "string", pattern: "^[a-f0-9]{64}$" },
            status: { type: "string", enum: ["pass", "fail", "partial"] },
            summary: { type: "string" },
            data: { type: "object" },
            findings: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "severity", "locator", "message"],
                properties: {
                  id: { type: "string" },
                  severity: { type: "string", enum: ["error", "warning", "info"] },
                  locator: { type: "string" },
                  message: { type: "string" },
                },
              },
            },
            sources: {
              type: "array",
              items: {
                type: "object",
                required: ["url", "http_status", "sha256", "bytes"],
                properties: {
                  url: { type: "string", format: "uri" },
                  http_status: { type: "integer" },
                  sha256: { type: "string", nullable: true },
                  bytes: { type: "integer" },
                },
              },
            },
            not_tested: {
              type: "array",
              items: {
                type: "object",
                required: ["item", "reason"],
                properties: { item: { type: "string" }, reason: { type: "string" } },
              },
            },
            receipt_sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
          },
        },
        Error: {
          type: "object",
          required: ["error"],
          properties: { error: { type: "string" }, message: { type: "string" } },
        },
      },
    },
  };
}
