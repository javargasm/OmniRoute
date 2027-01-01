import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import "../_setup/isolateDataDir.ts";
import {
  astraVideoPolicySchema,
  resolveAstraVideoGrant,
  isLiveAstraVideoKey,
} from "../../src/lib/astraVideo/grants.ts";
import {
  classifyVideoTarget,
  reserveVideo,
  parseReservedVideo,
} from "../../src/lib/astraVideo/admission.ts";
import { hasVideoAttachment } from "../../src/lib/astraVideo/detect.ts";

const model = "cx/gpt-6.3-astra";
const clip = { type: "input_video", video_url: "data:video/mp4;base64,AQID" };
const input = [{ role: "user", content: [{ type: "input_text", text: "inspect" }, clip] }];
const binding = {
  keyId: "key",
  principalId: "p",
  workspaceId: "w",
  connectionIds: ["c"],
  visual: true,
  audio: false,
  active: true,
};
const policy = { revision: 1, bindings: [binding] };

test("strict, unique, active workspace memberships and visual grants", () => {
  assert.deepEqual(resolveAstraVideoGrant(astraVideoPolicySchema.parse(policy), "key"), {
    ...binding,
    revision: 1,
  });
  for (const change of [
    { keyId: "env-key" },
    { keyId: "self-loop" },
    { workspaceId: " " },
    { connectionIds: [] },
    { audio: 1 },
    { extra: true },
  ])
    assert.equal(
      astraVideoPolicySchema.safeParse({ ...policy, bindings: [{ ...binding, ...change }] })
        .success,
      false
    );
  const duplicate = { ...policy, bindings: [binding, { ...binding, workspaceId: "other" }] };
  assert.equal(astraVideoPolicySchema.safeParse(duplicate).success, false);
  assert.equal(resolveAstraVideoGrant(duplicate, "key"), null);
  for (const change of [{ active: false }, { visual: false }])
    assert.equal(
      resolveAstraVideoGrant({ ...policy, bindings: [{ ...binding, ...change }] }, "key"),
      null
    );
});

test("nested and malformed video parts cannot enter generic bridge; ordinary text is not a video", () => {
  for (const part of [
    { type: "input_video" },
    { type: "input_video_reference", file_id: "private" },
    { source: { media_type: "video/webm" } },
    { video_url: null },
    clip.video_url,
  ])
    assert.ok(hasVideoAttachment({ input: [{ content: [part] }] }));
  assert.equal(hasVideoAttachment({ input: "What is input_video?" }), false);
  const parameters = { type: "object", properties: { video_url: { type: "string" } } };
  for (const tool of [
    { type: "function", name: "search", parameters },
    { type: "function", function: { name: "search", parameters } },
  ])
    assert.equal(hasVideoAttachment({ model, input: "hello", tools: [tool] }), false);
  for (const body of [
    { input, tools: [] },
    { input, previous_response_id: "prior" },
    { input, video_interval: { start_ms: 0, end_ms: 2, extra: true } },
    { input: [{ role: "user", content: [clip, clip] }] },
    { input: [{ role: "user", content: [{ ...clip, video_url: "https://invalid/video" }] }] },
  ]) {
    const result = parseReservedVideo(body, model);
    assert.ok(result instanceof Response);
    assert.equal(result.status, 400);
  }
});

test("isolated HTTP/WS ingress", async (t) => {
  process.env.REQUIRE_API_KEY = "false";
  process.env.API_KEY_SECRET = "test-secret-astra-policy";
  process.env.OMNIROUTE_WS_BRIDGE_SECRET = "test-ws";
  delete process.env.OMNIROUTE_ASTRA_VIDEO_ENABLED;
  const core = await import("../../src/lib/db/core.ts");
  t.after(() => core.resetDbInstance());
  const keys = await import("../../src/lib/db/apiKeys.ts");
  const key = await keys.createApiKey("test", "machine");
  const { setModelAlias } = await import("../../src/lib/db/models/aliases.ts");
  await setModelAlias("private-video", model);
  const chat = await import("../../src/app/api/v1/chat/completions/route.ts");
  const responses = await import("../../src/app/api/v1/responses/route.ts");
  const ws = await import("../../src/app/api/internal/codex-responses-ws/route.ts");
  const sent = t.mock.method(globalThis, "fetch", async () => Response.json({}, { status: 502 }));
  const headers = { "content-type": "application/json", authorization: `Bearer ${key.key}` };
  const request = (path: string, body: unknown, extra = {}) =>
    new Request("http://localhost/api/" + path, {
      method: "POST",
      headers: { ...headers, ...extra },
      body: JSON.stringify(body),
    });
  await t.test("aliases, selectors, controls and single-use private reservation", async () => {
    for (const name of [model, "codex/gpt-6.3-astra-high", "private-video"])
      assert.equal(await classifyVideoTarget(name, "/v1/chat/completions"), "astra", name);
    for (const name of ["cx/gpt-6.2-astra", "openai/gpt-6.3-astra"])
      assert.equal(await classifyVideoTarget(name, "/v1/responses"), "other");
    const req = request("v1/responses", {});
    const clean = await reserveVideo(req, { input, model });
    assert.ok(clean && !(clean instanceof Response));
    assert.doesNotMatch(JSON.stringify(clean), /AQID/);
    assert.equal(clean.consume(request("v1/responses", {})), undefined);
    assert.equal(clean.consume(req)?.source, clip.video_url);
    assert.equal(clean.consume(req), undefined);
    const forged = { videoAdmission: { body: clean.body, model }, astraVideo: { grant: binding } };
    assert.equal(await reserveVideo(req, { ...clean.body, ...forged }), null);
    const rejected = await responses.POST(
      request("v1/responses", { model, input, ...forged }, { authorization: "" })
    );
    assert.equal(rejected.status, 401, await rejected.text());
  });
  await t.test(
    "disabled: both POST routes return 503 without bridge, raw bytes or streaming success",
    async () => {
      process.env.OMNIROUTE_RELAY_BACKEND = "bifrost";
      process.env.BIFROST_BASE_URL = "https://bifrost.invalid";
      for (const stream of [false, true]) {
        if (stream) process.env.OMNIROUTE_SELF_HOSTED_PROVIDERS = "[]";
        const a = await chat.POST(
          request("v1/chat/completions", { model, messages: input, stream })
        );
        const b = await responses.POST(
          request("v1/responses", { model: "private-video", input, stream })
        );
        for (const result of [a, b]) {
          const text = await result.text();
          assert.equal(result.status, 503, text);
          assert.doesNotMatch(text, /AQID|response.completed/);
        }
      }
    }
  );
  await t.test(
    "header rewrite cannot bypass admission; malformed and missing credentials fail locally",
    async () => {
      const result = await chat.POST(
        request(
          "v1/chat/completions",
          { model: "openai/gpt-6.3-astra", messages: input },
          { "x-route-model": model }
        )
      );
      assert.equal(result.status, 503, await result.text());
      const anonymous = await responses.POST(
        request("v1/responses", { model, input }, { authorization: "" })
      );
      assert.equal(anonymous.status, 401, await anonymous.text());
      const invalid = await responses.POST(request("v1/responses", { model, input, tools: [] }));
      assert.equal(invalid.status, 400);
      assert.doesNotMatch(await invalid.text(), /AQID/);
    }
  );
  await t.test("private worker references cannot be routed to a different provider", async () => {
    const file_id = `file-av-${"a".repeat(32)}`;
    for (const part of [
      { type: "input_file", file_id },
      { type: "file", file: { file_id } },
    ]) {
      const result = await reserveVideo(request("v1/responses", {}), {
        model: "openai/gpt-4o",
        input: [{ role: "user", content: [part] }],
      });
      assert.equal(result instanceof Response && result.status, 400);
    }
  });
  await t.test("video references fail locally only for the Codex Astra target", async () => {
    const input = [
      { role: "user", content: [{ type: "input_video_reference", file_id: "private" }] },
    ];
    const denied = await responses.POST(request("v1/responses", { model, input }));
    assert.equal(denied.status, 400);
    assert.doesNotMatch(await denied.text(), /private/);
    for (const target of ["openai/gpt-6.3-astra", "cx/gpt-6.2-astra"])
      assert.equal(await reserveVideo(request("v1/responses", {}), { model: target, input }), null);
  });
  await t.test(
    "resolved non-Astra video runs only the registered bridge and respects opt-outs",
    async (t) => {
      const { guardrailRegistry } = await import("../../src/lib/guardrails/index.ts");
      const { runResolvedVideoBridge } =
        await import("../../src/sse/handlers/chat/resolvedVideoBridge.ts");
      const bridge = guardrailRegistry.list().find((item) => item.name === "video-bridge");
      assert.ok(bridge);
      const registry = t.mock.method(guardrailRegistry, "runPreCallHooks");
      const body = { model: "openai/gpt-4o", input };
      const replacement = { model: body.model, input: "description" };
      const hook = t.mock.method(bridge, "preCall", async () => ({
        modifiedPayload: replacement,
        meta: { videoBridgeObserved: true, videosProcessed: 1 },
      }));
      const context = { model: body.model, provider: "openai" };
      const result = await runResolvedVideoBridge(body, context);
      assert.ok(!(result instanceof Response));
      assert.equal(result.payload, replacement);
      assert.equal(result.log?.observed, true);
      assert.equal(result.result.meta?.videosProcessed, 1);
      const disabled = await runResolvedVideoBridge(body, {
        ...context,
        apiKeyInfo: { disabledGuardrails: ["video-bridge"] },
      });
      assert.ok(!(disabled instanceof Response));
      assert.equal(disabled.payload, body);
      assert.equal(hook.mock.calls.length, 1);
      assert.equal(registry.mock.calls.length, 0);
    }
  );
  await t.test("environment keys cannot establish video membership", async () => {
    process.env.OMNIROUTE_API_KEY = "astra-env-synthetic";
    const result = await responses.POST(
      request("v1/responses", { model, input }, { authorization: "Bearer astra-env-synthetic" })
    );
    assert.equal(result.status, 403, await result.text());
    delete process.env.OMNIROUTE_API_KEY;
  });
  await t.test("direct and alias WS always direct to HTTP/SSE before prepare", async () => {
    for (const enabled of ["0", "1"]) {
      process.env.OMNIROUTE_ASTRA_VIDEO_ENABLED = enabled;
      for (const name of [model, "private-video", "auto"]) {
        const result = await ws.POST(
          request(
            "internal/codex-responses-ws",
            { action: "prepare", headers, response: { model: name, input } },
            { "x-omniroute-ws-bridge-secret": "test-ws" }
          )
        );
        assert.equal(result.status, 426, await result.text());
      }
    }
  });
  const wsControl = await ws.POST(
    request(
      "internal/codex-responses-ws",
      { action: "prepare", headers, response: { model: "openai/gpt-4o", input: "hello" } },
      { "x-omniroute-ws-bridge-secret": "test-ws" }
    )
  );
  assert.notEqual(wsControl.status, 426);
  assert.equal(sent.mock.calls.length, 0);
  assert.equal(await isLiveAstraVideoKey(key.key, key.id), true);
  await t.test(
    "rotated credential uses fresh same-owner catalog; authorization lives until publication",
    async (t) => {
      process.env.CODEX_CLIENT_VERSION = "0.177.3";
      const { createProviderConnection, getProviderConnectionById } =
        await import("../../src/lib/db/providers.ts");
      const { toProviderConnection } =
        await import("../../src/lib/db/providers/lazyConnectionView.ts");
      const { replaceSyncedAvailableModelsForConnection } =
        await import("../../src/lib/db/models.ts");
      const { selectedAstraCatalog } = await import("../../src/sse/services/astraInventory.ts");
      const { AstraPublication } = await import("../../src/lib/astraVideo/publication.ts");
      const { captureCodexConnectionFence } =
        await import("../../src/lib/db/codexConnectionFences.ts");
      const { persistCodexRefresh } = await import("../../src/sse/services/tokenRefresh.ts");
      const slug = "gpt-6.3-astra";
      const account = await createProviderConnection({
        provider: "codex",
        authType: "oauth",
        name: "test-rotation",
        accessToken: "before",
        testStatus: "active",
        isActive: true,
        providerSpecificData: { workspaceId: "owner", planType: "plus" },
      });
      const connectionId = String(account.id);
      await replaceSyncedAvailableModelsForConnection("codex", connectionId, [
        {
          id: slug,
          name: slug,
          discoverySource: "live",
          supportedInApi: true,
          visibility: "list",
          supportedThinkingEfforts: ["low", "medium", "high", "xhigh"],
        },
      ]);
      const active = toProviderConnection(await getProviderConnectionById(connectionId));
      const selected = await selectedAstraCatalog(active, slug, "0.177.3");
      assert.equal(selected.astraCatalog?.status, "available");
      const credentials = {
        connectionId,
        accessToken: "before",
        providerSpecificData: active.providerSpecificData,
        ...selected,
      };
      const fence = captureCodexConnectionFence(credentials, connectionId);
      assert.ok(fence);
      const grant = { ...binding, keyId: key.id, connectionIds: [connectionId], revision: 1 };
      const policy = { revision: 1, bindings: [grant] };
      const stub = (code: string) => `data:text/javascript,${encodeURIComponent(code)}`;
      const data = stub(
        `export let impl;export function use(value){impl=value};export const checkAndRefreshToken=(...args)=>impl.refresh(...args);export const acquireAstraLease=()=>impl.lease;export class AstraWorkerError extends Error{};export const handleChatCore=args=>impl.core(args);`
      );
      const grants = stub(
        `export * from "${new URL("../../src/lib/astraVideo/grants.ts", import.meta.url).href}"; export const readAstraVideoPolicy=async()=>(${JSON.stringify(policy)});`
      );
      const hooks = registerHooks({
        resolve(specifier, ctx, next) {
          if (ctx.parentURL?.endsWith("/astraVideo/dispatch.ts")) {
            if (specifier === "./grants") return { url: grants, shortCircuit: true };
            if (
              [
                "./worker",
                "@/sse/services/tokenRefresh",
                "@omniroute/open-sse/handlers/chatCore.ts",
              ].includes(specifier)
            )
              return { url: data, shortCircuit: true };
          }
          return next(specifier, ctx);
        },
      });
      t.after(() => hooks.deregister());
      const steps: string[] = [];
      let media: Uint8Array | undefined;
      (await import(data)).use({
        refresh: async () => {
          await persistCodexRefresh({ accessToken: "after" }, fence);
          return { ...credentials, accessToken: "after" };
        },
        lease: {
          signal: new AbortController().signal,
          checkpoint: async () => {
            steps.push("check");
          },
          close: async () => {
            steps.push("close");
          },
        },
        core: async (args: {
          credentials: typeof credentials;
          astraVideo: { source: Uint8Array };
        }) => {
          assert.equal(args.credentials.astraCatalog?.status, "available");
          assert.equal(await selected.astraCatalog?.revalidate(), "catalog-changed");
          media = args.astraVideo.source;
          steps.push("core");
          return { success: true, response: Response.json({ ok: true }) };
        },
      });
      const { dispatchAstraVideo } = await import("../../src/lib/astraVideo/dispatch.ts");
      const publication = new AstraPublication();
      const dispatchInput = {
        grant,
        credentials,
        apiKey: key.key,
        model: slug,
        body: { input: [{ role: "user", content: "look" }] },
        video: { model, source: clip.video_url, publication },
      };
      for (const route of [
        null,
        { level: "account", proxy: null },
        { level: "account", proxy: { type: "vercel", host: "relay.invalid" } },
      ]) {
        const response = await dispatchAstraVideo({ ...dispatchInput, route });
        assert.equal(response.status, 503);
      }
      const { runWithRequiredApiKey } =
        await import("../../src/shared/utils/requiredApiKeyContext.ts");
      const { dispatchWithRequiredApiKeyAuthorization } =
        await import("../../src/shared/utils/requiredApiKeyTransport.ts");
      const deadline = new AbortController();
      const route = { level: "direct", proxy: null };
      const unavailable = await runWithRequiredApiKey(
        { apiKeyId: key.id, resolve: async () => null },
        () =>
          dispatchWithRequiredApiKeyAuthorization(
            () => dispatchAstraVideo({ ...dispatchInput, route, signal: deadline.signal }),
            deadline.signal,
            deadline
          ),
        { nativeTransport: true }
      );
      assert.notEqual(unavailable.status, 200);
      assert.deepEqual(steps, []);
      try {
        const result = await dispatchAstraVideo({ ...dispatchInput, route });
        assert.equal(result.status, 200, await result.text());
        assert.deepEqual(steps, ["core"]);
        assert.deepEqual([...(media ?? [])], [0, 0, 0]);
        assert.equal(await publication.authorize(), true);
        await keys.revokeApiKey(key.id);
        await assert.rejects(publication.authorize());
      } finally {
        await publication.close();
      }
      assert.deepEqual(steps, ["core", "check", "check", "close"]);
    }
  );
  assert.equal(await isLiveAstraVideoKey(key.key, key.id), false);
});
