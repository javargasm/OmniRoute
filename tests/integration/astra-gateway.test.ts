import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import "../_setup/isolateDataDir.ts";
import { AstraPublication } from "../../src/lib/astraVideo/publication.ts";
import { publishAstraVideo } from "../../src/sse/handlers/chat/astraPublisher.ts";

const model = "codex/gpt-6.3-astra";
const usage = { input_tokens: 17, output_tokens: 5 };
const omniroute_video = {
  windows_ms: [
    [0, 1000],
    [2000, 3000],
  ],
  pts_ms: [500, 2500],
  gaps_ms: [[1000, 2000]],
};
const deltas = ["blue", " then green"];
const answer = { text: deltas.join(""), deltas, usage, omniroute_video };
test.after(async () => {
  const { resetDbInstance } = await import("../../src/lib/db/core.ts");
  resetDbInstance();
});
function authorizedAnswer(publication: AstraPublication, data: unknown) {
  assert.ok(publication.retain({ authorize: async () => {}, dispose: async () => {} }));
  return Response.json(data);
}

test("private slots stay bound through final authorization and cannot be reacquired after close", async () => {
  const { getActiveSessionCountForKey } = await import("../../open-sse/services/sessionManager.ts");
  const key = "owner-publish";
  const publication = new AstraPublication();
  const output = await publishAstraVideo({
    model,
    publication,
    dialect: "responses",
    stream: false,
    signal: new AbortController().signal,
    run: async () => {
      assert.ok(publication.registerSession(key, "video"));
      assert.equal(publication.registerSession(key, "extra"), false);
      publication.retain({
        authorize: async () => assert.equal(getActiveSessionCountForKey(key), 1),
        dispose: async () => {},
      });
      return Response.json(answer);
    },
  });
  assert.equal(output.status, 200);
  assert.equal(publication.registerSession(key, "late"), false);
  assert.equal(getActiveSessionCountForKey(key), 0);
});

const dialects = ["chat", "responses"] as const;
const readEvents = (raw: string) =>
  raw
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => {
      assert.match(frame, /^data: /);
      const data = frame.slice(6);
      return data === "[DONE]" ? data : JSON.parse(data);
    });

for (const dialect of dialects) {
  const options = () => ({
    dialect,
    model,
    signal: new AbortController().signal,
    publication: new AstraPublication(),
  });
  test(`${dialect}: JSON publishes only validated final answer with aggregate usage`, async () => {
    const context = options();
    const result = await publishAstraVideo({
      ...context,
      stream: false,
      run: async () => authorizedAnswer(context.publication, answer),
    });
    assert.equal(result.status, 200);
    const body = await result.json();
    assert.equal(body.choices?.[0]?.message.content ?? body.output[0].content[0].text, answer.text);
    assert.deepEqual(body.omniroute_video, omniroute_video);
    assert.equal(body.usage.total_tokens, 22);
    assert.equal(body.deltas, undefined);
  });

  test(`${dialect}: fail closed on invalid candidates and preserve early HTTP errors`, async () => {
    for (const data of [
      { ...answer, deltas: ["mismatch"] },
      { ...answer, encrypted_content: "secret" },
      {
        ...answer,
        omniroute_video: {
          ...omniroute_video,
          audio_windows_ms: [
            [0, 999],
            [2000, 3000],
          ],
        },
      },
      { ...answer, omniroute_video: { ...omniroute_video, pts_ms: [1500] } },
    ]) {
      const context = options();
      const response = await publishAstraVideo({
        ...context,
        stream: true,
        run: async () => authorizedAnswer(context.publication, data),
      });
      assert.equal(response.status, 502);
      assert.doesNotMatch(await response.text(), /secret|green|mismatch/);
    }
    for (const status of [400, 401, 403, 413, 415, 422, 429, 502, 503, 504]) {
      const result = await publishAstraVideo({
        ...options(),
        stream: true,
        run: async () => new Response("secret", { status, headers: { "Retry-After": "7" } }),
      });
      assert.equal(result.status, status);
      assert.equal(result.headers.get("Retry-After"), "7");
      assert.doesNotMatch(await result.text(), /secret/);
    }
  });

  test(`${dialect}: authorization follows private JSON consumption and fails closed on revocation`, async () => {
    const steps: string[] = [];
    const publication = new AstraPublication();
    const output = await publishAstraVideo({
      ...options(),
      publication,
      stream: true,
      run: async () => {
        assert.ok(
          publication.retain({
            authorize: async () => {
              steps.push("authorize");
              throw Object.assign(new Error("secret"), { status: 403 });
            },
            dispose: async () => {
              steps.push("dispose");
            },
          })
        );
        return new Response(
          new ReadableStream(
            {
              pull(controller) {
                steps.push("read");
                controller.enqueue(new TextEncoder().encode(JSON.stringify(answer)));
                controller.close();
              },
            },
            { highWaterMark: 0 }
          ),
          { headers: { "content-type": "application/json" } }
        );
      },
    });
    assert.deepEqual(steps, ["read", "authorize", "dispose"]);
    assert.equal(output.status, 403);
    assert.doesNotMatch(await output.text(), /secret|blue|omniroute_video/);
    const unbound = await publishAstraVideo({
      ...options(),
      stream: false,
      run: async () => Response.json(answer),
    });
    assert.equal(unbound.status, 503);
  });

  test(
    `${dialect}: abort while reading private JSON cancels body and disposes once`,
    { timeout: 5000 },
    async () => {
      const controller = new AbortController();
      const reading = Promise.withResolvers<void>();
      const cancelled = Promise.withResolvers<void>();
      let disposed = 0,
        authorized = 0;
      const publication = new AstraPublication();
      const pending = publishAstraVideo({
        ...options(),
        publication,
        stream: false,
        signal: controller.signal,
        run: async () => {
          assert.ok(
            publication.retain({
              authorize: async () => {
                authorized++;
              },
              dispose: async () => {
                disposed++;
              },
            })
          );
          return new Response(
            new ReadableStream(
              {
                pull() {
                  reading.resolve();
                },
                cancel() {
                  cancelled.resolve();
                },
              },
              { highWaterMark: 0 }
            ),
            { headers: { "content-type": "application/json" } }
          );
        },
      });
      await reading.promise;
      controller.abort();
      assert.equal((await pending).status, 499);
      await cancelled.promise;
      assert.equal(disposed, 1);
      assert.equal(authorized, 0);
    }
  );

  test(`${dialect}: late failure emits one terminal error, never a success`, async () => {
    const pending = Promise.withResolvers<Response>();
    const response = await publishAstraVideo({
      ...options(),
      stream: true,
      run: () => pending.promise,
    });
    pending.resolve(Response.json({ error: "secret" }, { status: 429 }));
    const raw = await response.text();
    assert.match(raw, /^: keepalive\n\n/);
    assert.doesNotMatch(raw, /secret|response.completed|omniroute_video|finish_reason/);
    const events = readEvents(raw.replaceAll(": keepalive\n\n", "")).filter(
      (event) => event !== "[DONE]"
    );
    assert.equal(events.length, 1);
    if (dialect === "responses") assert.equal(events[0].type, "response.failed");
    else assert.ok(events[0].error);
    assert.match(raw, /429/);
  });

  test(`${dialect}: cancelling a pending stream aborts handler and cleanup`, async () => {
    const cleanup = Promise.withResolvers<void>();
    const response = await publishAstraVideo({
      ...options(),
      stream: true,
      run: async (signal) => {
        try {
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true })
          );
          return Response.json(answer);
        } finally {
          cleanup.resolve();
        }
      },
    });
    await response.body!.cancel();
    await cleanup.promise;
  });
}

const handlerUrl = `data:text/javascript,${encodeURIComponent(`
  export const normalizeChatPrompt = body => body;
  export let handleChat;
  export const use = handler => { handleChat = handler; };
`)}`;

function upstream(events: object[]) {
  const wire = new TextEncoder().encode(
    events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join("")
  );
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < wire.length; i += 7) controller.enqueue(wire.subarray(i, i + 7));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } }
  );
}

test(
  "real POST wrappers suppress private fragmented turns until completion",
  { timeout: 30_000 },
  async (t) => {
    process.env.REQUIRE_API_KEY = "false";
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (
          specifier === "@/sse/handlers/chat" ||
          (specifier === "../chat" && context.parentURL?.endsWith("/astraIngress.ts"))
        )
          return { url: handlerUrl, shortCircuit: true };
        return next(specifier, context);
      },
    });
    t.after(() => hooks.deregister());
    const { readTurn } = await import("../../open-sse/services/astraVideo/turn.ts");
    const mock = await import(handlerUrl);
    const chat = await import("../../src/app/api/v1/chat/completions/route.ts");
    const responses = await import("../../src/app/api/v1/responses/route.ts");
    for (const dialect of dialects) {
      const gate = Promise.withResolvers<void>();
      const complete = (output: object[]) => ({
        type: "response.completed",
        response: { id: "resp_private", status: "completed", output, usage },
      });
      mock.use(
        async (
          _req: Request,
          _client: unknown,
          _body: unknown,
          _id: string,
          signal: AbortSignal,
          { publication }: { publication: AstraPublication }
        ) => {
          const call = {
            id: "fc_private",
            type: "function_call",
            call_id: "call_private",
            name: "video_view",
            status: "completed",
            arguments: '{"fps":"1"}',
          };
          const first = await readTurn(
            upstream([
              { type: "response.output_item.added", output_index: 0, item: call },
              ...['{"fps":', '"1"}'].map((delta) => ({
                type: "response.function_call_arguments.delta",
                item_id: call.id,
                delta,
              })),
              complete([call]),
            ]),
            model,
            signal,
            () => {}
          );
          assert.equal(first.output[0].type, "function_call");
          await gate.promise;
          const message = {
            id: "msg_private",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: answer.text }],
          };
          const last = await readTurn(
            upstream([
              ...deltas.map((delta) => ({
                type: "response.output_text.delta",
                item_id: message.id,
                delta,
              })),
              complete([
                { id: "rs_private", type: "reasoning", encrypted_content: "secret" },
                message,
              ]),
            ]),
            model,
            signal,
            () => {}
          );
          return authorizedAnswer(publication, { ...answer, deltas: last.deltas });
        }
      );
      const path = dialect === "chat" ? "chat/completions" : "responses";
      const clip = "data:video/mp4;base64,AQID";
      const input =
        dialect === "chat"
          ? {
              messages: [
                {
                  role: "user",
                  content: [
                    { type: "text", text: "Colors?" },
                    { type: "video_url", video_url: { url: clip } },
                  ],
                },
              ],
            }
          : {
              input: [
                {
                  role: "user",
                  content: [
                    { type: "input_text", text: "Colors?" },
                    { type: "input_video", video_url: clip },
                  ],
                },
              ],
            };
      const route = dialect === "chat" ? chat : responses;
      const send = (stream: boolean) =>
        route.POST(
          new Request(`http://localhost/v1/${path}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model, stream, ...input }),
          })
        );
      const response = await send(true);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      const startup = decoder.decode((await reader.read()).value);
      const heartbeat = decoder.decode((await reader.read()).value);
      gate.resolve();
      assert.equal(startup, ": keepalive\n\n");
      assert.equal(heartbeat, startup);
      let raw = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        raw += decoder.decode(value, { stream: true });
      }
      assert.doesNotMatch(raw, /private|secret|video_view|reasoning|call_id/);
      const events = readEvents(raw.replaceAll(": keepalive\n\n", ""));
      assert.equal(raw.match(/"omniroute_video"/g)?.length, 1);
      assert.equal(raw.match(/"usage"/g)?.length, 1);
      if (dialect === "chat") {
        assert.equal(events.pop(), "[DONE]");
        assert.equal(new Set(events.map((event) => event.id)).size, 1);
        assert.deepEqual(
          events.slice(1, -2).map((event) => event.choices[0].delta.content),
          deltas
        );
        assert.equal(events.at(-2).choices[0].finish_reason, "stop");
        assert.deepEqual(events.at(-1).omniroute_video, omniroute_video);
      } else {
        assert.equal(events[0].type, "response.created");
        assert.equal(events.at(-1).type, "response.completed");
        assert.equal(
          new Set(events.filter((event) => event.response).map((event) => event.response.id)).size,
          1
        );
        assert.deepEqual(
          events
            .filter((event) => event.type === "response.output_text.delta")
            .map((event) => event.delta),
          deltas
        );
        assert.deepEqual(events.at(-1).response.omniroute_video, omniroute_video);
        events.forEach((event, i) => assert.equal(event.sequence_number, i));
      }
      const reversed = ["green", " then blue"];
      mock.use(
        async (...args: Parameters<typeof import("../../src/sse/handlers/chat.ts").handleChat>) =>
          authorizedAnswer(args[5]!.publication, {
            ...answer,
            text: reversed.join(""),
            deltas: reversed,
          })
      );
      const json = await (await send(false)).json();
      assert.equal(
        json.choices?.[0]?.message.content ?? json.output[0].content[0].text,
        reversed.join("")
      );
      assert.deepEqual(json.omniroute_video, omniroute_video);

      mock.use(async () =>
        Response.json({ audio: "independent private sound cue" }, { status: 422 })
      );
      const blocked = await send(true);
      assert.equal(blocked.status, 422);
      assert.doesNotMatch(await blocked.text(), /private sound cue|omniroute_video/);

      const cleaned = Promise.withResolvers<void>();
      mock.use(async (...args: unknown[]) => {
        const signal = args[4] as AbortSignal;
        try {
          await readTurn(
            new Response(
              new ReadableStream({
                cancel() {
                  cleaned.resolve();
                },
              }),
              { headers: { "content-type": "text/event-stream" } }
            ),
            model,
            signal,
            () => {}
          );
        } finally {
          signal.throwIfAborted();
        }
      });
      const pending = await send(true);
      await pending.body!.cancel();
      await cleaned.promise;
    }
  }
);
