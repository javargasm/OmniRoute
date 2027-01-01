import assert from "node:assert/strict";
import test from "node:test";

import { resetDbInstance } from "../../src/lib/db/core.ts";
import {
  __resetCodexTurnStateOriginsForTesting,
  noteCodexTurnStateProvenance,
} from "../../open-sse/config/codexTurnState.ts";
import {
  CodexExecutor,
  __setCodexWebSocketTransportForTesting,
} from "../../open-sse/executors/codex.ts";

const model = "gpt-5.5";
const usage = {
  input_tokens: 8,
  output_tokens: 2,
  total_tokens: 10,
  input_tokens_details: { cached_tokens: 4 },
};
const completed = {
  type: "response.completed",
  response: { id: "resp_a", status: "completed", usage },
};
const events = [
  { type: "response.created", response: { id: "resp_a" } },
  { type: "response.output_text.delta", delta: "ok" },
  completed,
  completed,
];
const session = { "session-id": "session-parity" };
const echo = { ...session, "x-codex-turn-state": "state-a" };
const input = [{ role: "user", content: "hello" }];
const lite = "ws_request_header_x_openai_internal_codex_responses_lite";
type Wire = { url: string; headers: Headers; body: Record<string, unknown> };
const originalFetch = globalThis.fetch;
const executor = new CodexExecutor();
const sent: Wire[] = [];
let frames: { type: string; response?: unknown }[];

function socket(url: string, headers: Headers) {
  return {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onerror: null,
    onclose: null,
    close: test.mock.fn(),
    send(data: string) {
      sent.push({ url, headers, body: JSON.parse(data) });
      for (const frame of frames) this.onmessage?.({ data: JSON.stringify(frame) });
    },
  };
}

test.after(() => resetDbInstance());

test.beforeEach(() => {
  frames = events;
  sent.length = 0;
  globalThis.fetch = async (url, init) => {
    sent.push({
      url: String(url),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    });
    if (String(url).endsWith("/compact"))
      return Response.json({ object: "response.compaction", usage });
    return new Response(
      frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream", "x-codex-turn-state": "state-a" } }
    );
  };
  __setCodexWebSocketTransportForTesting(async (url, opts) =>
    socket(url, new Headers(opts?.headers as HeadersInit))
  );
});

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  __setCodexWebSocketTransportForTesting(undefined);
  __resetCodexTurnStateOriginsForTesting();
});

async function run(
  codexTransport: string,
  body: Record<string, unknown> = {},
  clientHeaders: Record<string, string> = session,
  connectionId = "a",
  requestEndpointPath = "/v1/responses",
  signal?: AbortSignal
) {
  const result = await executor.execute({
    model,
    stream: true,
    signal,
    skipUpstreamRetry: true,
    body: { model, input, _nativeCodexPassthrough: true, ...body },
    clientHeaders,
    credentials: {
      connectionId,
      requestEndpointPath,
      providerSpecificData: { codexTransport, workspaceId: `workspace-${connectionId}` },
    },
  });
  return result instanceof Response ? result : result.response;
}

async function trace(response: Response, start: number) {
  assert.equal(response.status, 200);
  const types: string[] = [];
  let firstTokenMs: number | undefined;
  let final: { usage?: unknown; error?: { status_code?: number } } | undefined;
  let buffer = "";
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      const event = JSON.parse(line.slice(6));
      types.push(event.type);
      if (event.type === "response.output_text.delta") firstTokenMs ??= performance.now() - start;
      if (event.type === "response.completed" || event.type === "response.failed")
        final = event.response;
    }
  }
  assert.ok(final);
  return { types, firstTokenMs, final };
}

for (const transport of ["http", "websocket"]) {
  test(`${transport}: first turn, resume, single completion and usage`, async (t) => {
    for (const resume of [false, true]) {
      const start = performance.now();
      const response = await run(
        transport,
        resume ? { previous_response_id: "resp_a" } : {},
        resume ? echo : session
      );
      const { types, firstTokenMs, final } = await trace(response, start);
      assert.deepEqual(
        types,
        events.slice(0, 3).map((event) => event.type)
      );
      assert.deepEqual(final.usage, usage);
      assert.ok(firstTokenMs !== undefined && firstTokenMs >= 0);
      t.diagnostic(
        JSON.stringify({
          transport,
          resume,
          types,
          firstTokenMs,
          usage: final.usage,
          completions: types.filter((type) => type === "response.completed").length,
        })
      );
      const wire = sent.at(-1)!;
      assert.equal(wire.headers.get("session-id"), session["session-id"]);
      assert.equal(wire.headers.get("x-codex-turn-state"), resume ? "state-a" : null);
      assert.equal(wire.body.previous_response_id, resume ? "resp_a" : undefined);
      assert.equal(wire.body.type, transport === "websocket" ? "response.create" : undefined);
      assert.equal(wire.body.stream, transport === "websocket" ? undefined : true);
      if (transport === "http") assert.equal(response.headers.get("x-codex-turn-state"), "state-a");
      noteCodexTurnStateProvenance(session["session-id"], "a");
    }
    assert.equal(sent.length, 2);
    assert.ok(sent[0].body.prompt_cache_key);
    assert.equal(sent[0].body.prompt_cache_key, sent[1].body.prompt_cache_key);
  });

  test(`${transport}: Lite is local, no mirrored flags or invented thread`, async () => {
    const metadata = {
      [lite]: "true",
      ws_request_header_x_codex_beta_features: "remote_compaction_v2",
      label: "keep",
    };
    const headers = {
      "x-codex-exclude": "tools,usage.attribution",
      "x-codex-exclude-stream-fields": "delta.sequence_number",
      "x-codex-beta-features": "remote_compaction_v2",
    };
    await (
      await run(transport, { client_metadata: metadata, parallel_tool_calls: true }, headers)
    ).text();
    const wire = sent[0];
    assert.equal(wire.body.parallel_tool_calls, false);
    assert.equal(wire.headers.has("thread-id"), false);
    assert.equal(wire.headers.has("x-codex-turn-metadata"), false);
    assert.equal(wire.headers.has("x-codex-exclude"), false);
    assert.equal(wire.headers.has("x-codex-exclude-stream-fields"), false);
    // PR #25210: sanitized x-codex-beta-features is explicitly relayed for native compaction.
    assert.equal(wire.headers.get("x-codex-beta-features"), "remote_compaction_v2");
    assert.deepEqual(wire.body.client_metadata, { label: "keep" });
    assert.equal(metadata[lite], "true");
  });

  test(`${transport}: known account rotation rejects stale continuation and strips echo on full replay`, async () => {
    noteCodexTurnStateProvenance(session["session-id"], "a");
    const refused = await run(transport, { previous_response_id: "resp_a" }, echo, "b");
    assert.equal(refused.status, 400);
    assert.equal(sent.length, 0);
    await (await run(transport, {}, echo, "b")).text();
    assert.equal(sent[0].headers.get("x-codex-turn-state"), null);
    assert.equal(sent[0].headers.get("chatgpt-account-id"), "workspace-b");
  });

  test(`${transport}: cancel uses its own HTTP subpath`, async () => {
    const response = await run(transport, {}, session, "a", "/v1/responses/resp_a/cancel");
    await response.text();
    assert.equal(sent.length, 1);
    assert.match(sent[0].url, /^https:.*\/responses\/resp_a\/cancel$/);
  });

  test(`${transport}: compact uses HTTP JSON, not response.create`, async () => {
    const response = await run(
      transport,
      {
        stream: true,
        stream_options: { include_usage: true },
        include: ["reasoning.encrypted_content"],
        client_metadata: { label: "a" },
      },
      echo,
      "a",
      "/v1/responses/compact"
    );
    assert.match(sent[0].url, /^https:.*\/responses\/compact$/);
    assert.equal(sent[0].headers.get("x-codex-turn-state"), "state-a");
    for (const field of ["stream", "stream_options", "client_metadata", "include", "store"])
      assert.equal(field in sent[0].body, false, field);
    assert.deepEqual((await response.json()).usage, usage);
  });
}

test("WS 429 is terminal and retains only public usage counters", async () => {
  frames = [
    {
      type: "response.failed",
      response: {
        id: "resp_fail",
        error: { code: "usage_limit_reached", message: "usage limit reached" },
        usage: { ...usage, debug: "private" },
      },
    },
    completed,
  ];
  const { types, final } = await trace(await run("websocket"), 0);
  assert.deepEqual(types, ["response.failed"]);
  assert.equal(final.error?.status_code, 429);
  assert.deepEqual(final.usage, usage);
  assert.equal(sent.length, 1);
});

test("WS cancellation during handshake closes a late socket without sending", async () => {
  const controller = new AbortController();
  const ws = socket("wss://fixture", new Headers());
  const pending = Promise.withResolvers<typeof ws>();
  __setCodexWebSocketTransportForTesting(() => pending.promise);
  const response = await run("websocket", {}, session, "a", "/v1/responses", controller.signal);
  controller.abort();
  pending.resolve(ws);
  assert.doesNotMatch(await response.text(), /response.completed/);
  assert.equal(sent.length, 0);
  assert.equal(ws.close.mock.callCount(), 1);
});

test("missing WS falls back to HTTP and retries a rejected encrypted replay exactly once", async () => {
  __setCodexWebSocketTransportForTesting(null);
  const http = globalThis.fetch;
  globalThis.fetch = async (request, init) => {
    const response = await http(request, init);
    return sent.length === 1
      ? Response.json({ error: { code: "invalid_encrypted_content" } }, { status: 400 })
      : response;
  };
  const { types, final } = await trace(
    await run("websocket", {
      input: [{ type: "reasoning", encrypted_content: "fixture", summary: [] }, ...input],
    }),
    0
  );
  assert.equal(sent.length, 2);
  assert.ok(sent.every((wire) => wire.url.startsWith("https:")));
  assert.match(JSON.stringify(sent[0].body.input), /encrypted_content/);
  assert.doesNotMatch(JSON.stringify(sent[1].body.input), /encrypted_content/);
  assert.deepEqual(
    types,
    events.slice(0, 3).map((event) => event.type)
  );
  assert.deepEqual(final.usage, usage);
});

test("HTTP 429 preserves retry guidance and does not retry when fallback owns rotation", async () => {
  const http = globalThis.fetch;
  globalThis.fetch = async (request, init) => {
    await http(request, init);
    return Response.json(
      { error: { code: "usage_limit_reached" } },
      { status: 429, headers: { "retry-after": "13" } }
    );
  };
  const response = await run("http");
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "13");
  assert.equal(sent.length, 1);
});
