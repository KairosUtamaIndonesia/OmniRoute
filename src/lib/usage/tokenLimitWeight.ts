/**
 * Per-API-key token limits: how much a prompt-cache READ token counts.
 *
 * Setting `tokenLimitCacheReadWeight` (0..1, default 1). Cache-read tokens are a
 * breakdown already inside the input total (migration 012), so the billable total is
 *   (input - cacheRead) + cacheRead * W + (reasoning > output ? output + reasoning : output)
 * Reasoning is a subset of output unless the provider reports it as a separate bucket
 * (then both are billed, #15496). Cache CREATION tokens stay inside input at full weight.
 *
 * This file holds the ONE formula. The live counter (computeBillableTokens in
 * open-sse/handlers/chatCore/upstreamTimeouts.ts) and the usage_history seed
 * (seedWindowUsageFromHistory in open-sse/services/tokenLimitCounter.ts) both call
 * weightedBillableTokens, so they cannot drift.
 *
 * Existing counters are NOT rewritten when the setting changes: only usage recorded
 * after the change uses the new weight. A cold window seeded from usage_history
 * re-weights that window's history with the weight current at seed time.
 */
import { getDbInstance } from "./../db/core";

export const TOKEN_LIMIT_CACHE_READ_WEIGHT_KEY = "tokenLimitCacheReadWeight";
export const TOKEN_LIMIT_CACHE_READ_WEIGHT_DEFAULT = 1;

export interface TokenLimitUsageParts {
  input: number;
  cacheRead?: number;
  output: number;
  reasoning?: number;
}

/** Non-finite or non-numeric -> default (1); otherwise clamped into [0, 1]. */
export function normalizeCacheReadWeight(value: unknown): number {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n)) return TOKEN_LIMIT_CACHE_READ_WEIGHT_DEFAULT;
  return Math.min(1, Math.max(0, n));
}

function nonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * The single billable-token formula. Clamps cacheRead into [0, input], rounds the
 * total down to an integer once per call (the 1e-6 absorbs float noise such as
 * 0.1 * 235000 = 23500.000000000004 vs 29999.999999999996). At weight 1 every term is an
 * integer, so the result equals input + (reasoning > output ? output + reasoning : output).
 */
export function weightedBillableTokens(parts: TokenLimitUsageParts, weight: number): number {
  const w = normalizeCacheReadWeight(weight);
  const input = nonNegative(parts.input);
  const cacheRead = Math.min(nonNegative(parts.cacheRead), input);
  const output = nonNegative(parts.output);
  const reasoning = nonNegative(parts.reasoning);
  const total =
    input - cacheRead + cacheRead * w + (reasoning > output ? output + reasoning : output);
  return Math.floor(total + 1e-6);
}

// Synchronous 5 s cache (same TTL as the settings read cache): the live recorders
// and the seed transaction are synchronous, so they cannot await getCachedSettings().
const TTL_MS = 5_000;
let cached: { value: number; expiresAt: number } | null = null;

/** Drop the cached weight (called by updateSettings and tests). */
export function resetCacheReadWeightCache(): void {
  cached = null;
}

/** Current weight, synchronous, at most one single-row read per 5 s. Falls back to 1. */
export function readCacheReadWeightSync(now = Date.now()): number {
  if (cached && now < cached.expiresAt) return cached.value;
  let value = TOKEN_LIMIT_CACHE_READ_WEIGHT_DEFAULT;
  try {
    const row = getDbInstance()
      .prepare("SELECT value FROM key_value WHERE namespace = 'settings' AND key = ?")
      .get(TOKEN_LIMIT_CACHE_READ_WEIGHT_KEY) as { value?: string } | undefined;
    if (row && typeof row.value === "string")
      value = normalizeCacheReadWeight(JSON.parse(row.value));
  } catch {
    value = TOKEN_LIMIT_CACHE_READ_WEIGHT_DEFAULT;
  }
  cached = { value, expiresAt: now + TTL_MS };
  return value;
}

/** Async accessor through the shared settings cache. */
export async function getCacheReadWeight(): Promise<number> {
  const { getCachedSettings } = await import("@/lib/db/readCache");
  const settings = await getCachedSettings();
  return normalizeCacheReadWeight(settings[TOKEN_LIMIT_CACHE_READ_WEIGHT_KEY]);
}
