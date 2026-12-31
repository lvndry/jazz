/**
 * Normalize provider-reported per-call costs from router response metadata. OpenRouter, OrcaRouter,
 * MartLLM, AI API and Vercel AI Gateway each expose the charge under a different response shape; this module keeps
 * that provider-specific parsing out of both the streaming and non-streaming LLM paths.
 */

import { isRecord } from "@jazz/core/utils/is-record";

/** Read a non-negative USD charge from a router's AI SDK provider metadata. */
export function routerBilledCostUSD(provider: string, metadata: unknown): number | undefined {
  if (!isRecord(metadata)) {
    return undefined;
  }

  switch (provider) {
    case "ai_gateway": {
      const gatewayMetadata = metadata["gateway"];
      return isRecord(gatewayMetadata) ? finiteCostUSD(gatewayMetadata["cost"]) : undefined;
    }
    case "openrouter": {
      const openRouterMetadata = metadata["openrouter"];
      if (!isRecord(openRouterMetadata) || !isRecord(openRouterMetadata["usage"])) {
        return undefined;
      }
      return finiteCostUSD(openRouterMetadata["usage"]["cost"]);
    }
    case "aiapi_network":
    case "martllm":
    case "orcarouter": {
      const usageCostMetadata = metadata[provider];
      return isRecord(usageCostMetadata)
        ? finiteCostUSD(usageCostMetadata["billedCostUSD"])
        : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * Read `usage.cost_usd` from a parsed response or streaming chunk: OrcaRouter's optional per-call
 * cost annotation, and the charge MartLLM and AI API put on every chat reply (the final chunk of a
 * stream).
 */
export function usageCostUSD(response: unknown): number | undefined {
  if (!isRecord(response) || !isRecord(response["usage"])) {
    return undefined;
  }
  return finiteCostUSD(response["usage"]["cost_usd"]);
}

function finiteCostUSD(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}
