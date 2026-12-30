import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { clip as createClip, fixture, longClip, media } from "../helpers/astraWorker";
import { acquireAstraLease, type AstraLease } from "../../src/lib/astraVideo/worker.ts";

const model = "gpt-6.3-astra";
const span = { start_ms: 0, end_ms: 1000 };
const image = "data:image/png;base64,iVBORw0KGgo=";
const call = {
  id: "fc_private",
  type: "function_call",
  name: "video_view",
  call_id: "call_private",
  status: "completed",
  arguments: JSON.stringify({ ...span, fps: "1", short_side: "256" }),
};
const message = {
  id: "msg_private",
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: "Green" }],
};

function turn(index: number, args = call.arguments) {
  const response = {
    id: `resp_private_${index}`,
    model,
    status: "completed",
    output: [index === 1 ? { ...call, arguments: args } : message],
    usage: { input_tokens: 11, output_tokens: 3 },
  };
  return new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

test("HTTP video publication through the authenticated Codex pipeline", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "astra-through-"));
  Object.assign(process.env, {
    HOME: home,
    DATA_DIR: home,
    API_KEY_SECRET: "astra-through-test",
    REQUIRE_API_KEY: "true",
    OMNIROUTE_ASTRA_VIDEO_ENABLED: "1",
    CODEX_CLIENT_VERSION: "0.177.3",
  });
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 503 });
  const { resetDbInstance } = await import("../../src/lib/db/core.ts");
  t.after(() => {
    globalThis.fetch = original;
    resetDbInstance();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const { createApiKey, updateApiKeyPermissions } = await import("../../src/lib/db/apiKeys.ts");
  const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
  const { replaceSyncedAvailableModelsForConnection } = await import("../../src/lib/db/models.ts");
  const key = await createApiKey("astra-test", "test-machine");
  await updateApiKeyPermissions(key.id, { maxSessions: 1 });
  const { getActiveSessionCountForKey, getActiveSessionCount } =
    await import("../../open-sse/services/sessionManager.ts");
  const connection = await createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "astra-through",
    accessToken: "fixture-token",
    isActive: true,
    testStatus: "active",
    providerSpecificData: { workspaceId: "owner", planType: "plus" },
  });
  const connectionId = String(connection.id);
  await replaceSyncedAvailableModelsForConnection("codex", connectionId, [
    {
      id: model,
      name: model,
      discoverySource: "live",
      supportedInApi: true,
      supportsAudio: true,
      visibility: "list",
      supportedThinkingEfforts: ["low", "medium", "high", "xhigh"],
    },
  ]);
  const policy = {
    revision: 1,
    bindings: [
      {
        keyId: key.id,
        principalId: "p",
        workspaceId: "w",
        connectionIds: [connectionId],
        visual: true,
        audio: true,
        active: true,
      },
    ],
  };
  const grantsUrl = new URL("../../src/lib/astraVideo/grants.ts", import.meta.url).href;
  const workerUrl = new URL("../../src/lib/astraVideo/worker.ts", import.meta.url).href;
  const substitute = (code: string) => `data:text/javascript,${encodeURIComponent(code)}`;
  const grants = substitute(
    `export * from "${grantsUrl}"; export const readAstraVideoPolicy = async () => (${JSON.stringify(policy)});`
  );
  const worker = substitute(
    `export { AstraWorkerError } from "${workerUrl}"; export let acquireAstraLease; export const use = fn => {acquireAstraLease = fn;};`
  );
  const hooks = registerHooks({
    resolve(specifier, ctx, next) {
      if (
        specifier === "@/lib/astraVideo/grants" ||
        (specifier === "./grants" && ctx.parentURL?.endsWith("/astraVideo/dispatch.ts"))
      )
        return { url: grants, shortCircuit: true };
      if (specifier === "./worker" && ctx.parentURL?.endsWith("/astraVideo/dispatch.ts"))
        return { url: worker, shortCircuit: true };
      return next(specifier, ctx);
    },
  });
  t.after(() => hooks.deregister());
  const steps: string[] = [];
  let source: Uint8Array | undefined;
  const lease: AstraLease = {
    signal: new AbortController().signal,
    checkpoint: async () => {
      // Dispatch has returned and erased the source before the publisher's final check.
      if (source?.every((byte) => byte === 0)) steps.push("publish-check");
    },
    probe: async (bytes) => {
      steps.push("probe");
      assert.ok(bytes instanceof Uint8Array);
      source = bytes;
      assert.deepEqual([...bytes], [1, 2, 3]);
      return { duration_ms: 1000, width: 320, height: 256, fps: 24, has_audio: false };
    },
    read: async (windows, fps, side) => {
      steps.push("read");
      assert.deepEqual(windows, [span]);
      assert.equal(fps, "1");
      assert.equal(side, "256");
      return { frames: [{ pts_ms: 500, image_url: image }] };
    },
    close: async () => {
      steps.push("close");
    },
  };
  (await import(worker)).use(async (owner: { connectionId: string; keyId: string }) => {
    assert.equal(owner.keyId, key.id);
    assert.equal(owner.connectionId, connectionId);
    steps.push("lease");
    return lease;
  });
  const responses = await import("../../src/app/api/v1/responses/route.ts");
  const chat = await import("../../src/app/api/v1/chat/completions/route.ts");
  const sends: Record<string, unknown>[] = [];
  globalThis.fetch = async (_url, init) => {
    if (!(init?.body instanceof Uint8Array)) return new Response(null, { status: 503 });
    const body = JSON.parse(new TextDecoder().decode(init.body));
    sends.push(body);
    steps.push("send");
    assert.equal(init.redirect, "error");
    return turn(sends.length);
  };
  function post(
    path: string,
    options: Record<string, unknown> = {},
    clip = "data:video/mp4;base64,AQID",
    signal?: AbortSignal
  ) {
    const isChat = path === "chat/completions";
    const { POST } = isChat ? chat : responses;

    return POST(
      new Request(`http://localhost/v1/${path}`, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${key.key}` },
        body: JSON.stringify({
          model: `cx/${model}`,
          stream: false,
          ...options,
          [isChat ? "messages" : "input"]: [
            {
              role: "user",
              content: [
                { type: isChat ? "text" : "input_text", text: "Color?" },
                isChat
                  ? { type: "video_url", video_url: { url: clip } }
                  : { type: "input_video", video_url: clip },
              ],
            },
          ],
        }),
      })
    );
  }
  await t.test("invalid nested effort releases maxSessions before the next request", async () => {
    const rejected = await post("responses", { reasoning: { effort: "ultra" } });
    assert.equal(rejected.status, 400);
    assert.equal(getActiveSessionCountForKey(key.id), 0);
    assert.equal(steps.length, 0);
  });
  for (const path of ["responses", "chat/completions"]) {
    await t.test(
      `${path} forces video_view, replays sampled media and publishes one answer`,
      async () => {
        steps.length = 0;
        sends.length = 0;
        source = undefined;
        const isChat = path === "chat/completions";
        const response = await post(
          path,
          isChat
            ? { reasoning_effort: "low", service_tier: "default" }
            : {
                reasoning: { effort: "high", private: "not-on-wire" },
                reasoning_effort: "low",
                service_tier: "flex",
              }
        );
        const raw = await response.text();
        assert.equal(response.status, 200, `${steps.join(",")}: ${raw}`);
        assert.equal(getActiveSessionCountForKey(key.id), 0);
        assert.equal(getActiveSessionCount(), 0);
        for (const send of sends) {
          assert.equal((send.reasoning as { effort: string }).effort, isChat ? "low" : "high");
          assert.equal(send.reasoning_effort, undefined);
          assert.equal(send.service_tier, isChat ? "default" : "flex");
          assert.doesNotMatch(JSON.stringify(send), /not-on-wire/);
        }
        assert.deepEqual(steps, [
          "lease",
          "probe",
          "send",
          "read",
          "send",
          "publish-check",
          "close",
        ]);
        assert.deepEqual([...(source ?? [])], [0, 0, 0]);
        assert.deepEqual(sends[0].tool_choice, { type: "function", name: "video_view" });
        assert.equal(sends[1].tool_choice, "auto");
        assert.deepEqual((sends[1].input as unknown[]).slice(-2), [
          call,
          {
            type: "function_call_output",
            call_id: call.call_id,
            output: [
              { type: "input_text", text: "PTS 500 ms" },
              { type: "input_image", image_url: image },
            ],
          },
        ]);
        assert.doesNotMatch(JSON.stringify(sends), /data:video|AQID/);
        assert.doesNotMatch(raw, /private|video_view|image_url|AQID/);
        const result = JSON.parse(raw);
        if (isChat) {
          assert.equal(result.choices[0].finish_reason, "stop");
          assert.equal(result.choices[0].message.content, "Green");
          assert.deepEqual(result.usage, {
            prompt_tokens: 22,
            completion_tokens: 6,
            total_tokens: 28,
          });
        } else {
          assert.equal(result.status, "completed");
          assert.equal(result.output[0].content[0].text, "Green");
          assert.deepEqual(result.usage, { input_tokens: 22, output_tokens: 6, total_tokens: 28 });
        }
        assert.deepEqual(result.omniroute_video, {
          windows_ms: [[0, 1000]],
          pts_ms: [500],
          gaps_ms: [],
        });
      }
    );
  }
  await t.test("maxSessions=1 rejects overlap without releasing the active video", async () => {
    sends.length = 0;
    source = undefined;
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const probe = lease.probe;
    lease.probe = async (bytes) => {
      lease.probe = probe;
      entered.resolve();
      await resume.promise;
      return probe(bytes);
    };
    const first = post("responses");
    try {
      const early = await Promise.race([entered.promise, first]);
      if (early) assert.fail(`Early response: ${early.status}`);
      assert.equal(getActiveSessionCountForKey(key.id), 1);
      const overlap = await post("chat/completions");
      assert.equal(overlap.status, 429);
      assert.equal(getActiveSessionCountForKey(key.id), 1);
    } finally {
      lease.probe = probe;
      resume.resolve();
      const result = await first;
      assert.equal(result.status, 200);
      assert.equal(getActiveSessionCountForKey(key.id), 0);
    }
  });
  await t.test("key tier overrides unsupported client fast on every video turn", async () => {
    sends.length = 0;
    source = undefined;
    await updateApiKeyPermissions(key.id, { codexServiceMode: "default" });
    const response = await post("responses", { service_tier: "fast" });
    assert.equal(response.status, 200, await response.text());
    assert.deepEqual(
      sends.map((body) => body.service_tier),
      ["default", "default"]
    );
    assert.equal(getActiveSessionCountForKey(key.id), 0);
  });

  for (const path of ["responses", "chat/completions"]) {
    for (const ending of ["success", "mismatch", "cancel", "revoked"]) {
      await t.test(
        `${path} publishes verified text before terminal: ${ending}`,
        { timeout: 10000 },
        async () => {
          const before = globalThis.fetch;
          const abort = new AbortController();
          const encoder = new TextEncoder();
          let sends = 0;
          const frame = (value: unknown) => encoder.encode(`data: ${JSON.stringify(value)}\n\n`);
          const delta = (text: string) =>
            frame({
              type: "response.output_text.delta",
              item_id: message.id,
              output_index: 0,
              content_index: 0,
              delta: text,
            });
          const closed = Promise.withResolvers<void>();
          let active: ReadableStreamDefaultController<Uint8Array>;
          const metrics = channel("omniroute.astra.video.publication");
          const statuses: number[] = [];
          const record = (value: unknown) => {
            statuses.push((value as { status: number }).status);
          };
          metrics.subscribe(record);
          const originalCheck = lease.checkpoint;
          globalThis.fetch = async (_url, init) => {
            if (!(init?.body instanceof Uint8Array)) return new Response(null, { status: 503 });
            if (++sends === 1) return turn(1);
            return new Response(
              new ReadableStream<Uint8Array>({
                start(c) {
                  active = c;
                  c.enqueue(
                    frame({
                      type: "response.created",
                      response: { id: "resp_2", model, status: "in_progress" },
                    })
                  );
                  c.enqueue(
                    frame({
                      type: "response.output_item.added",
                      output_index: 0,
                      item: {
                        ...message,
                        phase: "final_answer",
                        content: [],
                        status: "in_progress",
                      },
                    })
                  );
                  c.enqueue(delta("Gre"));
                },
                cancel() {
                  closed.resolve();
                },
              }),
              { headers: { "Content-type": "text/event-stream" } }
            );
          };
          try {
            const result = await post(path, { stream: true }, undefined, abort.signal);
            assert.equal(result.status, 200);
            const reader = result.body!.pipeThrough(new TextDecoderStream()).getReader();
            let text = "";
            const deadline = setTimeout(() => abort.abort(), 2600);
            while (!text.includes("Gre")) {
              const part = await reader.read();
              if (part.done) break;
              text += part.value;
            }
            clearTimeout(deadline);
            assert.match(text, /Gre/);
            assert.doesNotMatch(text, /Green|completed|video_view|private|usage|omniroute_video/);
            assert.equal(getActiveSessionCountForKey(key.id), 1);
            if (ending === "cancel") {
              await reader.cancel();
              await closed.promise;
            } else {
              if (ending === "revoked")
                lease.checkpoint = async () => {
                  throw Object.assign(new Error("private"), { status: 403 });
                };
              active!.enqueue(delta("en"));
              active!.enqueue(
                frame({
                  type: "response.completed",
                  response: {
                    id: "resp_2",
                    model,
                    status: "completed",
                    output: [
                      {
                        ...message,
                        phase: "final_answer",
                        content: [
                          {
                            type: "output_text",
                            text: ending === "mismatch" ? "private" : "Green",
                          },
                        ],
                      },
                    ],
                    usage: { input_tokens: 11, output_tokens: 3 },
                  },
                })
              );
              for (;;) {
                const part = await reader.read();
                if (part.done) break;
                text += part.value;
              }
              assert.doesNotMatch(text, /private|video_view|image_url/);
              const events = text
                .split("\n\n")
                .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
                .map((l) => JSON.parse(l.slice(6)));
              const chat = path !== "responses";
              if (!chat)
                assert.deepEqual(
                  events.map((e) => e.sequence_number),
                  events.map((_, i) => i)
                );
              const emitted = events
                .map((e) => (chat ? e.choices?.[0]?.delta?.content : e.delta))
                .join("");
              assert.equal(emitted, ending === "revoked" ? "Gre" : "Green");
              if (ending === "success") {
                assert.equal(
                  (chat ? events.at(-1) : events.at(-1).response).usage.total_tokens,
                  28
                );
                assert.equal(text.match(chat ? /\[DONE\]/g : /response\.completed/g)?.length, 1);
              } else {
                assert.doesNotMatch(text, /response\.completed|\[DONE\]|"stop"|omniroute_video/);
                assert.equal(
                  events.filter((e) => (chat ? e.error : e.type === "response.failed")).length,
                  1
                );
                if (!chat) assert.equal(events[0].response.id, events.at(-1).response.id);
              }
            }
            for (let i = 0; i < 50 && getActiveSessionCountForKey(key.id); i++)
              await new Promise((r) => setTimeout(r, 10));
            assert.equal(getActiveSessionCountForKey(key.id), 0);
            assert.equal(sends, 2);
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(statuses.length, 1);
            if (ending === "cancel") assert.deepEqual(statuses, [499]);
          } finally {
            metrics.unsubscribe(record);
            abort.abort();
            globalThis.fetch = before;
            lease.checkpoint = originalCheck;
          }
        }
      );
    }
  }
  for (const webm of [false, true]) {
    await t.test(
      `authorized ${webm ? "Opus" : "AAC"} reaches the provider as a timestamped WAV`,
      { skip: !media },
      async (t) => {
        const f = await fixture(t, "normal", {
          keyId: key.id,
          connectionId,
          workspaceId: "w",
          principalId: "p",
          revision: 1,
        });
        f.policy(1, true);
        const uri = `data:video/${webm ? "webm" : "mp4"};base64,${createClip(f.dir, webm, "full").toString("base64")}`;
        (await import(worker)).use((who: Parameters<typeof acquireAstraLease>[0]) =>
          acquireAstraLease(who, f.socket)
        );
        const args = { start_ms: 0, end_ms: 2000, fps: "1", short_side: "256" };
        let calls = 0;
        globalThis.fetch = async (_url, init) => {
          if (!(init?.body instanceof Uint8Array)) return new Response(null, { status: 503 });
          if (++calls === 1) return turn(1, JSON.stringify(args));
          const parts = JSON.parse(new TextDecoder().decode(init.body)).input.at(-1).output;
          assert.deepEqual(
            parts.map((part: { type: string }) => part.type),
            ["input_text", "input_image", "input_text", "input_image", "input_text", "input_audio"]
          );
          assert.equal(parts[4].text, "Audio [0, 2000) ms");
          assert.equal(Buffer.from(parts[5].audio_url.split(",")[1], "base64").length, 64044);
          return turn(2);
        };
        const response = await post(webm ? "chat/completions" : "responses", {}, uri);
        const text = await response.text();
        assert.equal(response.status, 200, text);
        assert.equal(calls, 2);
        assert.deepEqual(JSON.parse(text).omniroute_video.audio_windows_ms, [[0, 2000]]);
        assert.doesNotMatch(text, /data:audio|audio_url/);
      }
    );
  }
  await t.test(
    "300s MP4 streams eight sparse windows with synchronized audio and explicit gaps",
    { skip: !media, timeout: 45000 },
    async (t) => {
      const f = await fixture(t, "pipe", {
        keyId: key.id,
        connectionId,
        workspaceId: "w",
        principalId: "p",
        revision: 1,
      });
      f.policy(1, true);
      const uri = `data:video/mp4;base64,${longClip(f.dir, false, 300, 4).toString("base64")}`;
      (await import(worker)).use((who: Parameters<typeof acquireAstraLease>[0]) =>
        acquireAstraLease(who, f.socket)
      );
      let calls = 0;
      globalThis.fetch = async (_url, init) => {
        if (!(init?.body instanceof Uint8Array)) return new Response(null, { status: 503 });
        if (++calls === 1)
          return turn(
            1,
            JSON.stringify({ start_ms: 0, end_ms: 300000, fps: "1", short_side: "256" })
          );
        const parts: { type: string }[] = JSON.parse(new TextDecoder().decode(init.body)).input.at(
          -1
        ).output;
        assert.equal(parts.filter((p) => p.type === "input_audio").length, 8);
        assert.equal(parts.filter((p) => p.type === "input_image").length, 16);
        return turn(2);
      };
      const result = await post("responses", { stream: true }, uri);
      const text = await result.text();
      assert.doesNotMatch(text, /data:audio|video_view|image_url/);
      const events = text
        .split("\n\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice(6)));
      assert.equal(events.at(-1).type, "response.completed");
      const coverage = events.at(-1).response.omniroute_video;
      assert.equal(coverage.windows_ms.length, 8);
      assert.deepEqual(coverage.audio_windows_ms, coverage.windows_ms);
      assert.equal(coverage.gaps_ms.length, 7);
      assert.equal(coverage.pts_ms.at(-1), 299500);
      assert.equal(calls, 2);
      assert.equal(getActiveSessionCountForKey(key.id), 0);
    }
  );
  for (const end of ["cancel", "revoke"] as const) {
    await t.test(
      `real MP4 worker: ${end} during replay closes the session without publishing`,
      { skip: !media, timeout: 20000 },
      async (t) => {
        const owner = {
          keyId: key.id,
          connectionId,
          workspaceId: "w",
          principalId: "p",
          revision: 1,
        };
        const f = await fixture(t, "normal", owner);
        const clip = `data:video/mp4;base64,${createClip(f.dir, false).toString("base64")}`;
        (await import(worker)).use((who: Parameters<typeof acquireAstraLease>[0]) =>
          acquireAstraLease(who, f.socket)
        );
        const abort = new AbortController();
        let calls = 0;
        globalThis.fetch = async (_url, init) => {
          if (!(init?.body instanceof Uint8Array)) return new Response(null, { status: 503 });
          if (++calls === 1) return turn(1);
          const sent = JSON.parse(new TextDecoder().decode(init.body));
          assert.equal(sent.input.at(-1).output[0].text, "PTS 250 ms");
          assert.match(sent.input.at(-1).output[1].image_url, /^data:image\/png;base64,iVBOR/);
          const signal = init.signal!;
          if (end === "cancel") abort.abort();
          else f.policy(2);
          if (!signal.aborted)
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true })
            );
          signal.throwIfAborted();
          return turn(2);
        };
        const result = await post("responses", { video_interval: span }, clip, abort.signal);
        assert.equal(calls, 2);
        assert.equal(result.status, end === "cancel" ? 499 : 403);
        assert.doesNotMatch(await result.text(), /Green|image_url|omniroute_video/);
        assert.equal(getActiveSessionCountForKey(key.id), 0);
      }
    );
  }
});
