import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CALL_LOG_SETTLE_TIMEOUT_MS } from "../helpers/callLogSettle.ts";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-astra-fix-"));
process.env.DATA_DIR = dataDir;
process.env.CODEX_CLIENT_VERSION = "0.177.3";
await import("../_helpers/offlineCatalogDiscovery.ts");

const { resetDbInstance } = await import("../../src/lib/db/core.ts");
const { createProviderConnection, getProviderConnectionById } =
  await import("../../src/lib/db/providers.ts");
const { getSyncedAvailableModelsForConnection } = await import("../../src/lib/db/models.ts");
const { toProviderConnection } = await import("../../src/lib/db/providers/lazyConnectionView.ts");
const discovery = await import("../../src/app/api/providers/[id]/models/discovery/codex.ts");
const { persistDiscoveredModels } = await import("../../src/lib/providerModels/modelDiscovery.ts");
const { getProviderModels } = await import("../../open-sse/config/providerModels.ts");
const { getModelInfo } = await import("../../src/sse/services/model.ts");
const { selectedAstraCatalog } = await import("../../src/sse/services/astraInventory.ts");
const { validateAstraRequest } = await import("../../open-sse/executors/codex/astraPolicy.ts");

const fallback = getProviderModels("cx");
const ASTRA = "gpt-6.3-astra";
const SOL62 = "gpt-6.2-sol";

const astraRow = {
  slug: ASTRA,
  supported_in_api: true,
  visibility: "list",
  minimal_client_version: "0.166.0",
  context_window: 272_000,
  max_context_window: 872_000,
  default_reasoning_level: "low",
  supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"].map(
    (effort) => ({ effort })
  ),
  supports_reasoning_effort_updates: true,
  service_tiers: [{ id: "priority", name: "Fast" }],
  additional_speed_tiers: ["fast"],
  available_in_plans: ["plus", "pro", "team"],
};

const sol62Row = {
  slug: SOL62,
  supported_in_api: true,
  visibility: "list",
  minimal_client_version: "0.166.0",
  default_reasoning_level: "low",
  supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra"].map((effort) => ({
    effort,
  })),
  available_in_plans: ["plus", "pro", "team"],
};

const connection = toProviderConnection(
  await createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "codex-plus-test",
    accessToken: "fixture-token",
    isActive: true,
    providerSpecificData: { planType: "plus" },
  })
);

// Persist using the REAL production discovery pipeline (`reconcileCodexDiscoveryCatalog`),
// which appends synthetic `${id}-${level}` variant rows alongside the live base rows.
const normalized = discovery.normalizeCodexModelsResponse({ models: [astraRow, sol62Row] });
const { activeModels } = discovery.reconcileCodexDiscoveryCatalog(
  normalized,
  fallback,
  "safe",
  "0.177.3"
);
await persistDiscoveredModels("codex", connection.id, activeModels);
Object.assign(connection, toProviderConnection(await getProviderConnectionById(connection.id)));

test.after(async () => {
  const { waitForCallLogSaves, closeCallLogSaves } =
    await import("../../src/lib/usage/callLogs.ts");
  assert.equal(await waitForCallLogSaves(CALL_LOG_SETTLE_TIMEOUT_MS), true);
  await closeCallLogSaves(CALL_LOG_SETTLE_TIMEOUT_MS);
  resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("reconcileCodexDiscoveryCatalog never synthesizes invalid Astra ultra/persistent variants", async () => {
  const synced = await getSyncedAvailableModelsForConnection("codex", connection.id);
  const ids = synced.map((m) => m.id);
  assert.ok(ids.includes(ASTRA));
  assert.ok(ids.includes(`${ASTRA}-low`));
  assert.ok(ids.includes(`${ASTRA}-max`));
  assert.equal(ids.includes(`${ASTRA}-ultra`), false);
  assert.equal(ids.includes(`${ASTRA}-persistent`), false);
});

test("synthetic synced variant rows for gpt-6.3-astra-low and gpt-6.2-sol-high fold onto their base models", async () => {
  for (const [requested, expectedBase, expectedEffort] of [
    [`codex/${ASTRA}-low`, ASTRA, "low"],
    [`codex/${ASTRA}-high`, ASTRA, "high"],
    [`codex/${ASTRA}-max`, ASTRA, "max"],
    [`cx/${SOL62}-high`, SOL62, "high"],
    [`cx/${SOL62}-low`, SOL62, "low"],
  ] as const) {
    const info = await getModelInfo(requested);
    assert.equal(info.provider, "codex", requested);
    assert.equal(info.model, expectedBase, `${requested} should fold onto ${expectedBase}`);
    assert.equal(info.resolvedThinkingEffort, expectedEffort, requested);
  }

  const catalog = await selectedAstraCatalog(connection, `codex/${ASTRA}-low`);
  assert.equal(catalog.astraCatalog?.id, ASTRA);
  assert.equal(catalog.astraCatalog?.status, "available");
  assert.ok(catalog.astraCatalog?.efforts?.includes("low"));
});

test("codex/gpt-6.3-astra with reasoning_effort none/minimal clamps to low, and -low/-high variants dispatch cleanly", async (t) => {
  const chat = await import("../../src/app/api/v1/chat/completions/route.ts");
  const captured: Array<{ model: string; reasoning?: { effort?: string } }> = [];

  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    assert.equal(String(url), "https://chatgpt.com/backend-api/codex/responses");
    const parsed = JSON.parse(String(init?.body ?? "{}"));
    captured.push(parsed);
    const response = {
      id: "resp_fixture",
      object: "response",
      status: "completed",
      model: parsed.model,
      output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
      ],
      usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
    };
    return new Response(
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok", output_index: 0, content_index: 0 })}\n\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
      { headers: { "Content-Type": "text/event-stream" } }
    );
  });

  const cases = [
    { model: `codex/${ASTRA}`, reasoning_effort: "none", wantModel: ASTRA, wantEffort: "low" },
    { model: `codex/${ASTRA}`, reasoning_effort: "minimal", wantModel: ASTRA, wantEffort: "low" },
    { model: `codex/${ASTRA}-low`, reasoning_effort: "low", wantModel: ASTRA, wantEffort: "low" },
    {
      model: `codex/${ASTRA}-low`,
      reasoning_effort: undefined,
      wantModel: ASTRA,
      wantEffort: "low",
    },
    { model: `codex/${ASTRA}-low`, reasoning_effort: "none", wantModel: ASTRA, wantEffort: "low" },
    { model: `cx/${SOL62}-high`, reasoning_effort: "high", wantModel: SOL62, wantEffort: "high" },
    { model: `cx/${SOL62}-low`, reasoning_effort: undefined, wantModel: SOL62, wantEffort: "low" },
  ] as const;

  for (const tc of cases) {
    const before = captured.length;
    const payload: Record<string, unknown> = {
      model: tc.model,
      stream: true,
      messages: [{ role: "user", content: "ping" }],
    };
    if (tc.reasoning_effort !== undefined) payload.reasoning_effort = tc.reasoning_effort;

    const res = await chat.POST(
      new Request("http://localhost/api/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    );
    const text = await res.text();
    assert.equal(res.status, 200, `${tc.model} (${tc.reasoning_effort}) failed: ${text}`);
    assert.equal(captured.length, before + 1);
    assert.equal(captured[before].model, tc.wantModel, tc.model);
    assert.equal(captured[before].reasoning?.effort, tc.wantEffort, tc.model);
  }
});

test("validateAstraRequest still rejects none/minimal when the account does not offer low, and rejects ultra/none suffixes", () => {
  const highOnlyCatalog = {
    id: ASTRA,
    status: "available",
    efforts: ["high", "max"],
    fast: false,
  };
  assert.match(
    validateAstraRequest(
      {
        model: ASTRA,
        body: { model: ASTRA, reasoning_effort: "none" },
        stream: true,
        credentials: { astraCatalog: highOnlyCatalog },
      },
      false,
      null
    ) ?? "",
    /does not offer/
  );
  assert.match(
    validateAstraRequest(
      {
        model: `${ASTRA}-none`,
        body: { model: `${ASTRA}-none` },
        stream: true,
        credentials: { astraCatalog: { ...highOnlyCatalog, efforts: ["low", "high"] } },
      },
      false,
      null
    ) ?? "",
    /Select a supported GPT-6\.3 Astra effort/
  );
});
