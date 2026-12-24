import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-claude-quota-hdr-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.REQUIRE_API_KEY = "false";
process.env.INITIAL_PASSWORD = "";
process.env.DASHBOARD_PASSWORD = "";
process.env.API_KEY_SECRET = "test-claude-quota-header-sync";
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const readCacheDb = await import("../../src/lib/db/readCache.ts");
const callLogs = await import("../../src/lib/usage/callLogs.ts");
const quotaCache = await import("../../src/domain/quotaCache.ts");
const { isQuotaHealthy, markQuotaHealthy } = await import("../../src/domain/quotaCacheState.ts");
const { maybeMarkChatAccountExhaustedFrom429 } =
  await import("../../src/sse/services/chatQuotaExhaustion.ts");
const { handleChat } = await import("../../src/sse/handlers/chat.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const { clearInflight } = await import("../../open-sse/services/requestDedup.ts");
const { clearAllModelLockouts, isModelLocked } =
  await import("../../open-sse/services/accountFallback.ts");
const { normalizeClaudeUsageQuotas } = await import("../../open-sse/services/usage/claudeQuota.ts");
const { _resetClaudeUsagePollingState } = await import("../../open-sse/services/usage/claude.ts");
const { resetAllCircuitBreakers } = await import("../../src/shared/utils/circuitBreaker.ts");
const { flushProxyLogsSync } = await import("../../src/lib/proxyLogger.ts");
const originalFetch = globalThis.fetch;

const EXPLICIT_QUOTA_ERROR =
  "This request would exceed your account's rate limit. Please try again later.";

async function resetAll() {
  globalThis.fetch = originalFetch;
  delete process.env.CLAUDE_SEAT_PINNING_ENABLED;
  clearInflight();
  resetAllCircuitBreakers();
  clearAllModelLockouts();
  quotaCache.__clearForTests();
  _resetClaudeUsagePollingState();
  readCacheDb.invalidateDbCache();
  await callLogs.waitForCallLogSaves(2000);
  flushProxyLogsSync();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  initTranslators();
}

test.beforeEach(async () => {
  await resetAll();
  await settingsDb.updateSettings({
    fallbackStrategy: "fill-first",
    autoDbBackup: false,
    requestRetry: 0,
    maxRetryIntervalSec: 0,
  });
});

test.afterEach(async () => {
  await resetAll();
});

test.after(() => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("live 429 unified-5h rejection overrides stale headroom cache so the whole connection cools down", async () => {
  const conn = await providersDb.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name: "claude-live-429-header",
    accessToken: "sk-ant-oat-live-429",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    isActive: true,
    testStatus: "active",
    providerSpecificData: {},
  });

  // Seed fresh (<5 min) quotaCache showing remaining headroom right before hitting the 5h wall.
  const now = Date.now();
  const resetEpochSec = Math.floor((now + 3 * 3_600_000) / 1000);
  const expectedResetIso = new Date(resetEpochSec * 1000).toISOString();
  const staleHeadroom = normalizeClaudeUsageQuotas({
    five_hour: { utilization: 87, resets_at: expectedResetIso },
    seven_day: { utilization: 90, resets_at: new Date(now + 24 * 3_600_000).toISOString() },
  });
  quotaCache.setQuotaCache(conn.id, "claude", staleHeadroom.quotas, staleHeadroom.modelQuotas);
  markQuotaHealthy(conn.id);

  globalThis.fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.includes("/v1/messages")) {
      return new Response("{}", { headers: { "Content-Type": "application/json" } });
    }
    return new Response(
      JSON.stringify({
        type: "error",
        error: { type: "rate_limit_error", message: EXPLICIT_QUOTA_ERROR },
      }),
      {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "anthropic-ratelimit-unified-status": "rejected",
          "anthropic-ratelimit-unified-representative-claim": "five_hour",
          "anthropic-ratelimit-unified-reset": String(resetEpochSec),
          "anthropic-ratelimit-unified-5h-status": "rejected",
          "anthropic-ratelimit-unified-5h-reset": String(resetEpochSec),
          "retry-after": String(3 * 3600),
        },
      }
    );
  };

  const res = await handleChat(
    new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude/claude-opus-5-5",
        stream: false,
        messages: [{ role: "user", content: "trigger 5h wall" }],
      }),
    })
  );

  const updated = await providersDb.getProviderConnectionById(conn.id);
  assert.equal(res.status, 429);
  assert.equal(
    updated.testStatus,
    "unavailable",
    "connection must enter cooldown, not stay active"
  );
  assert.equal(updated.rateLimitedUntil, expectedResetIso, "cooldown must use the live 5h reset");
  assert.equal(
    isModelLocked("claude", conn.id, "claude-opus-5-5"),
    false,
    "account-wide 5h wall must not be downgraded to a model-only lockout"
  );
  assert.equal(isQuotaHealthy(conn.id), false, "live 429 must clear the 30m healthy override");
});

test("maybeMarkChatAccountExhaustedFrom429 clears healthy override when Claude blocking scope is connection-wide", async () => {
  const connectionId = "claude-blocking-unmark-healthy";
  const now = Date.now();
  const usage = normalizeClaudeUsageQuotas({
    five_hour: { utilization: 100, resets_at: new Date(now + 2 * 3_600_000).toISOString() },
    seven_day: { utilization: 40, resets_at: new Date(now + 5 * 86_400_000).toISOString() },
  });
  quotaCache.setQuotaCache(connectionId, "claude", usage.quotas, usage.modelQuotas);
  markQuotaHealthy(connectionId);
  assert.equal(isQuotaHealthy(connectionId), true);

  await maybeMarkChatAccountExhaustedFrom429({
    connectionId,
    provider: "claude",
    model: "claude-opus-5-5",
    status: 429,
    errorText: EXPLICIT_QUOTA_ERROR,
    failureKind: "quota_exhausted",
    passthroughModels: undefined,
  });

  assert.equal(isQuotaHealthy(connectionId), false);
  assert.equal(
    quotaCache.isQuotaExhaustedForRequest(connectionId, "claude", "claude-opus-5-5"),
    true
  );
});

test("cold hydration from SQLite snapshots preserves Claude 5h exhaustion even when 7d has quota", async () => {
  const conn = await providersDb.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name: "claude-hydrate-5h",
    accessToken: "sk-ant-oat-hydrate",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    isActive: true,
    testStatus: "active",
    providerSpecificData: {},
  });

  const now = Date.now();
  const usage = normalizeClaudeUsageQuotas({
    five_hour: { utilization: 100, resets_at: new Date(now + 2 * 3_600_000).toISOString() },
    seven_day: { utilization: 55, resets_at: new Date(now + 5 * 86_400_000).toISOString() },
  });
  quotaCache.setQuotaCache(conn.id, "claude", usage.quotas, usage.modelQuotas);

  // Drop in-memory cache to simulate process restart / cold hydration from quota_snapshots.
  quotaCache.__clearForTests();

  assert.equal(
    quotaCache.isQuotaExhaustedForRequest(conn.id, "claude", "claude-opus-5-5"),
    true,
    "hydrated Claude 5h=0% window must block requests even when 7d still has remaining quota"
  );
  assert.equal(
    quotaCache.isAccountQuotaExhausted(conn.id),
    true,
    "isAccountQuotaExhausted must reflect exhausted Claude global windows"
  );
});
