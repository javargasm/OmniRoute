import assert from "node:assert/strict";
import test from "node:test";

import type { ExecuteInput } from "../../open-sse/executors/base.ts";
import {
  CodexExecutor,
  __setCodexWebSocketTransportForTesting,
} from "../../open-sse/executors/codex.ts";
import { withApiKeyCodexServiceMode } from "../../src/lib/providers/codexApiKeyServiceMode.ts";
import { APP_SERVER_PSD } from "./_helpers/codexAppServerFakes.ts";

const connects: string[] = [];
test.before(() => {
  __setCodexWebSocketTransportForTesting(async (url: string) => {
    connects.push(url);
    throw new Error("fixture: no app-server daemon");
  });
});
test.after(() => __setCodexWebSocketTransportForTesting(undefined));

// A non-Astra model: GPT-6.3 Astra refuses the app-server transport on its own
// (astraPolicy.ts), before the audio and service-mode checks this file covers.
async function runAppServerTurn(
  content: unknown[],
  credentials: object = { providerSpecificData: { ...APP_SERVER_PSD } }
) {
  const result = await new CodexExecutor()
    .execute({
      model: "gpt-5.5",
      body: { input: [{ role: "user", content }] },
      stream: false,
      credentials,
    } as ExecuteInput)
    .catch(() => null);
  return result && "response" in result ? result.response : null;
}

test("the app-server transport refuses audio without a pinned catalog with a clear 400 before connecting", async () => {
  connects.length = 0;
  const response = await runAppServerTurn([
    { type: "input_text", text: "transcribe this" },
    { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" },
  ]);
  assert.equal(response?.status, 400);
  const body = (await response?.json()) as { error?: { message?: string } };
  assert.match(body.error?.message ?? "", /audio/i);
  assert.match(body.error?.message ?? "", /app-server/i);
  assert.deepEqual(connects, []);
});

test("a text-only turn still goes to the app-server transport", async () => {
  connects.length = 0;
  await runAppServerTurn([{ type: "input_text", text: "hello" }]);
  assert.ok(connects.length >= 1);
});

test("a forced API-key service mode is still refused on the app-server transport", async () => {
  connects.length = 0;
  const credentials = withApiKeyCodexServiceMode(
    "codex",
    { providerSpecificData: { ...APP_SERVER_PSD } },
    "flex"
  );
  const response = await runAppServerTurn([{ type: "input_text", text: "hello" }], credentials);
  assert.equal(response?.status, 400);
  const body = (await response?.json()) as { error?: { message?: string } };
  assert.match(body.error?.message ?? "", /service mode/i);
  assert.deepEqual(connects, []);
});

test("invalid app-server media never opens a socket or reflects private input", async () => {
  connects.length = 0;
  for (const part of [
    { type: "input_audio", audio_url: "https://example.test/private" },
    { type: "input_audio", audio_url: "file:///private" },
    { type: "input_audio", audio_url: "data:video/mp4;base64,AAAA" },
    { type: "input_audio", audio_url: "data:audio/wav;base64,!private" },
    { type: "input_audio", audio_url: "data:audio/wav;base64,AAAA", file_id: "file-private" },
    { type: "input_image", image_url: "https://example.test/private" },
    { type: "input_image", image_url: { url: "file:///private" } },
    { type: "localAudio", path: "/private" },
    { type: "input_video", video_url: "https://example.test/private" },
    { type: "audio_url", audio_url: { url: "https://example.test/private" } },
    { type: "input_audio", file_id: "../private" },
    { type: "input_audio", file_id: "file-private", content: "hello" },
  ]) {
    const response = await runAppServerTurn([part]);
    assert.equal(response?.status, 400);
    const text = await response!.text();
    assert.match(text, /codex_invalid_media/);
    assert.doesNotMatch(text, /private/);
  }
  assert.deepEqual(connects, []);
});
