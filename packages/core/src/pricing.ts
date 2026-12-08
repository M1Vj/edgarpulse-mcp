import type { EdgarPulseToolName } from "./types.ts";

export type ApifyPpeEventName =
  | "sec-filings-lookup"
  | "sec-xbrl-financials"
  | "sec-8k-events"
  | "gleif-lei-verify";

export interface ToolPricingEntry {
  tool: EdgarPulseToolName;
  apifyEvent: ApifyPpeEventName;
  priceUsd: string;
  /** Atomic USDC units (6 decimals). */
  usdcAtomicAmount: string;
}

export const PRICING_CATALOG: Record<EdgarPulseToolName, ToolPricingEntry> = {
  lookup_company_filings: {
    tool: "lookup_company_filings",
    apifyEvent: "sec-filings-lookup",
    priceUsd: "0.010",
    usdcAtomicAmount: "10000",
  },
  extract_xbrl_financials: {
    tool: "extract_xbrl_financials",
    apifyEvent: "sec-xbrl-financials",
    priceUsd: "0.020",
    usdcAtomicAmount: "20000",
  },
  screen_recent_8k_events: {
    tool: "screen_recent_8k_events",
    apifyEvent: "sec-8k-events",
    priceUsd: "0.015",
    usdcAtomicAmount: "15000",
  },
  verify_lei_entity: {
    tool: "verify_lei_entity",
    apifyEvent: "gleif-lei-verify",
    priceUsd: "0.010",
    usdcAtomicAmount: "10000",
  },
};
