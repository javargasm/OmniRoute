import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after, afterEach } from "node:test";
import type { AstraVideoJob } from "../../open-sse/services/astraVideo/loop.ts";

const dir = mkdtempSync(join(tmpdir(), "astra-loop-"));
process.env.DATA_DIR = dir;
const { runAstraVideo } = await import("../../open-sse/services/astraVideo/loop.ts");
const { CodexExecutor } = await import("../../open-sse/executors/codex.ts");
const { createCodexVideoTransport } =
  await import("../../open-sse/executors/codex/videoTransport.ts");
const { resetDbInstance } = await import("../../src/lib/db/core.ts");
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});
after(() => {
  resetDbInstance();
  rmSync(dir, { recursive: true, force: true });
});
const model = "gpt-6.3-astra";
const initial = { start_ms: 0, end_ms: 60000, fps: "1", short_side: "256" };
const call = (args = initial, id = "call_1") => ({
  type: "function_call",
  status: "completed",
  id: `fc_${id}`,
  call_id: id,
  name: "video_view",
  arguments: JSON.stringify(args),
});
const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "secret" };
const message = {
  type: "message",
  role: "assistant",
  id: "msg_1",
  status: "completed",
  content: [{ type: "output_text", text: "Verde" }],
};
const tokens = { input_tokens: 12, output_tokens: 7 };
function terminal(output: unknown[], id = "resp_1", events: unknown[] = []) {
  const sse = [
    ...events,
    {
      type: "response.completed",
      response: { id, model, status: "completed", output, usage: tokens },
    },
  ]
    .map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`)
    .join("");
  return new Response(
    new ReadableStream({
      start(controller) {
        const bytes = new TextEncoder().encode(sse);
        for (let i = 0; i < bytes.length; i += 13) controller.enqueue(bytes.slice(i, i + 13));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } }
  );
}
function fixture(...responses: Response[]) {
  const controller = new AbortController();
  const sends: { headers: Headers; body: Record<string, unknown> }[] = [];
  const settled = new Map<string, unknown>();
  const job: AstraVideoJob = {
    prompt: "¿Color?",
    source: new Uint8Array(1),
    signal: controller.signal,
    authorize: async () => {},
    lease: {
      signal: new AbortController().signal,
      checkpoint: async () => {},
      probe: async () => ({
        duration_ms: 60000,
        width: 1280,
        height: 720,
        fps: 30,
        has_audio: false,
      }),
      read: async (windows, fps) => ({
        frames: windows.flatMap(({ start_ms, end_ms }) =>
          Array.from({ length: Math.ceil(((end_ms - start_ms) * Number(fps)) / 1000) }, (_, i) => ({
            pts_ms: start_ms + (1000 * (i + 0.5)) / Number(fps),
            image_url: "data:image/png;base64,iVBORw0KGgo=",
          }))
        ),
      }),
    },
  };
  const credentials = {
    accessToken: "token",
    connectionId: "conn",
    providerSpecificData: { workspaceId: "owner" },
    astraCatalog: {
      id: model,
      status: "available",
      efforts: ["low", "medium", "high", "xhigh"],
      fast: false,
      revalidate: async () => "available",
    },
  };
  globalThis.fetch = async (_url, init) => {
    assert.equal(init.redirect, "error");
    assert.ok(init.body instanceof Uint8Array);
    sends.push({
      headers: new Headers(init.headers),
      body: JSON.parse(new TextDecoder().decode(init.body)),
    });
    return responses.shift() ?? new Response(null, { status: 500 });
  };
  const ctx = {
    transport: createCodexVideoTransport(new CodexExecutor()),
    job,
    credentials,
    model,
    connectionId: "conn",
    current: () => true,
    settle(id: string, usage: unknown) {
      assert.ok(!settled.has(id));
      settled.set(id, usage);
    },
  };
  return { ctx, sends, settled, controller, run: () => runAstraVideo(ctx) };
}
test("forces sparse overview, refines, preserves encrypted replay and sums usage once", async () => {
  const action = call();
  const more = call({ ...initial, start_ms: 5000, end_ms: 6000, fps: "2" }, "call_2");
  const f = fixture(
    terminal([reasoning, action], "resp_1", [
      {
        type: "response.function_call_arguments.delta",
        item_id: action.id,
        delta: action.arguments,
      },
    ]),
    terminal([more], "resp_2"),
    terminal(
      [message],
      "resp_3",
      ["Ver", "de"].map((delta) => ({
        type: "response.output_text.delta",
        item_id: "msg_1",
        delta,
      }))
    )
  );
  f.ctx.job.prompt = "No necesito cada fotograma";
  const answer = await f.run();
  assert.deepEqual(answer.usage, { input_tokens: 36, output_tokens: 21 });
  assert.deepEqual(answer.deltas, ["Ver", "de"]);
  assert.deepEqual(answer.omniroute_video.gaps_ms, [
    [2000, 5000],
    [6000, 29000],
    [31000, 58000],
  ]);
  assert.deepEqual(
    answer.omniroute_video.pts_ms,
    [500, 1500, 29500, 30500, 58500, 59500, 5250, 5750]
  );
  assert.equal(f.settled.size, 3);
  const [first, second] = f.sends;
  assert.deepEqual(first.body.tool_choice, { type: "function", name: "video_view" });
  assert.equal(second.body.tool_choice, "auto");
  assert.equal(first.headers.get("session_id"), second.body.prompt_cache_key);
  assert.deepEqual((second.body.input as unknown[]).slice(1, 3), [reasoning, action]);
});
test("injected transport cannot publish an undebited turn", async () => {
  const f = fixture();
  f.ctx.transport = async () => terminal([call()]);
  await assert.rejects(f.run(), { status: 502 });
  assert.equal(f.sends.length, 0);
  assert.equal(f.settled.size, 0);
});
test("applies validated effort and service tier to every adaptive send", async () => {
  const f = fixture(terminal([call()]), terminal([message], "resp_2"));
  f.ctx.credentials.astraCatalog.fast = true;
  f.ctx.job.options = { reasoning: { effort: "high" }, service_tier: "priority" };
  await f.run();
  assert.equal(f.sends.length, 2);
  for (const { body } of f.sends) {
    assert.equal((body.reasoning as { effort: string }).effort, "high");
    assert.equal(body.service_tier, "priority");
  }
});
test("catalog refuses unsupported tier before debit or fetch", async () => {
  const f = fixture();
  f.ctx.job.options = { service_tier: "priority" };
  await assert.rejects(f.run(), { status: 400 });
  assert.equal(f.sends.length, 0);
  assert.equal(f.settled.size, 0);
});
test("shared OAuth account does not share sessions or history", async () => {
  const f = fixture(terminal([message]), terminal([message]));
  for (let i = 0; i < 2; i++) await assert.rejects(f.run(), { status: 422 });
  assert.notEqual(f.sends[0].body.prompt_cache_key, f.sends[1].body.prompt_cache_key);
});
test("consent, audio, malformed interval and drift stop before dispatch", async () => {
  const f = fixture();
  f.ctx.job.authorize = async () => {
    throw Object.assign(new Error(), { status: 403 });
  };
  await assert.rejects(f.run(), { status: 403 });
  f.ctx.job.authorize = async () => {};
  const probe = f.ctx.job.lease.probe;
  f.ctx.job.lease.probe = async (bytes) => ({ ...(await probe(bytes)), has_audio: true });
  await assert.rejects(f.run(), { status: 403 });
  f.ctx.job.lease.probe = probe;
  f.ctx.job.interval = { start_ms: 1, end_ms: 0 };
  await assert.rejects(f.run(), { status: 400 });
  delete f.ctx.job.interval;
  f.ctx.credentials.astraCatalog.revalidate = async () => {
    f.ctx.credentials.providerSpecificData.workspaceId = "other";
    return "available";
  };
  await assert.rejects(f.run(), { status: 403 });
  assert.equal(f.sends.length, 0);
});
test("429, redirect and rejected replay have one physical attempt with unknown usage", async () => {
  for (const status of [429, 302, 400]) {
    const f = fixture(new Response("private", { status }));
    await assert.rejects(f.run(), { status: status === 302 ? 502 : status });
    assert.equal(f.sends.length, 1);
    assert.deepEqual([...f.settled.values()], [null]);
  }
});
test("tampered transformed media fails before second fetch", async (t) => {
  const f = fixture(terminal([call()]), terminal([message], "resp_2"));
  const originalTransform = CodexExecutor.prototype.transformRequest;
  t.mock.method(
    CodexExecutor.prototype,
    "transformRequest",
    function (
      this: InstanceType<typeof CodexExecutor>,
      ...args: Parameters<typeof originalTransform>
    ) {
      const wire = originalTransform.apply(this, args);
      if (Array.isArray(wire.input) && wire.input.length > 1) wire.input.pop();
      return wire;
    }
  );
  await assert.rejects(f.run(), { status: 502 });
  assert.equal(f.sends.length, 1);
  assert.equal(f.settled.size, 1);
});
test("cancellation after billing prevents publication without double charging", async () => {
  const f = fixture(terminal([call()]), terminal([message], "resp_2"));
  const settle = f.ctx.settle;
  f.ctx.settle = (id, usage) => {
    settle(id, usage);
    if (f.settled.size === 2) f.controller.abort();
  };
  await assert.rejects(f.run(), { name: "AbortError" });
  assert.deepEqual([...f.settled.values()], [tokens, tokens]);
});
test("mixed output, repeated reads and missing bins fail closed", async () => {
  for (const outputs of [[[call(), message]], [[call()], [call(initial, "new")]]]) {
    const f = fixture(...outputs.map((out, i) => terminal(out, `resp_${i}`)));
    await assert.rejects(f.run(), { status: 502 });
    assert.equal(f.sends.length, outputs.length);
  }
  const f = fixture(terminal([call()]));
  f.ctx.job.lease.read = async () => ({ frames: [] });
  await assert.rejects(f.run(), { status: 422 });
  assert.equal(f.sends.length, 1);
});

test("worker revocation preserves the validated reason and prevents further sends", async () => {
  for (const status of [403, 413, 422, 504, 599]) {
    const f = fixture(terminal([call()]));
    const lease = new AbortController();
    f.ctx.job.lease.signal = lease.signal;
    f.ctx.job.lease.read = async () => {
      lease.abort({ status });
      throw new Error("private");
    };
    await assert.rejects(f.run(), { status: status === 599 ? 503 : status });
    assert.equal(f.sends.length, 1);
    assert.equal(f.settled.size, 1);
  }
});
test("fifth send can answer but cannot request a fifth decode", async () => {
  const turns = [
    initial,
    ...[1, 2, 3, 4].map((n) => ({ ...initial, start_ms: n * 1000, end_ms: (n + 1) * 1000 })),
  ];
  const f = fixture(
    ...turns.map((args, index) => terminal([call(args, `call_${index}`)], `resp_${index}`))
  );
  await assert.rejects(f.run(), { status: 422 });
  assert.equal(f.sends.length, 5);
  assert.equal(f.settled.size, 5);
});
test("refinement over 32 frames never reaches decoder; malformed SSE cannot publish", async () => {
  const f = fixture(
    terminal([call()]),
    terminal([call({ ...initial, fps: "2" }, "call_2")], "resp_2")
  );
  await assert.rejects(f.run(), { status: 422 });
  assert.equal(f.sends.length, 2);
  const mismatch = fixture(
    terminal([call()]),
    terminal([message], "resp_2", [
      { type: "response.output_text.delta", item_id: "msg_1", delta: "different" },
    ])
  );
  await assert.rejects(mismatch.run(), { status: 502 });
  assert.equal(mismatch.settled.size, 2);
});

const doneItem = (output_index: number, item: unknown) => ({
  type: "response.output_item.done",
  output_index,
  item,
});
test("store:false reconstructs completed calls and text by index, never arrival order", async () => {
  const action = call();
  const f = fixture(
    terminal([], "resp_1", [
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { ...action, arguments: "", status: "in_progress" },
      },
      ...[action.arguments.slice(0, 5), action.arguments.slice(5)].map((delta) => ({
        type: "response.function_call_arguments.delta",
        output_index: 1,
        item_id: action.id,
        delta,
      })),
      {
        type: "response.function_call_arguments.done",
        output_index: 1,
        item_id: action.id,
        arguments: action.arguments,
      },
      doneItem(1, action),
      doneItem(0, reasoning),
    ]),
    terminal([], "resp_2", [
      ...["Ver", "de"].map((delta) => ({
        type: "response.output_text.delta",
        output_index: 0,
        item_id: message.id,
        delta,
      })),
      { type: "response.output_text.done", output_index: 0, item_id: message.id, text: "Verde" },
      doneItem(0, message),
    ])
  );
  const result = await f.run();
  assert.equal(result.text, "Verde");
  assert.deepEqual(result.deltas, ["Ver", "de"]);
  assert.deepEqual((f.sends[1].body.input as unknown[]).slice(1, 3), [reasoning, action]);
  assert.equal(f.settled.size, 2);
});
const multipart = {
  ...message,
  phase: "final_answer",
  content: ["Ver", "de"].map((text) => ({ type: "output_text", text })),
};
const textDelta = (content_index: number, delta: string) => ({
  type: "response.output_text.delta",
  item_id: message.id,
  output_index: 0,
  content_index,
  delta,
});
const textDone = (content_index: number, text: string) => ({
  type: "response.output_text.done",
  item_id: message.id,
  output_index: 0,
  content_index,
  text,
});
test("final_answer streams consecutive text parts once and verifies each snapshot", async () => {
  const events = [
    { type: "response.created", response: { id: "resp_2", model, status: "in_progress" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...multipart, status: "in_progress", content: [] },
    },
    textDelta(0, "V"),
    textDelta(0, "er"),
    textDone(0, "Ver"),
    textDelta(1, "de"),
    textDone(1, "de"),
    doneItem(0, multipart),
  ];
  const f = fixture(terminal([call()]), terminal([multipart], "resp_2", events));
  const observed: string[] = [];
  f.ctx.job.onText = async (text, _, authorize) => {
    await authorize();
    observed.push(text);
  };
  const result = await f.run();
  assert.equal(result.text, "Verde");
  assert.deepEqual(observed, ["V", "er", "de"]);
  assert.deepEqual(result.deltas, observed);
});
test("store:false handles consecutive deltas and done-only parts without duplication", async () => {
  for (const parts of [
    [textDelta(0, "Ver"), textDelta(1, "de")],
    [textDone(0, "Ver"), textDone(1, "de")],
  ]) {
    const f = fixture(
      terminal([call()]),
      terminal([], "resp_2", [...parts, doneItem(0, multipart)])
    );
    const result = await f.run();
    assert.equal(result.text, "Verde");
    assert.deepEqual(result.deltas, ["Ver", "de"]);
  }
});
test("rejects mixed, sparse, reordered and contradictory text parts even with equal totals", async () => {
  const first = textDelta(0, "Ver");
  const second = textDelta(1, "de");
  for (const events of [
    [textDelta(1, "Verde")],
    [first, textDelta(2, "de")],
    [first, second, textDelta(0, "")],
    [first, textDone(0, "Ver"), textDone(0, "Ver"), second],
    [first, textDone(0, "Ve"), second],
    [first, second, textDone(1, "e")],
    [textDelta(0, "Ve"), textDelta(1, "rde")],
    [textDelta(0, "Verde")],
    [{ ...first, content_index: undefined }, second],
    [first, { ...second, item_id: "msg_other" }],
    [first, { ...second, output_index: 1 }],
    [first, { ...second, type: "response.function_call_arguments.delta" }],
  ]) {
    const f = fixture(terminal([call()]), terminal([multipart], "resp_2", events));
    await assert.rejects(f.run(), { status: 502 });
    assert.equal(f.sends.length, 2);
  }
});
test("store:false rejects sparse, conflicting or incomplete item snapshots and mixed fragments", async () => {
  const action = call();
  const done = doneItem(0, action);
  for (const events of [
    [doneItem(1, action)],
    [done, done],
    [done, doneItem(1, action)],
    [doneItem(0, { ...action, status: "in_progress" })],
    [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...action, call_id: "other" },
      },
      done,
    ],
    [
      { type: "response.output_item.added", output_index: 0, item: { ...action, id: "fc_other" } },
      done,
    ],
    [{ type: "response.output_item.added", output_index: 1, item: message }, done],
    [{ type: "response.output_text.delta", item_id: action.id, delta: action.arguments }, done],
    [{ type: "response.function_call_arguments.done", item_id: action.id, arguments: "{}" }, done],
    [
      {
        type: "response.function_call_arguments.delta",
        item_id: action.id,
        output_index: 1,
        delta: action.arguments,
      },
      done,
    ],
    [{ type: "response.created", response: { id: "resp_other" } }, done],
  ]) {
    const f = fixture(terminal([], "resp_1", events));
    await assert.rejects(f.run(), { status: 502 });
    assert.equal(f.sends.length, 1);
  }
  for (const snapshot of [
    [{ ...action, arguments: "{}" }],
    [{ ...action, id: "fc_other" }],
    [reasoning],
  ]) {
    const f = fixture(terminal(snapshot, "resp_1", [done]));
    await assert.rejects(f.run(), { status: 502 });
    assert.equal(f.sends.length, 1);
  }
  const f = fixture(
    terminal([action]),
    terminal([], "resp_2", [
      { type: "response.output_text.done", item_id: message.id, text: "other" },
      doneItem(0, message),
    ])
  );
  await assert.rejects(f.run(), { status: 502 });
  assert.equal(f.sends.length, 2);
});
test("response.failed retains only known auth/throttle statuses, accounts usage and never retries", async () => {
  for (const [error, status] of [
    [{ code: "invalid_api_key" }, 401],
    [{ type: "authentication_error" }, 401],
    [{ code: "permission_denied" }, 403],
    [{ type: "permission_error" }, 403],
    [{ code: "rate_limit_exceeded" }, 429],
    [{ code: "usage_limit_reached" }, 429],
    [{ type: "insufficient_quota" }, 429],
    [{ code: "unknown" }, 502],
  ] as const) {
    const event = {
      type: "response.failed",
      response: {
        id: "resp_1",
        status: "failed",
        error: { ...error, message: "private" },
        usage: tokens,
      },
    };
    const f = fixture(
      new Response(`data: ${JSON.stringify(event)}\n\n`, {
        headers: { "content-type": "text/event-stream", "Retry-After": "42" },
      })
    );
    await assert.rejects(f.run(), {
      status,
      retryAfterMs: status === 429 ? 42000 : null,
      message: "Astra video request failed.",
    });
    assert.equal(f.sends.length, 1);
    assert.deepEqual([...f.settled.values()], [tokens]);
  }
});
test("HTTP 429 only relays bounded Retry-After values", async () => {
  for (const raw of ["12", "0", "-1", "1e3", "private", "1, 2", "123456789"]) {
    const f = fixture(new Response(null, { status: 429, headers: { "Retry-After": raw } }));
    await assert.rejects(f.run(), { status: 429, retryAfterMs: raw === "12" ? 12000 : null });
    assert.equal(f.sends.length, 1);
  }
});

test("headerless Codex SSE preserves split fields, comments, UTF-8 and replay", async () => {
  const first = terminal([call()]);
  first.headers.delete("content-type");
  const final = await terminal(
    [{ ...message, content: [{ type: "output_text", text: "Azul 🟦" }] }],
    "resp_2"
  ).text();
  const bytes = new TextEncoder().encode(
    `\uFEFF: ping\r\n\r\nevent: response.completed\r\n${final}`
  );
  const last = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    })
  );
  const f = fixture(first, last);
  const result = await f.run();
  assert.equal(result.text, "Azul 🟦");
  assert.equal(f.sends.length, 2);
  assert.deepEqual(result.usage, { input_tokens: 24, output_tokens: 14 });
});

test("Astra never promotes an untrusted body or a partial event to a video turn", async () => {
  const valid = await terminal([call()]).text();
  for (const [body, type] of [
    ["<html>error</html>\n\n" + valid, ""],
    ["{}\n\n" + valid, ""],
    [" ".repeat(4096) + "\n\n" + valid, ""],
    [valid.trimEnd(), ""],
    [valid, "text/html"],
    [valid, "application/not-text/event-stream"],
    [JSON.stringify({ response: { status: "completed" } }), "application/json"],
  ]) {
    const f = fixture(
      new Response(new TextEncoder().encode(body), {
        headers: type ? { "content-type": type } : {},
      }),
      terminal([message], "resp_2")
    );
    await assert.rejects(f.run(), { status: 502 });
    assert.equal(f.sends.length, 1);
  }
});

test("JSON errors with HTTP 200 use the sanitized provider status without leaking the body", async () => {
  for (const type of ["application/json; charset=utf-8", ""]) {
    const headers = new Headers({ "Retry-After": "17" });
    if (type) headers.set("Content-Type", type);
    const f = fixture(
      new Response(
        new TextEncoder().encode(
          JSON.stringify({ error: { code: "rate_limit_exceeded", message: "private" } })
        ),
        { headers }
      )
    );
    await assert.rejects(f.run(), {
      status: 429,
      retryAfterMs: 17000,
      message: "Astra video request failed.",
    });
    assert.equal(f.sends.length, 1);
  }
});

function wavWindow({ start_ms, end_ms }: { start_ms: number; end_ms: number }) {
  const bytes = (end_ms - start_ms) * 32;
  const wav = Buffer.alloc(44 + bytes);
  wav.write("RIFF");
  wav.writeUInt32LE(36 + bytes, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(bytes, 40);
  return { start_ms, end_ms, audio_url: `data:audio/wav;base64,${wav.toString("base64")}` };
}
function withSound(...responses: Response[]) {
  const f = fixture(...responses);
  const { lease } = f.ctx.job;
  const { probe, read } = lease;
  f.ctx.job.audioAllowed = true;
  Object.assign(f.ctx.credentials.astraCatalog, { supportsAudio: true });
  lease.probe = async (b) => ({ ...(await probe(b)), has_audio: true });
  lease.read = async (windows, rate, side) => ({
    ...(await read(windows, rate, side)),
    audio: windows.map(wavWindow),
  });
  return f;
}

test("soundtrack replay pairs every sparse window with its own WAV and exact timestamp", async () => {
  const f = withSound(terminal([call()]), terminal([message], "resp_2"));
  const answer = await f.run();
  assert.deepEqual(answer.omniroute_video.audio_windows_ms, [
    [0, 2000],
    [29000, 31000],
    [58000, 60000],
  ]);
  const items = f.sends[1].body.input as {
    output: { type: string; text?: string; audio_url?: string }[];
  }[];
  const output = items.at(-1)!.output;
  for (const [i, start] of [0, 29000, 58000].entries()) {
    assert.equal(output[i * 6 + 4].text, `Audio [${start}, ${start + 2000}) ms`);
    assert.equal(output[i * 6 + 5].type, "input_audio");
    assert.equal(
      output[i * 6 + 5].audio_url,
      wavWindow({ start_ms: start, end_ms: start + 2000 }).audio_url
    );
  }
  assert.doesNotMatch(JSON.stringify(answer), /data:audio/);
});

test("a missing grant or missing account capability rejects a soundtrack before inference", async () => {
  const f = withSound();
  f.ctx.job.audioAllowed = false;
  await assert.rejects(f.run(), { status: 403 });
  f.ctx.job.audioAllowed = true;
  Object.assign(f.ctx.credentials.astraCatalog, { supportsAudio: false });
  await assert.rejects(f.run(), { status: 422 });
  assert.equal(f.sends.length, 0);
});

test("missing, malformed or shifted audio never reaches a continuation", async () => {
  for (const mode of ["missing", "invalid", "shifted", "extra"]) {
    const f = withSound(terminal([call()]), terminal([message], "resp_2"));
    const { lease } = f.ctx.job;
    const read = lease.read;
    lease.read = async (...args) => {
      const result = await read(...args);
      const audio = result.audio!;
      if (mode === "missing") audio.pop();
      if (mode === "invalid") audio[0].audio_url = "data:audio/wav;base64,UklGRg==";
      if (mode === "shifted") audio[0].start_ms++;
      if (mode === "extra") audio.push(audio[0]);
      return result;
    };
    await assert.rejects(f.run(), { status: 422 });
    assert.equal(f.sends.length, 1);
  }
});

test("overlapping audio counts against 60 seconds before decoding a refinement", async () => {
  const first = { ...initial, end_ms: 24000 };
  const f = withSound(
    terminal([call(first)]),
    terminal([call({ ...first, end_ms: 23000 }, "call_2")], "resp_2"),
    terminal([call({ ...first, end_ms: 14000 }, "call_3")], "resp_3")
  );
  f.ctx.job.interval = { start_ms: 0, end_ms: 24000 };
  const read = f.ctx.job.lease.read;
  let reads = 0;
  f.ctx.job.lease.read = async (...args) => {
    reads++;
    return read(...args);
  };
  await assert.rejects(f.run(), { status: 422 });
  assert.equal(reads, 2);
  assert.equal(f.sends.length, 3);
});

test("only a bound final answer after the sampled replay can stream", async () => {
  const events = (phase: string | undefined, id: string) => [
    { type: "response.created", response: { id, model, status: "in_progress" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...message, phase, status: "in_progress", content: [] },
    },
    {
      type: "response.output_text.delta",
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      delta: "Verde",
    },
  ];
  const final = { ...message, phase: "final_answer" };
  for (const mode of ["premature", "repeated-id", "commentary", "missing-phase", "valid"]) {
    const id = mode === "repeated-id" ? "resp_1" : "resp_2";
    const phase =
      mode === "commentary" ? "commentary" : mode === "missing-phase" ? undefined : "final_answer";
    const answer = terminal([{ ...final, phase }], id, events(phase, id));
    const f = mode === "premature" ? fixture(answer) : fixture(terminal([call()]), answer);
    const observed: string[] = [];
    f.ctx.job.onText = async (text, _, authorize) => {
      await authorize();
      observed.push(text);
    };
    if (mode === "missing-phase" || mode === "valid") assert.equal((await f.run()).text, "Verde");
    else await assert.rejects(f.run());
    assert.deepEqual(observed, mode === "valid" ? ["Verde"] : [], mode);
  }
});

for (const [duration, count] of [
  [60_001, 4],
  [120_000, 5],
  [300_000, 8],
]) {
  test(`adaptive overview for ${duration} ms preserves late audio and exact uncovered spans`, async () => {
    const overview = { ...initial, end_ms: duration };
    const detail = { ...initial, start_ms: duration - 8000, end_ms: duration - 7000, fps: "8" };
    const f = withSound(
      terminal([call(overview)]),
      terminal([call(detail, "late")], "resp_2"),
      terminal([message], "resp_3")
    );
    const probe = f.ctx.job.lease.probe;
    f.ctx.job.lease.probe = async (bytes) => ({ ...(await probe(bytes)), duration_ms: duration });
    const answer = await f.run();
    const { windows_ms, audio_windows_ms, pts_ms, gaps_ms } = answer.omniroute_video;
    assert.equal(windows_ms.length, count + 1);
    assert.deepEqual(windows_ms[0], [0, 2000]);
    assert.deepEqual(windows_ms[count - 1], [duration - 2000, duration]);
    assert.deepEqual(windows_ms[count], [detail.start_ms, detail.end_ms]);
    assert.deepEqual(windows_ms, audio_windows_ms);
    assert.equal(pts_ms.length, count * 2 + 8);
    assert.equal(gaps_ms.length, count);
    assert.equal(
      gaps_ms.reduce((sum, [a, b]) => sum + b - a, 0),
      duration - count * 2000 - 1000
    );
    assert.ok(
      String(f.sends[1].body.instructions).includes(JSON.stringify(windows_ms.slice(0, count)))
    );
    assert.equal(f.settled.size, 3);
  });
}
test("a targeted late window stays on the source clock, with no overview outside it", async () => {
  const target = { start_ms: 255_000, end_ms: 259_000 };
  const f = withSound(terminal([call({ ...initial, ...target })]), terminal([message], "resp_2"));
  const probe = f.ctx.job.lease.probe;
  f.ctx.job.lease.probe = async (bytes) => ({ ...(await probe(bytes)), duration_ms: 300000 });
  f.ctx.job.interval = target;
  const { omniroute_video: v } = await f.run();
  assert.deepEqual(v.windows_ms, [[255000, 259000]]);
  assert.deepEqual(v.audio_windows_ms, v.windows_ms);
  assert.deepEqual(v.pts_ms, [255500, 256500, 257500, 258500]);
  assert.deepEqual(v.gaps_ms, []);
});
