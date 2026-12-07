import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-fable52-xhigh-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "fable52-xhigh-test-secret";
process.env.CATALOG_BUILD_TIMEOUT_MS = "120000";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const { replaceSyncedAvailableModelsForConnection } = await import("../../src/lib/db/models.ts");
const { getModelInfo } = await import("../../src/sse/services/model.ts");
const v1ModelsCatalog = await import("../../src/app/api/v1/models/catalog.ts");
const { getModelsByProviderId, supportsClaudeMaxEffort, supportsXHighEffort } =
  await import("../../open-sse/config/providerModels.ts");
const { getUnsupportedParams } = await import("../../open-sse/config/providerRegistry.ts");
const { modelHasNativeContext1m } =
  await import("../../open-sse/config/claudeCodeCompatibleIdentity.ts");
const { modelSupportsContext1mBeta } = await import("../../open-sse/config/context1m.ts");
const { getNextFamilyFallback } = await import("../../open-sse/services/modelFamilyFallback.ts");
const { getModelPricing } = await import("../../open-sse/services/providerCostData.ts");
const { getStaticModelsForProvider } = await import("../../src/lib/providers/staticModels.ts");
const { getDefaultPricing } = await import("../../src/shared/constants/pricing.ts");
const { getModelSpec, normalizeForcedToolChoiceForModel, normalizeThinkingForModel } =
  await import("../../src/shared/constants/modelSpecs.ts");
const { applyResolvedClaudeThinkingEffort } =
  await import("../../open-sse/handlers/chatCore/claudeEffortVariant.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const {
  normalizeClaudeAdaptiveThinking,
  normalizeClaudeDisabledThinkingEffort,
  reconcileClaudeOAuthThinkingAndEffort,
} = await import("../../open-sse/services/claudeAdaptiveThinking.ts");
const { selectBetaFlags } = await import("../../open-sse/executors/claudeIdentity.ts");
const { DefaultExecutor } = await import("../../open-sse/executors/default.ts");
const { applyNoThinkingAlias } = await import("../../open-sse/utils/noThinkingAlias.ts");

const FABLE_5_2 = "claude-fable-5-2";
const FIVE_TIERS = ["low", "medium", "high", "xhigh", "max"];
const originalFetch = globalThis.fetch;

async function seedClaudeLiveCatalog(modelIds: string[]) {
  const conn = await providersDb.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name: "claude-code-live",
    accessToken: "sk-ant-oat01-test-token",
    isActive: true,
    testStatus: "active",
  });
  await replaceSyncedAvailableModelsForConnection(
    "claude",
    conn.id,
    modelIds.map((id) => ({ id, name: id, source: "imported" as const }))
  );
  return conn;
}

test.beforeEach(() => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  v1ModelsCatalog.__resetCatalogBuilderRunsForTest();
});

test.after(() => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("claude-fable-5-2 is registered with full effort tiers, specs, native 1M, pricing, and fallback", () => {
  for (const providerId of ["claude", "anthropic", "claude-web"] as const) {
    const entry = getModelsByProviderId(providerId).find((m) => m.id === FABLE_5_2);
    assert.ok(entry, `${providerId} must register ${FABLE_5_2}`);
    assert.equal(entry.contextLength, 1_000_000);
    assert.equal(entry.maxOutputTokens, 128_000);
    assert.deepEqual(entry.supportedThinkingEfforts, FIVE_TIERS);
    assert.equal(entry.supportsXHighEffort, true);
    assert.equal(entry.supportsReasoning, true);
  }

  for (const providerId of ["claude", "anthropic"] as const) {
    const unsupported = getUnsupportedParams(providerId, FABLE_5_2);
    for (const param of ["temperature", "top_p", "top_k"]) {
      assert.ok(unsupported.includes(param), `${providerId}/${FABLE_5_2} must strip ${param}`);
    }
  }

  assert.ok(getStaticModelsForProvider("claude").some((m) => m.id === FABLE_5_2));
  assert.equal(modelHasNativeContext1m(FABLE_5_2), true);
  assert.equal(modelSupportsContext1mBeta(FABLE_5_2), false);
  assert.equal(supportsXHighEffort("claude", FABLE_5_2), true);
  assert.equal(supportsClaudeMaxEffort(FABLE_5_2), true);

  const spec = getModelSpec(FABLE_5_2);
  assert.equal(spec?.contextWindow, 1_000_000);
  assert.equal(spec?.maxOutputTokens, 128_000);
  assert.equal(spec?.supportsThinking, true);
  assert.equal(spec?.adaptiveThinkingOnly, true);
  assert.equal(spec?.rejectsThinkingDisabled, true);
  assert.equal(spec?.rejectsForcedToolChoice, true);

  assert.equal(
    getNextFamilyFallback(`claude/${FABLE_5_2}`, new Set([`claude/${FABLE_5_2}`])),
    "claude/claude-fable-5-1"
  );

  const defaults = getDefaultPricing() as Record<
    string,
    Record<string, { input: number; output: number; cached: number; cache_creation: number }>
  >;
  for (const providerId of ["anthropic", "cc"] as const) {
    assert.equal(defaults[providerId][FABLE_5_2].input, 8.0);
    assert.equal(defaults[providerId][FABLE_5_2].output, 40.0);
    assert.equal(defaults[providerId][FABLE_5_2].cached, 0.2);
    assert.equal(defaults[providerId][FABLE_5_2].cache_creation, 10.0);
  }
  assert.deepEqual(getModelPricing("claude", FABLE_5_2), {
    inputCostPer1M: 8.0,
    outputCostPer1M: 40.0,
    isFree: false,
    isEstimated: false,
  });

  const withoutDisabled = normalizeThinkingForModel(
    { model: FABLE_5_2, thinking: { type: "disabled" } },
    FABLE_5_2
  );
  assert.equal("thinking" in withoutDisabled, false);
  const adaptive = normalizeClaudeAdaptiveThinking(
    { model: FABLE_5_2, thinking: { type: "enabled", budget_tokens: 32_000 } },
    FABLE_5_2
  );
  assert.deepEqual(adaptive.thinking, { type: "adaptive" });
  const relaxed = normalizeForcedToolChoiceForModel(
    { model: FABLE_5_2, tool_choice: { type: "any" }, tools: [{ name: "read" }] },
    FABLE_5_2
  );
  assert.equal("tool_choice" in relaxed, false);
});

test("supportsXHighEffort rejects dated/older Claude models while preserving xhigh-capable and future families", () => {
  for (const supported of [
    "claude-fable-5-2",
    "claude-fable-5-2-20261115",
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-opus-4-8",
    "claude-opus-4-7",
    "claude-sonnet-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-future-5-0",
  ]) {
    assert.equal(
      supportsXHighEffort("claude", supported),
      true,
      `${supported} should support xhigh`
    );
  }

  for (const unsupported of [
    "claude-opus-4-6",
    "claude-opus-4-6-20260205",
    "claude-sonnet-4-6",
    "claude-sonnet-4-6-20260217",
    "claude-opus-4-5-20251101",
    "claude-sonnet-4-5-20250929",
    "claude-haiku-4-5-20251001",
    "claude-opus-4-1-20250805",
    "claude-opus-4-20250514",
    "claude-sonnet-4-20250514",
    "claude-3-7-sonnet-20250219",
  ]) {
    assert.equal(
      supportsXHighEffort("claude", unsupported),
      false,
      `${unsupported} must NOT support xhigh`
    );
  }
});

test("/v1/models lists claude-fable-5-2-max, gates -xhigh accurately, and never lists (no thinking) in any provider", async () => {
  await seedClaudeLiveCatalog([
    "claude-fable-5-2",
    "claude-opus-5-5",
    "claude-sonnet-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-opus-4-7",
    "claude-opus-4-6-20260205",
    "claude-sonnet-4-6",
    "claude-opus-4-1-20250805",
    "claude-3-7-sonnet-20250219",
    "claude-haiku-4-5-20251001",
  ]);
  await providersDb.createProviderConnection({
    provider: "anthropic",
    authType: "apikey",
    name: "anthropic-key",
    apiKey: "sk-ant-api-test",
    isActive: true,
    testStatus: "active",
  });
  // Even if an existing DB has hideNoThinkVariants=false, catalog must never emit no-think/*
  await settingsDb.updateSettings({ hideNoThinkVariants: false });

  const res = await v1ModelsCatalog.getUnifiedModelsResponse(
    new Request("http://localhost/v1/models", { method: "GET" })
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { data: Array<{ id: string; name?: string }> };
  const ids = new Set(body.data.map((m) => m.id));

  // Fable 5.2 advertises all five tiers including -xhigh and -max
  for (const tier of FIVE_TIERS) {
    assert.equal(
      ids.has(`cc/claude-fable-5-2-${tier}`),
      true,
      `cc/claude-fable-5-2-${tier} missing`
    );
    assert.equal(
      ids.has(`claude/claude-fable-5-2-${tier}`),
      true,
      `claude/claude-fable-5-2-${tier} missing`
    );
  }

  // Sonnet 5, Sonnet 5.5, and Haiku 5.5 advertise -xhigh and -max
  assert.equal(ids.has("cc/claude-sonnet-5-xhigh"), true);
  assert.equal(ids.has("cc/claude-sonnet-5-max"), true);
  assert.equal(ids.has("cc/claude-haiku-5-5-xhigh"), true);
  assert.equal(ids.has("cc/claude-haiku-5-5-max"), true);
  assert.equal(ids.has("cc/claude-sonnet-5-5-xhigh"), true);
  assert.equal(ids.has("cc/claude-sonnet-5-5-max"), true);

  // Dated/older Claude models must NOT list -xhigh; 4.6 still lists -max
  assert.equal(ids.has("cc/claude-opus-4-6-20260205-xhigh"), false);
  assert.equal(ids.has("cc/claude-opus-4-6-20260205-max"), true);
  assert.equal(ids.has("cc/claude-sonnet-4-6-xhigh"), false);
  assert.equal(ids.has("cc/claude-sonnet-4-6-max"), true);
  assert.equal(ids.has("cc/claude-opus-4-1-20250805-xhigh"), false);
  assert.equal(ids.has("cc/claude-3-7-sonnet-20250219-xhigh"), false);
  assert.equal(ids.has("cc/claude-haiku-4-5-20251001-xhigh"), false);

  // Zero (no thinking) / no-think/* entries across ALL providers
  const leakedNoThink = body.data.filter(
    (m) =>
      m.id.startsWith("no-think/") ||
      (typeof m.name === "string" && /\(no thinking\)/i.test(m.name))
  );
  assert.deepEqual(leakedNoThink, [], "no provider may list (no thinking) / no-think/* models");

  // Explicit request-side no-think/* alias resolution still works
  const explicitBody: Record<string, unknown> = {
    model: "no-think/cc/claude-opus-4-7",
    messages: [{ role: "user", content: "hi" }],
  };
  assert.equal(applyNoThinkingAlias(explicitBody).applied, true);
  assert.equal(explicitBody.model, "cc/claude-opus-4-7");
});

test("getModelInfo resolves valid Claude Code -xhigh/-max variants against live catalog and rejects invalid tiers", async () => {
  await seedClaudeLiveCatalog([
    "claude-fable-5-2",
    "claude-fable-5-3",
    "claude-sonnet-5",
    "claude-sonnet-5-5",
    "claude-opus-4-7",
    "claude-opus-4-6-20260205",
    "claude-sonnet-4-6",
    "claude-haiku-4-5-20251001",
  ]);

  const validCases: Array<[string, string, string]> = [
    ["cc/claude-fable-5-2-xhigh", "claude-fable-5-2", "xhigh"],
    ["cc/claude-fable-5-2-max", "claude-fable-5-2", "max"],
    ["cc/claude-fable-5-3-xhigh", "claude-fable-5-3", "xhigh"],
    ["cc/claude-fable-5-3-max", "claude-fable-5-3", "max"],
    ["cc/claude-sonnet-5-xhigh", "claude-sonnet-5", "xhigh"],
    ["cc/claude-sonnet-5-max", "claude-sonnet-5", "max"],
    ["cc/claude-sonnet-5-5-xhigh", "claude-sonnet-5-5", "xhigh"],
    ["cc/claude-sonnet-5-5-max", "claude-sonnet-5-5", "max"],
    ["cc/claude-opus-4-7-xhigh", "claude-opus-4-7", "xhigh"],
    ["cc/claude-opus-4-6-20260205-max", "claude-opus-4-6-20260205", "max"],
    ["cc/claude-sonnet-4-6-max", "claude-sonnet-4-6", "max"],
    ["cc/claude-haiku-4-5-20251001-high", "claude-haiku-4-5-20251001", "high"],
  ];

  for (const [requested, expectedModel, expectedEffort] of validCases) {
    const info = await getModelInfo(requested);
    assert.equal(info.errorType, undefined, `${requested} should resolve: ${info.errorMessage}`);
    assert.equal(info.provider, "claude");
    assert.equal(info.model, expectedModel);
    assert.equal(info.resolvedThinkingEffort, expectedEffort);
  }

  for (const rejected of [
    "cc/claude-opus-4-6-20260205-xhigh",
    "cc/claude-sonnet-4-6-xhigh",
    "cc/claude-haiku-4-5-20251001-xhigh",
    "cc/claude-haiku-4-5-20251001-max",
    "cc/claude-opus-5-5-xhigh", // base not in live catalog
  ]) {
    const info = await getModelInfo(rejected);
    assert.equal(info.errorType, "model_not_found", `${rejected} must be rejected`);
  }
});

test("applyResolvedClaudeThinkingEffort propagates resolved effort for both OpenAI and Claude formats", () => {
  // OpenAI source format → sets reasoning_effort for openai-to-claude translation
  const openaiResult = applyResolvedClaudeThinkingEffort({
    provider: "claude",
    effectiveModel: "claude-fable-5-2",
    body: { model: "claude-fable-5-2", messages: [{ role: "user", content: "hi" }] },
    sourceFormat: FORMATS.OPENAI,
    resolvedThinkingEffort: "xhigh",
    hasReasoningRule: false,
  });
  assert.equal(openaiResult.reasoning_effort, "xhigh");

  // Native Claude source format → sets output_config.effort + adaptive thinking, never reasoning_effort
  const claudeResult = applyResolvedClaudeThinkingEffort({
    provider: "claude",
    effectiveModel: "claude-fable-5-2",
    body: {
      model: "claude-fable-5-2",
      max_tokens: 4096,
      output_config: { format: { type: "json_schema" } },
      messages: [{ role: "user", content: "hi" }],
    },
    sourceFormat: FORMATS.CLAUDE,
    resolvedThinkingEffort: "max",
    hasReasoningRule: false,
  });
  assert.equal("reasoning_effort" in claudeResult, false);
  assert.deepEqual(claudeResult.thinking, { type: "adaptive" });
  assert.deepEqual(claudeResult.output_config, {
    format: { type: "json_schema" },
    effort: "max",
  });

  // Explicit client output_config.effort always wins
  const explicit = {
    model: "claude-fable-5-2",
    output_config: { effort: "low" },
    messages: [],
  };
  const untouched = applyResolvedClaudeThinkingEffort({
    provider: "claude",
    effectiveModel: "claude-fable-5-2",
    body: explicit,
    sourceFormat: FORMATS.CLAUDE,
    resolvedThinkingEffort: "xhigh",
    hasReasoningRule: false,
  });
  assert.equal(untouched, explicit);
});

test("Claude OAuth dispatch attaches adaptive thinking, clamps disabled xhigh/max, preserves Haiku 5.5 effort, and sends effort beta", async () => {
  // Disabled-thinking effort clamp on Opus 4.7 / Sonnet 5 / Haiku 5.5 / Sonnet 4.6
  for (const model of [
    "claude-opus-4-7",
    "claude-sonnet-5",
    "claude-haiku-5-5",
    "claude-sonnet-4-6",
  ]) {
    const clamped = normalizeClaudeDisabledThinkingEffort(
      { model, thinking: { type: "disabled" }, output_config: { effort: "xhigh" } },
      model,
      "claude"
    );
    assert.deepEqual(clamped.output_config, { effort: "high" }, `${model} disabled effort clamp`);
  }

  // Reconcile helper: omitted thinking + xhigh attaches adaptive; forced tool_choice clamps to high
  const omittedThinking: Record<string, unknown> = {
    model: "claude-opus-4-7",
    output_config: { effort: "xhigh" },
  };
  reconcileClaudeOAuthThinkingAndEffort(omittedThinking, "claude-opus-4-7", {
    effThinking: undefined,
    toolChoiceForced: false,
    isLegacyHaiku: false,
  });
  assert.deepEqual(omittedThinking.thinking, { type: "adaptive" });
  assert.deepEqual(omittedThinking.output_config, { effort: "xhigh" });

  const forcedTool: Record<string, unknown> = {
    model: "claude-opus-4-7",
    output_config: { effort: "xhigh" },
  };
  reconcileClaudeOAuthThinkingAndEffort(forcedTool, "claude-opus-4-7", {
    effThinking: "off",
    toolChoiceForced: true,
    isLegacyHaiku: false,
  });
  assert.equal(forcedTool.thinking, undefined);
  assert.deepEqual(forcedTool.output_config, { effort: "high" });

  // Beta flags: shape-derived effort-2025-11-24 for non-tool chat, Fable 5.2, and Haiku 5.5 without ATU
  for (const model of ["claude-fable-5-2", "claude-haiku-5-5", "claude-opus-4-7"]) {
    const flags = selectBetaFlags({ model, output_config: { effort: "xhigh" } }, model).split(",");
    assert.ok(
      flags.includes("effort-2025-11-24"),
      `${model} with output_config.effort needs effort beta`
    );
    assert.ok(!flags.includes("advanced-tool-use-2025-11-20"), `${model} must not force ATU`);
  }
  const legacyHaikuFlags = selectBetaFlags(
    { model: "claude-haiku-4-5-20251001", output_config: { effort: "high" } },
    "claude-haiku-4-5-20251001"
  ).split(",");
  assert.ok(!legacyHaikuFlags.includes("effort-2025-11-24"));

  // End-to-end DefaultExecutor dispatch on Claude OAuth for Fable 5.2 xhigh, Haiku 5.5 xhigh, and Opus 4.7 forced tool
  const captured: Array<{ body: Record<string, unknown>; headers: Headers }> = [];
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = String(url);
    if (!urlStr.includes("/v1/messages")) {
      return new Response(
        JSON.stringify({ oauth_account: { account_uuid: "00000000-0000-4000-8000-000000000001" } }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
    const rawBody = init?.body;
    let parsed: Record<string, unknown> = {};
    if (typeof rawBody === "string") {
      parsed = JSON.parse(rawBody) as Record<string, unknown>;
    } else if (rawBody instanceof Uint8Array || Buffer.isBuffer(rawBody)) {
      const zlib = await import("node:zlib");
      const buf = Buffer.from(rawBody);
      const text =
        buf[0] === 0x1f && buf[1] === 0x8b
          ? zlib.gunzipSync(buf).toString("utf8")
          : buf.toString("utf8");
      parsed = JSON.parse(text) as Record<string, unknown>;
    }
    captured.push({ body: parsed, headers: new Headers(init?.headers) });
    return new Response(
      JSON.stringify({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: parsed.model ?? "claude-fable-5-2",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  const executor = new DefaultExecutor("claude");
  const credentials = {
    accessToken: "sk-ant-oat01-synthetic-token",
    providerSpecificData: { accountUUID: "00000000-0000-4000-8000-000000000001" },
  };

  // 1) Fable 5.2 with output_config.effort=xhigh and omitted thinking → attaches adaptive + effort beta
  await executor.execute({
    model: "claude-fable-5-2",
    body: {
      model: "claude-fable-5-2",
      max_tokens: 4096,
      output_config: { effort: "xhigh" },
      messages: [{ role: "user", content: "hello" }],
    },
    stream: false,
    credentials,
  });
  assert.deepEqual(captured[0].body.thinking, { type: "adaptive" });
  assert.deepEqual(captured[0].body.output_config, { effort: "xhigh" });
  assert.ok(captured[0].headers.get("anthropic-beta")?.includes("effort-2025-11-24"));

  // 2) Haiku 5.5 via Claude Code CLI headers → preserves output_config.effort=xhigh
  await executor.execute({
    model: "claude-haiku-5-5",
    body: {
      model: "claude-haiku-5-5",
      max_tokens: 4096,
      output_config: { effort: "xhigh" },
      messages: [{ role: "user", content: "hello" }],
    },
    stream: false,
    credentials,
    clientHeaders: { "x-app": "cli", "user-agent": "claude-code/2.1.330" },
  });
  assert.deepEqual(captured[1].body.thinking, { type: "adaptive" });
  assert.deepEqual(captured[1].body.output_config, { effort: "xhigh" });

  // 3) Opus 4.7 with xhigh + forced tool_choice → strips thinking AND clamps effort to high
  await executor.execute({
    model: "claude-opus-4-7",
    body: {
      model: "claude-opus-4-7",
      max_tokens: 4096,
      thinking: { type: "adaptive" },
      output_config: { effort: "xhigh" },
      tools: [{ name: "ping", description: "p", input_schema: { type: "object" } }],
      tool_choice: { type: "any" },
      messages: [{ role: "user", content: "call ping" }],
    },
    stream: false,
    credentials,
  });
  assert.equal(captured[2].body.thinking, undefined);
  assert.deepEqual(captured[2].body.output_config, { effort: "high" });

  // 4) Opus 4.6 with x-omniroute-effort: xhigh header → sanitized to max + adaptive thinking
  await executor.execute({
    model: "claude-opus-4-6",
    body: {
      model: "claude-opus-4-6",
      max_tokens: 4096,
      messages: [{ role: "user", content: "hello" }],
    },
    stream: false,
    credentials,
    clientHeaders: { "x-omniroute-effort": "xhigh" },
  });
  assert.deepEqual(captured[3].body.output_config, { effort: "max" });
  assert.deepEqual(captured[3].body.thinking, { type: "adaptive" });

  // 5) Sonnet 5.5 with output_config.effort=max → preserved as max + adaptive thinking
  await executor.execute({
    model: "claude-sonnet-5-5",
    body: {
      model: "claude-sonnet-5-5",
      max_tokens: 4096,
      output_config: { effort: "max" },
      messages: [{ role: "user", content: "hello" }],
    },
    stream: false,
    credentials,
  });
  assert.deepEqual(captured[4].body.thinking, { type: "adaptive" });
  assert.deepEqual(captured[4].body.output_config, { effort: "max" });
});
