import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-token-limit-weight-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const tokenLimits = await import("../../src/lib/db/tokenLimits.ts");
const counter = await import("../../open-sse/services/tokenLimitCounter.ts");
const weight = await import("../../src/lib/usage/tokenLimitWeight.ts");
const { computeBillableTokens } =
  await import("../../open-sse/handlers/chatCore/upstreamTimeouts.ts");
const { updateSettingsSchema } = await import("../../src/shared/validation/settingsSchemas.ts");

const flush = () => new Promise((r) => setTimeout(r, 20));
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const IN_WINDOW = new Date(Date.UTC(2026, 0, 12)).toISOString();

test.beforeEach(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  counter.clearTokenLimitCache();
  weight.resetCacheReadWeightCache();
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const f = weight.weightedBillableTokens;

test("W=1 gives exactly the upstream rule: reasoning inside output is not added again", () => {
  assert.equal(f({ input: 240000, cacheRead: 235000, output: 1200, reasoning: 30 }, 1), 241200);
  assert.equal(f({ input: 10, output: 5, reasoning: 2 }, 1), 15);
});

test("reasoning larger than output is a separate bucket: both are billed (#15496)", () => {
  assert.equal(f({ input: 100, output: 50, reasoning: 80 }, 1), 100 + 50 + 80);
  assert.equal(f({ input: 100, cacheRead: 100, output: 50, reasoning: 80 }, 0), 50 + 80);
  assert.equal(
    f({ input: 240000, cacheRead: 235000, output: 50, reasoning: 80 }, 0.1),
    28500 + 130
  );
  // equal is a subset, not a separate bucket
  assert.equal(f({ input: 100, output: 50, reasoning: 50 }, 0.5), 150);
});

test("W=0.1 discounts only the cache-read part", () => {
  assert.equal(f({ input: 240000, cacheRead: 235000, output: 1200, reasoning: 0 }, 0.1), 29700);
});

test("W=0 drops cache reads entirely", () => {
  assert.equal(f({ input: 240000, cacheRead: 235000, output: 1200, reasoning: 0 }, 0), 6200);
});

test("cacheRead larger than input is clamped to input", () => {
  assert.equal(f({ input: 100, cacheRead: 5000, output: 10, reasoning: 0 }, 0), 10);
  assert.equal(f({ input: 100, cacheRead: 5000, output: 10, reasoning: 0 }, 1), 110);
});

test("missing or negative cache fields behave as zero cache", () => {
  assert.equal(f({ input: 100, output: 10, reasoning: 0 }, 0.1), 110);
  assert.equal(f({ input: 100, cacheRead: -50, output: 10, reasoning: 0 }, 0.1), 110);
});

test("total is rounded down once per call, float noise does not lose a token", () => {
  assert.equal(f({ input: 15, cacheRead: 15, output: 0, reasoning: 0 }, 0.1), 1);
  assert.equal(f({ input: 3, cacheRead: 3, output: 0, reasoning: 0 }, 0.5), 1);
  assert.equal(
    f({ input: 240000, cacheRead: 235000, output: 1200, reasoning: 0 }, 0.7),
    5000 + 164500 + 1200
  );
});

test("normalizeCacheReadWeight defaults to 1 for bad values and clamps", () => {
  assert.equal(weight.normalizeCacheReadWeight(undefined), 1);
  assert.equal(weight.normalizeCacheReadWeight("abc"), 1);
  assert.equal(weight.normalizeCacheReadWeight(NaN), 1);
  assert.equal(weight.normalizeCacheReadWeight(-1), 0);
  assert.equal(weight.normalizeCacheReadWeight(3), 1);
  assert.equal(weight.normalizeCacheReadWeight(0.1), 0.1);
  assert.equal(weight.normalizeCacheReadWeight(0), 0);
});

test("computeBillableTokens: Anthropic shape (input excludes cache, cache read/creation separate)", () => {
  const usage = {
    input_tokens: 5000,
    cache_read_input_tokens: 235000,
    cache_creation_input_tokens: 1000,
    output_tokens: 1200,
  };
  // input = 241000 (creation stays at full weight), cacheRead = 235000
  assert.equal(computeBillableTokens(usage), 241000 + 1200);
  assert.equal(computeBillableTokens(usage, 0.1), 6000 + 23500 + 1200);
});

test("computeBillableTokens: OpenAI shape (prompt_tokens_details.cached_tokens)", () => {
  const usage = {
    prompt_tokens: 240000,
    completion_tokens: 1200,
    prompt_tokens_details: { cached_tokens: 235000 },
  };
  assert.equal(computeBillableTokens(usage), 241200);
  assert.equal(computeBillableTokens(usage, 0.1), 29700);
});

test("computeBillableTokens without cache fields is unchanged at any weight", () => {
  const usage = { prompt_tokens: 10, completion_tokens: 5, reasoning_tokens: 2 };
  assert.equal(computeBillableTokens(usage, 0.1), 15);
  assert.equal(computeBillableTokens(usage, 1), 15);
});

test("computeBillableTokens at W=1 equals the upstream rule on a separate reasoning bucket", () => {
  const usage = {
    prompt_tokens: 100,
    completion_tokens: 50,
    completion_tokens_details: { reasoning_tokens: 80 },
    prompt_tokens_details: { cached_tokens: 60 },
  };
  assert.equal(computeBillableTokens(usage, 1), 100 + 50 + 80);
  assert.equal(computeBillableTokens(usage), 100 + 50 + 80); // setting unset -> default 1
  assert.equal(computeBillableTokens(usage, 0), 40 + 50 + 80);
});

test("setting defaults to 1 and is validated to [0,1]", async () => {
  const s = await settingsDb.getSettings();
  assert.equal(s.tokenLimitCacheReadWeight, 1);
  assert.equal(updateSettingsSchema.safeParse({ tokenLimitCacheReadWeight: 0.1 }).success, true);
  assert.equal(updateSettingsSchema.safeParse({ tokenLimitCacheReadWeight: 0 }).success, true);
  assert.equal(updateSettingsSchema.safeParse({ tokenLimitCacheReadWeight: 1 }).success, true);
  assert.equal(updateSettingsSchema.safeParse({ tokenLimitCacheReadWeight: 1.5 }).success, false);
  assert.equal(updateSettingsSchema.safeParse({ tokenLimitCacheReadWeight: -0.1 }).success, false);
});

test("sync reader reflects the stored setting; default 1 when unset", async () => {
  assert.equal(weight.readCacheReadWeightSync(), 1);
  await settingsDb.updateSettings({ tokenLimitCacheReadWeight: 0.1 });
  assert.equal(weight.readCacheReadWeightSync(), 0.1);
  assert.equal(await weight.getCacheReadWeight(), 0.1);
});

function insertRow(
  apiKeyId: string,
  usage: { input: number; output: number; cacheRead: number; reasoning?: number },
  ts = IN_WINDOW,
  provider = "openai",
  model = "gpt-4o"
) {
  core
    .getDbInstance()
    .prepare(
      `INSERT INTO usage_history
         (provider, model, api_key_id, tokens_input, tokens_output,
          tokens_cache_read, tokens_cache_creation, tokens_reasoning, success, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, 1, ?)`
    )
    .run(
      provider,
      model,
      apiKeyId,
      usage.input,
      usage.output,
      usage.cacheRead,
      usage.reasoning ?? 0,
      ts
    );
}

const calls = [
  { input: 240000, output: 1200, cacheRead: 235000, reasoning: 0 },
  { input: 15, output: 0, cacheRead: 15, reasoning: 0 },
  { input: 100, output: 10, cacheRead: 5000, reasoning: 3 }, // bad data, clamped
  { input: 777, output: 5, cacheRead: 0, reasoning: 0 },
  { input: 500, output: 20, cacheRead: 400, reasoning: 90 }, // separate reasoning bucket
];

test("seed from usage_history equals the sum of live increments at W=0.1", async () => {
  await settingsDb.updateSettings({ tokenLimitCacheReadWeight: 0.1 });
  const limit = tokenLimits.upsertTokenLimit({
    apiKeyId: "kw",
    scopeType: "global",
    tokenLimit: 10_000_000,
    resetInterval: "monthly",
  });
  let live = 0;
  for (const c of calls) {
    insertRow("kw", c);
    live += computeBillableTokens(
      {
        prompt_tokens: c.input,
        completion_tokens: c.output,
        completion_tokens_details: { reasoning_tokens: c.reasoning },
        prompt_tokens_details: { cached_tokens: c.cacheRead },
      },
      0.1
    );
  }
  assert.equal(counter.seedWindowUsageFromHistory(limit, NOW), live);
});

test("seed at W=1 equals today's plain sum", async () => {
  const limit = tokenLimits.upsertTokenLimit({
    apiKeyId: "kw1",
    scopeType: "global",
    tokenLimit: 10_000_000,
    resetInterval: "monthly",
  });
  let plain = 0;
  for (const c of calls) {
    insertRow("kw1", c);
    plain += c.input + (c.reasoning > c.output ? c.output + c.reasoning : c.output);
  }
  assert.equal(counter.seedWindowUsageFromHistory(limit, NOW), plain);
});

test("a changed setting applies to the next call and leaves the counted total alone", async () => {
  const limit = tokenLimits.upsertTokenLimit({
    apiKeyId: "kc",
    scopeType: "global",
    tokenLimit: 10_000_000,
    resetInterval: "monthly",
  });
  const usage = {
    prompt_tokens: 240000,
    completion_tokens: 1200,
    prompt_tokens_details: { cached_tokens: 235000 },
  };
  const { windowStart } = tokenLimits.resetWindowIfElapsed(limit, Date.now());

  counter.recordTokenUsage(
    "kc",
    "openai",
    "gpt-4o",
    computeBillableTokens(usage, await weight.getCacheReadWeight())
  );
  await flush();
  assert.equal(tokenLimits.getWindowUsage(limit, Date.now()), 241200);

  await settingsDb.updateSettings({ tokenLimitCacheReadWeight: 0.1 });
  assert.equal(tokenLimits.getWindowUsage(limit, Date.now()), 241200); // not rewritten

  counter.recordTokenUsage(
    "kc",
    "openai",
    "gpt-4o",
    computeBillableTokens(usage, await weight.getCacheReadWeight())
  );
  await flush();
  assert.equal(tokenLimits.getWindowUsage(limit, Date.now()), 241200 + 29700);
  assert.ok(windowStart);
});

test("the per-key token limit gets the discounted total, tpm keeps the full total", async () => {
  const { recordStreamingUsageStats } =
    await import("../../open-sse/handlers/chatCore/streamingUsageStats.ts");
  const { getKeyQuotaCounters } = await import("../../src/lib/db/keyQuota.ts");
  await settingsDb.updateSettings({ tokenLimitCacheReadWeight: 0.1 });
  const limit = tokenLimits.upsertTokenLimit({
    apiKeyId: "kt",
    scopeType: "global",
    tokenLimit: 10_000_000,
    resetInterval: "monthly",
  });
  // A warm counter, so the first call is not also seeded from the history row it just wrote.
  const { windowStart } = tokenLimits.resetWindowIfElapsed(limit, Date.now());
  tokenLimits.incrementWindowTokens(limit.id, windowStart, 0);

  recordStreamingUsageStats(
    {
      prompt_tokens: 240000,
      completion_tokens: 1200,
      prompt_tokens_details: { cached_tokens: 235000 },
    },
    {
      provider: "openai",
      model: "gpt-4o",
      streamStatus: 200,
      startTime: Date.now() - 50,
      ttft: 5,
      streamErrorCode: null,
      connectionId: "c",
      apiKeyInfo: { id: "kt", name: "kt" },
      effectiveServiceTier: "standard",
      isCombo: false,
      comboStrategy: null,
    } as Parameters<typeof recordStreamingUsageStats>[1]
  );
  await flush();

  assert.equal(tokenLimits.getWindowUsage(limit, Date.now()), 29700);
  assert.equal(getKeyQuotaCounters("kt").tpmUsed, 241200);
});

const liveAt = (c: (typeof calls)[number], w: number) =>
  computeBillableTokens(
    {
      prompt_tokens: c.input,
      completion_tokens: c.output,
      completion_tokens_details: { reasoning_tokens: c.reasoning },
      prompt_tokens_details: { cached_tokens: c.cacheRead },
    },
    w
  );

test("recordedBefore is an exclusive upper bound on the weighted (W<1) seed path", async () => {
  await settingsDb.updateSettings({ tokenLimitCacheReadWeight: 0.1 });
  const limit = tokenLimits.upsertTokenLimit({
    apiKeyId: "kb",
    scopeType: "global",
    tokenLimit: 10_000_000,
    resetInterval: "monthly",
  });
  const t1 = Date.UTC(2026, 0, 13, 10);
  const t2 = Date.UTC(2026, 0, 13, 11);
  const t3 = Date.UTC(2026, 0, 13, 12);
  insertRow("kb", calls[0], new Date(t1).toISOString());
  insertRow("kb", calls[1], new Date(t2).toISOString());
  insertRow("kb", calls[3], new Date(t3).toISOString());

  const w = (i: number) => liveAt(calls[i], 0.1);
  assert.equal(counter.seedWindowUsageFromHistory(limit, NOW, t1), 0, "bound == row: excluded");
  assert.equal(counter.seedWindowUsageFromHistory(limit, NOW, t2), w(0));
  assert.equal(counter.seedWindowUsageFromHistory(limit, NOW, t3), w(0) + w(1));
  assert.equal(counter.seedWindowUsageFromHistory(limit, NOW, t3 + 1), w(0) + w(1) + w(3));
  assert.equal(counter.seedWindowUsageFromHistory(limit, NOW), w(0) + w(1) + w(3));
});

test("the weighted seed honours model and provider scope, with and without recordedBefore", async () => {
  await settingsDb.updateSettings({ tokenLimitCacheReadWeight: 0.1 });
  const t1 = Date.UTC(2026, 0, 13, 10);
  const t2 = Date.UTC(2026, 0, 13, 11);
  insertRow("ks", calls[0], new Date(t1).toISOString(), "openai", "gpt-4o");
  insertRow("ks", calls[4], new Date(t2).toISOString(), "anthropic", "claude-x");
  insertRow("other-key", calls[0], new Date(t1).toISOString(), "openai", "gpt-4o");
  const mk = (scopeType: "model" | "provider" | "global", scopeValue?: string) =>
    tokenLimits.upsertTokenLimit({
      apiKeyId: "ks",
      scopeType,
      scopeValue,
      tokenLimit: 10_000_000,
      resetInterval: "monthly",
    });
  const a = liveAt(calls[0], 0.1);
  const b = liveAt(calls[4], 0.1);
  assert.equal(counter.seedWindowUsageFromHistory(mk("model", "gpt-4o"), NOW), a);
  assert.equal(counter.seedWindowUsageFromHistory(mk("model", "claude-x"), NOW), b);
  assert.equal(counter.seedWindowUsageFromHistory(mk("provider", "anthropic"), NOW), b);
  assert.equal(counter.seedWindowUsageFromHistory(mk("provider", "openai"), NOW), a);
  assert.equal(counter.seedWindowUsageFromHistory(mk("global"), NOW), a + b);
  assert.equal(counter.seedWindowUsageFromHistory(mk("global"), NOW, t2), a);
  assert.equal(counter.seedWindowUsageFromHistory(mk("provider", "anthropic"), NOW, t2), 0);
  assert.equal(counter.seedWindowUsageFromHistory(mk("model", "claude-x"), NOW, t2 + 1), b);
});

test("with the weight unset, seed and live agree with the upstream rule and the recordedBefore bound", () => {
  const limit = tokenLimits.upsertTokenLimit({
    apiKeyId: "ku",
    scopeType: "global",
    tokenLimit: 10_000_000,
    resetInterval: "monthly",
  });
  const t1 = Date.UTC(2026, 0, 13, 10);
  const t2 = Date.UTC(2026, 0, 13, 11);
  insertRow("ku", calls[4], new Date(t1).toISOString());
  insertRow("ku", calls[0], new Date(t2).toISOString());
  const upstream = (c: (typeof calls)[number]) =>
    c.input + (c.reasoning > c.output ? c.output + c.reasoning : c.output);
  assert.equal(counter.seedWindowUsageFromHistory(limit, NOW, t2), upstream(calls[4]));
  assert.equal(
    counter.seedWindowUsageFromHistory(limit, NOW),
    upstream(calls[4]) + upstream(calls[0])
  );
  assert.equal(liveAt(calls[4], 1), upstream(calls[4]));
});
