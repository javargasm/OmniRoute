import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  APP_SERVER_PSD,
  makeExecuteInput,
  makeFakeSocket,
  fakeTransport,
} from "./_helpers/codexAppServerFakes.ts";

const dir = mkdtempSync(join(tmpdir(), "codex-media-"));
process.env.DATA_DIR = dir;
await import("../_helpers/offlineCatalogDiscovery.ts");
const { resetDbInstance } = await import("../../src/lib/db/core.ts");
const { createProviderConnection, getProviderConnections, updateProviderConnection } =
  await import("../../src/lib/db/providers.ts");
const { persistDiscoveredModels } = await import("../../src/lib/providerModels/modelDiscovery.ts");
const { normalizeCodexModelsResponse: parse } =
  await import("../../src/app/api/providers/[id]/models/discovery/codex.ts");
const { requestMediaRequirements, nonImageMediaFailures } =
  await import("../../open-sse/services/combo/mediaCompatibility.ts");
const { getResolvedModelCapabilities } = await import("../../src/lib/modelCapabilities.ts");

test.after(() => {
  resetDbInstance();
  rmSync(dir, { force: true, recursive: true });
});

const slug = "gpt-6.3-astra";
const modalities = ["text", "image", "audio"];
const catalog = (input_modalities: unknown) => ({ models: [{ slug, input_modalities }] });

test("accept only supported inline modalities from the live Codex catalog", () => {
  const extra = catalog([...modalities, "audio", "video", "file"]);
  assert.equal(parse(extra)[0].supportsAudio, true);
  assert.equal(parse(extra, "github")[0].supportsAudio, undefined);
  for (const bad of [undefined, "audio", ["audio", 3], ["text", "image"]]) {
    assert.equal(parse(catalog(bad))[0].supportsAudio, undefined);
  }
});

test("Responses audio follows connection-specific discovery and withdrawal", async () => {
  const connect = (name: string) =>
    createProviderConnection({ provider: "codex", authType: "oauth", name, isActive: true });
  const a = await connect("audio");
  const b = await connect("vision");
  assert.notEqual(a.id, b.id);
  const sync = (id: string, items: string[]) =>
    persistDiscoveredModels("codex", id, parse(catalog(items)));
  const audio = { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" };
  const image = { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" };
  const failures = (connectionId: string | null, content: unknown[]) =>
    nonImageMediaFailures(
      { provider: "codex", providerId: "codex", modelStr: `cx/${slug}`, connectionId },
      requestMediaRequirements({ input: [{ role: "user", content }] })
    );
  await sync(b.id, ["text", "image"]);
  assert.deepEqual(failures(b.id, [audio]), ["audio"]);
  const files = (connectionId: string) =>
    nonImageMediaFailures(
      { provider: "codex", providerId: "codex", modelStr: `cx/${slug}`, connectionId },
      { requiresPdf: true, requiresFiles: true }
    );
  assert.deepEqual(files(b.id), []);
  await sync(a.id, modalities);
  assert.deepEqual(files(b.id), []);
  assert.deepEqual(files(a.id), []);
  assert.deepEqual(failures(a.id, [audio]), []);
  // b is active and does not declare audio: an unpinned request could land on it.
  assert.deepEqual(failures(null, [audio]), ["audio"]);
  assert.deepEqual(
    nonImageMediaFailures(
      { provider: "codex", providerId: "codex", modelStr: `cx/${slug}`, connectionId: a.id },
      { requiresVideo: true }
    ),
    ["video"]
  );
  assert.deepEqual(failures(a.id, [image, audio]), []);
  assert.deepEqual(failures(b.id, [image, audio]), ["audio"]);
  await sync(a.id, ["text", "image"]);
  assert.deepEqual(failures(a.id, [audio]), ["audio"]);
  assert.deepEqual(failures(null, [audio]), ["audio"]);
});

const connectCodex = (name: string) =>
  createProviderConnection({ provider: "codex", authType: "oauth", name, isActive: true });
const syncCodex = (id: string, items: string[]) =>
  persistDiscoveredModels("codex", id, parse(catalog(items)));
const inlineAudio = { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" };
const unpinnedFailures = () =>
  nonImageMediaFailures(
    { provider: "codex", providerId: "codex", modelStr: `cx/${slug}`, connectionId: null },
    requestMediaRequirements({ input: [{ role: "user", content: [inlineAudio] }] })
  );
// The Audio Bridge reads the model capability without a connection.
const bridgeSeesNativeAudio = () => getResolvedModelCapabilities(`cx/${slug}`).supportsAudio;
const setActive = (id: string, isActive: boolean) => updateProviderConnection(id, { isActive });

async function onlyTheseCodexAccounts() {
  for (const connection of await getProviderConnections({ provider: "codex" })) {
    await setActive(String(connection.id), false);
  }
  const c = await connectCodex("audio-c");
  const d = await connectCodex("text-d");
  await syncCodex(c.id, modalities);
  await syncCodex(d.id, ["text", "image"]);
  return { c, d };
}

test("unpinned audio stays off while any active Codex account lacks it, and the bridge keeps transcribing", async () => {
  await onlyTheseCodexAccounts();
  assert.deepEqual(unpinnedFailures(), ["audio"]);
  assert.notEqual(bridgeSeesNativeAudio(), true);
});

test("disabled Codex accounts neither grant nor block unpinned audio", async () => {
  const { c, d } = await onlyTheseCodexAccounts();
  await setActive(d.id, false);
  assert.deepEqual(unpinnedFailures(), []);
  assert.equal(bridgeSeesNativeAudio(), true);
  await setActive(c.id, false);
  assert.deepEqual(unpinnedFailures(), ["audio"]);
  assert.notEqual(bridgeSeesNativeAudio(), true);
});

test("unpinned audio is native once every active Codex account declares it", async () => {
  const { d } = await onlyTheseCodexAccounts();
  await syncCodex(d.id, modalities);
  assert.deepEqual(unpinnedFailures(), []);
  assert.equal(bridgeSeesNativeAudio(), true);
});

test("Astra remains unavailable on app-server even when discovery declares audio", async () => {
  const { c, d } = await onlyTheseCodexAccounts();
  await updateProviderConnection(d.id, { providerSpecificData: { codexTransport: "app-server" } });
  await syncCodex(d.id, modalities);
  assert.notEqual(bridgeSeesNativeAudio(), true);
  assert.deepEqual(unpinnedFailures(), ["audio"]);
  const pinnedFailures = (connectionId: string) =>
    nonImageMediaFailures(
      { provider: "codex", providerId: "codex", modelStr: `cx/${slug}`, connectionId },
      requestMediaRequirements({ input: [{ role: "user", content: [inlineAudio] }] })
    );
  assert.deepEqual(pinnedFailures(d.id), ["audio"]);
  assert.deepEqual(pinnedFailures(c.id), []);
});

test("app-server audio follows non-Astra discovery on the selected account", async () => {
  const { c, d } = await onlyTheseCodexAccounts();
  await updateProviderConnection(d.id, { providerSpecificData: { codexTransport: "app-server" } });
  const model = "gpt-5.5";
  const supports = (connectionId: string) =>
    getResolvedModelCapabilities(`cx/${model}`, { connectionId }).supportsAudio;
  const sync = (input_modalities: string[]) =>
    persistDiscoveredModels("codex", d.id, parse({ models: [{ slug: model, input_modalities }] }));
  await sync(modalities);
  assert.equal(supports(d.id), true);
  assert.notEqual(supports(c.id), true);
  await sync(["text"]);
  assert.notEqual(supports(d.id), true);
});

test("turn/start preserves text, audio, image and authorized file order on a pinned connection", async () => {
  const { CodexAppServerExecutor } = await import("../../open-sse/executors/codex-app-server.ts");
  const account = await connectCodex("app-server");
  await updateProviderConnection(account.id, { providerSpecificData: { ...APP_SERVER_PSD } });
  await persistDiscoveredModels(
    "codex",
    account.id,
    parse({ models: [{ slug: "gpt-5.5", input_modalities: modalities }] })
  );
  const ctrl = makeFakeSocket();
  const { fn, calls } = fakeTransport(ctrl);
  const send = ctrl.socket.send;
  ctrl.socket.send = (data: string) => {
    send(data);
    const { id, method } = JSON.parse(data);
    if (id == null) return;
    queueMicrotask(() => {
      ctrl.emit({
        jsonrpc: "2.0",
        id,
        result: method === "thread/start" ? { threadId: "thread-1" } : {},
      });
      if (method === "turn/start")
        ctrl.emit({ jsonrpc: "2.0", method: "turn/completed", params: { turn: {} } });
    });
  };
  const image = "data:image/png;base64,iVBORw0KGgo=";
  const input = makeExecuteInput({
    credentials: { connectionId: account.id, providerSpecificData: { ...APP_SERVER_PSD } },
    body: {
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "before" },
            inlineAudio,
            { type: "input_image", image_url: image, detail: "high" },
            { type: "input_audio", file_id: "file-owned" },
            { type: "input_text", text: "after" },
          ],
        },
      ],
    },
  });
  const denied = await new CodexAppServerExecutor({ websocketFn: fn }).execute(input);
  assert.equal(("response" in denied ? denied.response : denied).status, 400);
  const error = await new CodexAppServerExecutor({ websocketFn: fn }, "codex", () => {
    throw new Error("private");
  }).execute(input);
  const failure = "response" in error ? error.response : error;
  assert.equal(failure.status, 503);
  assert.doesNotMatch(await failure.text(), /private/);
  assert.equal(calls.length, 0);
  const executor = new CodexAppServerExecutor(
    { websocketFn: fn },
    "codex",
    (request, id, fileId) => request === input && id === account.id && fileId === "file-owned"
  );
  const result = await executor.execute(input);
  const response = "response" in result ? result.response : result;
  assert.equal(response.status, 200);
  await response.text();
  const frame = ctrl.sent.find((frame) => frame.method === "turn/start");
  assert.deepEqual((frame?.params as { input: unknown }).input, [
    { type: "text", text: "before", text_elements: [] },
    { type: "audio", url: inlineAudio.audio_url },
    { type: "image", url: image, detail: "high" },
    { type: "audio", fileId: "file-owned" },
    { type: "text", text: "after", text_elements: [] },
  ]);
});
