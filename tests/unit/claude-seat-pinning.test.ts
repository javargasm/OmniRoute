/**
 * CLAUDE_SEAT_PINNING_ENABLED: one API key (one user) → one Claude seat, no mid-conversation
 * seat hops. Production evidence: 72 conversations served by 2–4 seats of one Team org
 * (41 hops < 2 min apart) and one seat serving 3 API keys before two seats were banned.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-claude-seat-pin-"));
process.env.DATA_DIR = dataDir;
process.env.REQUIRE_API_KEY = "false";
process.env.INITIAL_PASSWORD = "";
process.env.DASHBOARD_PASSWORD = "";
process.env.API_KEY_SECRET = "test-claude-seat-pinning";
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const seatPinsDb = await import("../../src/lib/db/claudeSeatPins.ts");
const quotaCache = await import("../../src/domain/quotaCache.ts");
const { normalizeClaudeUsageQuotas } = await import("../../open-sse/services/usage/claudeQuota.ts");
const { clearAllModelLockouts } = await import("../../open-sse/services/accountFallback.ts");
const { chooseClaudeSeat } = await import("../../src/sse/services/claudeSeatPin.ts");
const { handleChat } = await import("../../src/sse/handlers/chat.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const { clearInflight } = await import("../../open-sse/services/requestDedup.ts");
const { resetAllCircuitBreakers } = await import("../../src/shared/utils/circuitBreaker.ts");
const callLogs = await import("../../src/lib/usage/callLogs.ts");
const { flushProxyLogsSync } = await import("../../src/lib/proxyLogger.ts");
const originalFetch = globalThis.fetch;

function claudeJson(text = "OK", extraHeaders: Record<string, string> = {}): Response {
  return new Response(
    JSON.stringify({
      id: "msg-test",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 1 },
    }),
    { headers: { "Content-Type": "application/json", ...extraHeaders } }
  );
}

function rateLimited(): Response {
  return new Response(
    JSON.stringify({
      type: "error",
      error: { type: "rate_limit_error", message: "This request would exceed your rate limit." },
    }),
    { status: 429, headers: { "Content-Type": "application/json", "retry-after": "600" } }
  );
}

function quotaExhausted429(resetEpochSec?: number): Response {
  const reset = resetEpochSec ?? Math.floor((Date.now() + 3 * 3_600_000) / 1000);
  return new Response(
    JSON.stringify({
      type: "error",
      error: {
        type: "rate_limit_error",
        message: "This request would exceed your account's rate limit. Please try again later.",
      },
    }),
    {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "retry-after": "10800",
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-representative-claim": "five_hour",
        "anthropic-ratelimit-unified-5h-utilization": "1",
        "anthropic-ratelimit-unified-5h-reset": String(reset),
        "anthropic-ratelimit-unified-reset": String(reset),
      },
    }
  );
}

function chatRequest(apiKey: string, text: string): Request {
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: "claude/claude-sonnet-5-5",
      messages: [{ role: "user", content: text }],
      stream: false,
      max_tokens: 64,
    }),
  });
}

async function seedSeat(name: string, priority: number) {
  const token = `sk-ant-oat-${name}`;
  const row = await providersDb.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name,
    priority,
    accessToken: token,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    isActive: true,
    testStatus: "active",
  });
  return { id: row.id as string, token };
}

function stubClaude(reply: (token: string) => Response): string[] {
  const tokens: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.includes("/v1/messages")) {
      return new Response("{}", { headers: { "Content-Type": "application/json" } });
    }
    const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
    tokens.push(token);
    return reply(token);
  };
  return tokens;
}

test.beforeEach(async () => {
  clearInflight();
  resetAllCircuitBreakers();
  clearAllModelLockouts();
  quotaCache.__clearForTests();
  initTranslators();
  process.env.CLAUDE_SEAT_PINNING_ENABLED = "true";
  await settingsDb.updateSettings({
    fallbackStrategy: "round-robin",
    autoDbBackup: false,
    requestRetry: 0,
  });
});

test.afterEach(async () => {
  globalThis.fetch = originalFetch;
  delete process.env.CLAUDE_SEAT_PINNING_ENABLED;
  await callLogs.waitForCallLogSaves(2000);
  await new Promise((resolve) => setTimeout(resolve, 50));
  flushProxyLogsSync();
  clearInflight();
  clearAllModelLockouts();
  quotaCache.__clearForTests();
  core.resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
});

test.after(() => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("every request of one API key reaches the same seat under round-robin", async () => {
  const a = await seedSeat("seat-a", 1);
  const b = await seedSeat("seat-b", 1);
  const key = await apiKeysDb.createApiKey("user-1", "test");
  const tokens = stubClaude(() => claudeJson());

  for (let i = 0; i < 4; i++) {
    const res = await handleChat(chatRequest(key.key, `conversation ${i} ${crypto.randomUUID()}`));
    assert.equal(res.status, 200);
  }

  assert.equal(tokens.length, 4);
  assert.equal(new Set(tokens).size, 1, `one key must stay on one seat, got ${tokens}`);
  assert.ok([a.token, b.token].includes(tokens[0]));
});

test("two API keys are spread over different seats", async () => {
  await seedSeat("seat-a", 1);
  await seedSeat("seat-b", 1);
  const k1 = await apiKeysDb.createApiKey("user-1", "test");
  const k2 = await apiKeysDb.createApiKey("user-2", "test");
  const tokens = stubClaude(() => claudeJson());

  assert.equal((await handleChat(chatRequest(k1.key, `hi ${crypto.randomUUID()}`))).status, 200);
  assert.equal((await handleChat(chatRequest(k2.key, `hi ${crypto.randomUUID()}`))).status, 200);
  assert.notEqual(tokens[0], tokens[1], "least-loaded seat selection must separate users");
});

test("a 429 on the pinned seat is returned instead of hopping to a sibling seat", async () => {
  const a = await seedSeat("seat-a", 1);
  const b = await seedSeat("seat-b", 2);
  const key = await apiKeysDb.createApiKey("user-1", "test");
  seatPinsDb.setClaudeSeatPin("claude", key.id, a.id);
  const tokens = stubClaude((token) => (token === a.token ? rateLimited() : claudeJson()));

  const res = await handleChat(chatRequest(key.key, `hi ${crypto.randomUUID()}`));

  assert.equal(res.status, 429);
  assert.ok(!tokens.includes(b.token), `seat-b must not serve user-1, got ${tokens}`);
  assert.equal(seatPinsDb.getClaudeSeatPin("claude", key.id)?.connectionId, a.id);
});

test("a disabled seat rebinds its key to a usable seat", async () => {
  const a = await seedSeat("seat-a", 1);
  const b = await seedSeat("seat-b", 2);
  const key = await apiKeysDb.createApiKey("user-1", "test");
  seatPinsDb.setClaudeSeatPin("claude", key.id, a.id);
  await providersDb.updateProviderConnection(a.id, { isActive: false });
  const tokens = stubClaude(() => claudeJson());

  const res = await handleChat(chatRequest(key.key, `hi ${crypto.randomUUID()}`));

  assert.equal(res.status, 200);
  assert.deepEqual(tokens, [b.token]);
  assert.equal(seatPinsDb.getClaudeSeatPin("claude", key.id)?.connectionId, b.id);
});

test("a new pin skips a seat that is cooling down", async () => {
  const a = await seedSeat("seat-a", 1);
  const b = await seedSeat("seat-b", 2);
  await providersDb.updateProviderConnection(a.id, {
    rateLimitedUntil: new Date(Date.now() + 2 * 3_600_000).toISOString(),
  });
  const key = await apiKeysDb.createApiKey("user-1", "test");
  const tokens = stubClaude(() => claudeJson());

  const res = await handleChat(chatRequest(key.key, `hi ${crypto.randomUUID()}`));

  assert.equal(res.status, 200);
  assert.deepEqual(tokens, [b.token]);
  assert.equal(seatPinsDb.getClaudeSeatPin("claude", key.id)?.connectionId, b.id);
});

test("flag off keeps normal account fallback", async () => {
  delete process.env.CLAUDE_SEAT_PINNING_ENABLED;
  const a = await seedSeat("seat-a", 1);
  const b = await seedSeat("seat-b", 2);
  await settingsDb.updateSettings({ fallbackStrategy: "fill-first" });
  const key = await apiKeysDb.createApiKey("user-1", "test");
  const tokens = stubClaude((token) => (token === a.token ? rateLimited() : claudeJson()));

  const res = await handleChat(chatRequest(key.key, `hi ${crypto.randomUUID()}`));

  assert.equal(res.status, 200);
  assert.deepEqual(tokens, [a.token, b.token]);
  assert.equal(seatPinsDb.getClaudeSeatPin("claude", key.id), null);
});

test("chooseClaudeSeat keeps a usable pin and skips terminal or disallowed seats", () => {
  const seats = [
    { id: "s1", isActive: true, testStatus: "active", priority: 1 },
    { id: "s2", isActive: true, testStatus: "banned", priority: 1 },
    { id: "s3", isActive: true, testStatus: "unavailable", priority: 2 },
  ];
  const counts = new Map([["s1", 3]]);
  assert.deepEqual(
    chooseClaudeSeat({ currentPin: "s3", seats, allowedConnectionIds: null, pinCounts: counts }),
    { connectionId: "s3", rebound: false },
    "a cooling seat (unavailable) stays pinned"
  );
  assert.deepEqual(
    chooseClaudeSeat({ currentPin: "s2", seats, allowedConnectionIds: null, pinCounts: counts }),
    { connectionId: "s3", rebound: true },
    "a banned seat is replaced by the least-loaded usable seat"
  );
  assert.deepEqual(
    chooseClaudeSeat({ currentPin: "s3", seats, allowedConnectionIds: ["s1"], pinCounts: counts }),
    { connectionId: "s1", rebound: true },
    "a seat outside the key allowlist is replaced"
  );
  assert.equal(
    chooseClaudeSeat({
      currentPin: null,
      seats: [seats[1]],
      allowedConnectionIds: null,
      pinCounts: counts,
    }),
    null
  );

  const now = Date.parse("2026-12-05T18:00:00Z");
  const cooling = [
    { id: "c1", priority: 1, rateLimitedUntil: "2026-12-05T20:30:00Z" },
    { id: "c2", priority: 2, rateLimitedUntil: "2026-12-05T18:10:00Z" },
    { id: "c3", priority: 3, rateLimitedUntil: null },
  ];
  assert.deepEqual(
    chooseClaudeSeat({
      currentPin: null,
      seats: cooling,
      allowedConnectionIds: null,
      pinCounts: new Map(),
      now,
    }),
    { connectionId: "c3", rebound: true },
    "a new pin prefers a seat that is not cooling, whatever its priority"
  );
  assert.deepEqual(
    chooseClaudeSeat({
      currentPin: null,
      seats: cooling.slice(0, 2),
      allowedConnectionIds: null,
      pinCounts: new Map(),
      now,
    }),
    { connectionId: "c2", rebound: true },
    "when every seat cools, the one that recovers first wins"
  );
  assert.deepEqual(
    chooseClaudeSeat({
      currentPin: "c1",
      seats: cooling,
      allowedConnectionIds: null,
      pinCounts: new Map(),
      now,
    }),
    { connectionId: "c1", rebound: false },
    "an existing pin is kept through its transient (non-quota) cooldown"
  );
});

test("quota exhaustion 429 on pinned seat immediately rebinds and serves from healthy sibling seat", async () => {
  const a = await seedSeat("seat-a", 1);
  const b = await seedSeat("seat-b", 2);
  const key = await apiKeysDb.createApiKey("user-1", "test");
  seatPinsDb.setClaudeSeatPin("claude", key.id, a.id);
  const tokens = stubClaude((token) => (token === a.token ? quotaExhausted429() : claudeJson()));

  const res1 = await handleChat(chatRequest(key.key, `turn 1 ${crypto.randomUUID()}`));
  assert.equal(res1.status, 200, "first request must seamlessly fail over to seat-b");
  assert.deepEqual(tokens, [a.token, b.token]);
  assert.equal(seatPinsDb.getClaudeSeatPin("claude", key.id)?.connectionId, b.id);

  // Subsequent request stays pinned to seat-b without touching seat-a again.
  const res2 = await handleChat(chatRequest(key.key, `turn 2 ${crypto.randomUUID()}`));
  assert.equal(res2.status, 200);
  assert.deepEqual(tokens, [a.token, b.token, b.token]);
});

test("pre-request quota cooldown on pinned seat rebinds to healthy sibling without hitting upstream", async () => {
  const a = await seedSeat("seat-a", 1);
  const b = await seedSeat("seat-b", 2);
  const key = await apiKeysDb.createApiKey("user-1", "test");
  seatPinsDb.setClaudeSeatPin("claude", key.id, a.id);
  await providersDb.updateProviderConnection(a.id, {
    testStatus: "unavailable",
    lastErrorType: "quota_exhausted",
    lastError: "This request would exceed your account's rate limit. Please try again later.",
    rateLimitedUntil: new Date(Date.now() + 3 * 3_600_000).toISOString(),
  });
  const tokens = stubClaude(() => claudeJson());

  const res = await handleChat(chatRequest(key.key, `hi ${crypto.randomUUID()}`));
  assert.equal(res.status, 200);
  assert.deepEqual(tokens, [b.token]);
  assert.equal(seatPinsDb.getClaudeSeatPin("claude", key.id)?.connectionId, b.id);
});

test("cached 5h quota exhaustion on pinned seat rebinds proactively to healthy sibling", async () => {
  const a = await seedSeat("seat-a", 1);
  const b = await seedSeat("seat-b", 2);
  const key = await apiKeysDb.createApiKey("user-1", "test");
  seatPinsDb.setClaudeSeatPin("claude", key.id, a.id);
  const now = Date.now();
  const usage = normalizeClaudeUsageQuotas({
    five_hour: { utilization: 100, resets_at: new Date(now + 2 * 3_600_000).toISOString() },
    seven_day: { utilization: 40, resets_at: new Date(now + 5 * 86_400_000).toISOString() },
  });
  quotaCache.setQuotaCache(a.id, "claude", usage.quotas, usage.modelQuotas);
  const tokens = stubClaude(() => claudeJson());

  const res = await handleChat(chatRequest(key.key, `hi ${crypto.randomUUID()}`));
  assert.equal(res.status, 200);
  assert.deepEqual(tokens, [b.token]);
  assert.equal(seatPinsDb.getClaudeSeatPin("claude", key.id)?.connectionId, b.id);
});

test("200 OK headers reporting 100% 5h utilization trigger proactive rebind on the next request", async () => {
  const a = await seedSeat("seat-a", 1);
  const b = await seedSeat("seat-b", 2);
  const key = await apiKeysDb.createApiKey("user-1", "test");
  seatPinsDb.setClaudeSeatPin("claude", key.id, a.id);
  const resetEpochSec = Math.floor((Date.now() + 2 * 3_600_000) / 1000);
  const tokens = stubClaude((token) =>
    token === a.token
      ? claudeJson("last turn on A", {
          "anthropic-ratelimit-unified-5h-utilization": "1",
          "anthropic-ratelimit-unified-5h-reset": String(resetEpochSec),
          "anthropic-ratelimit-unified-7d-utilization": "0.5",
          "anthropic-ratelimit-unified-7d-reset": String(resetEpochSec + 86_400),
        })
      : claudeJson("served by B")
  );

  const res1 = await handleChat(chatRequest(key.key, `turn 1 ${crypto.randomUUID()}`));
  assert.equal(res1.status, 200);
  const res2 = await handleChat(chatRequest(key.key, `turn 2 ${crypto.randomUUID()}`));
  assert.equal(res2.status, 200);
  assert.deepEqual(tokens, [a.token, b.token]);
  assert.equal(seatPinsDb.getClaudeSeatPin("claude", key.id)?.connectionId, b.id);
});

test("when every seat is quota-exhausted, the pin stays on the current seat without churning", async () => {
  const a = await seedSeat("seat-a", 1);
  const b = await seedSeat("seat-b", 2);
  const key = await apiKeysDb.createApiKey("user-1", "test");
  seatPinsDb.setClaudeSeatPin("claude", key.id, a.id);
  await providersDb.updateProviderConnection(b.id, {
    testStatus: "unavailable",
    lastErrorType: "quota_exhausted",
    rateLimitedUntil: new Date(Date.now() + 2 * 3_600_000).toISOString(),
  });
  const tokens = stubClaude(() => quotaExhausted429());

  const res = await handleChat(chatRequest(key.key, `hi ${crypto.randomUUID()}`));
  assert.equal(res.status, 429);
  assert.deepEqual(tokens, [a.token]);
  assert.equal(seatPinsDb.getClaudeSeatPin("claude", key.id)?.connectionId, a.id);
});

test("chooseClaudeSeat rebinds quota-exhausted pin to least-loaded healthy sibling and skips quota-exhausted new pins", () => {
  const now = Date.parse("2026-12-10T18:00:00Z");
  const seats = [
    {
      id: "s1",
      priority: 1,
      rateLimitedUntil: "2026-12-10T21:00:00Z",
      lastErrorType: "quota_exhausted",
    },
    { id: "s2", priority: 2, rateLimitedUntil: null },
    { id: "s3", priority: 3, rateLimitedUntil: null },
  ];
  assert.deepEqual(
    chooseClaudeSeat({
      currentPin: "s1",
      seats,
      allowedConnectionIds: null,
      pinCounts: new Map([
        ["s1", 3],
        ["s2", 2],
        ["s3", 0],
      ]),
      now,
    }),
    { connectionId: "s3", rebound: true },
    "quota-exhausted pin moves to least-loaded healthy sibling"
  );

  assert.deepEqual(
    chooseClaudeSeat({
      currentPin: "s1",
      seats: [
        seats[0],
        {
          id: "s2",
          priority: 2,
          rateLimitedUntil: "2026-12-10T20:00:00Z",
          lastErrorType: "quota_exhausted",
        },
      ],
      allowedConnectionIds: null,
      pinCounts: new Map(),
      now,
    }),
    { connectionId: "s1", rebound: false },
    "when every sibling is also blocked, keep the current pin"
  );

  assert.deepEqual(
    chooseClaudeSeat({
      currentPin: null,
      seats: [
        { id: "s1", priority: 1, quotaExhausted: true, quotaResetAt: "2026-12-10T21:00:00Z" },
        { id: "s2", priority: 2, quotaExhausted: false },
      ],
      allowedConnectionIds: null,
      pinCounts: new Map(),
      now,
    }),
    { connectionId: "s2", rebound: true },
    "a new pin skips a seat whose cached quota is exhausted"
  );
});
