import test from "node:test";
import assert from "node:assert/strict";
import { runEmptyTurnRetryLoop } from "../../open-sse/handlers/chatCore/emptyTurnRetryLoop.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";

test("runEmptyTurnRetryLoop early-pass works across openai, claude, and openai-responses client formats", async () => {
  const encoder = new TextEncoder();
  for (const clientResponseFormat of [
    FORMATS.OPENAI,
    FORMATS.CLAUDE,
    FORMATS.OPENAI_RESPONSES,
  ] as const) {
    let releaseTail!: () => void;
    const tailGate = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });
    const upstreamStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              candidates: [{ content: { parts: [{ text: "thinking...", thought: true }] } }],
            })}\n\n`
          )
        );
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              candidates: [{ content: { parts: [{ text: "FirstToken " }] } }],
            })}\n\n`
          )
        );
        await tailGate;
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              candidates: [
                { content: { parts: [{ text: "TailAfterPause" }] }, finishReason: "STOP" },
              ],
            })}\n\ndata: [DONE]\n\n`
          )
        );
        controller.close();
      },
    });
    const logs: Array<{ level: string; tag: string; line: string }> = [];
    let retries = 0;
    const result = await Promise.race([
      runEmptyTurnRetryLoop({
        providerResponse: new Response(upstreamStream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
        credentials: { connectionId: "conn-1" },
        provider: "antigravity",
        currentModel: "gemini-2.5-pro",
        model: "gemini-2.5-pro",
        targetFormat: FORMATS.ANTIGRAVITY,
        clientResponseFormat,
        isAborted: () => false,
        timeoutMs: 2000,
        maxTimeoutMs: 5000,
        maxRetries: 1,
        translatedBody: {},
        finalBody: {},
        providerUrl: "https://example.test",
        providerHeaders: {},
        correlationId: "corr-1",
        traceId: "trace-1",
        log: {
          info: (tag: string, line: string) => logs.push({ level: "info", tag, line }),
          warn: (tag: string, line: string) => logs.push({ level: "warn", tag, line }),
        },
        getProviderCredentials: async () => ({ connectionId: "conn-2" }),
        executeProviderRequest: async () => {
          retries += 1;
          return { response: new Response("", { status: 500 }) };
        },
        noteOutcome: () => {},
        logTargetRequest: () => {},
        captureBody: (b: unknown) => b,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`early-pass timed out for ${clientResponseFormat}`)),
          1000
        )
      ),
    ]);
    releaseTail();
    assert.equal(result.adopted, false, `${clientResponseFormat}: early-pass must not retry`);
    assert.equal(retries, 0, `${clientResponseFormat}: zero retries on early-pass`);
    assert.ok(
      logs.some(
        (entry) =>
          entry.tag === "FLUSH_EMPTY_RETRY" &&
          entry.line.includes("verdict=pass") &&
          entry.line.includes("turn already carries usable content")
      ),
      `${clientResponseFormat}: expected early-pass verdict log`
    );
    await result.providerResponse.body?.cancel().catch(() => {});
  }
});

test("runEmptyTurnRetryLoop retries thought-only empty 200 turn (openai) and zero-chunk empty 200 turn (claude)", async () => {
  const thoughtOnly =
    `data: ${JSON.stringify({
      candidates: [{ content: { parts: [{ text: "only thinking", thought: true }] } }],
    })}\n\n` +
    `data: ${JSON.stringify({
      candidates: [{ finishReason: "STOP" }],
    })}\n\ndata: [DONE]\n\n`;
  const zeroChunk =
    `data: ${JSON.stringify({ candidates: [] })}\n\n` +
    `data: ${JSON.stringify({ candidates: [] })}\n\ndata: [DONE]\n\n`;
  const validReply = `data: ${JSON.stringify({
    candidates: [{ content: { parts: [{ text: "recovered-answer" }] }, finishReason: "STOP" }],
  })}\n\ndata: [DONE]\n\n`;

  const cases = [
    { clientResponseFormat: FORMATS.OPENAI, emptyBody: thoughtOnly },
    { clientResponseFormat: FORMATS.CLAUDE, emptyBody: zeroChunk },
  ] as const;

  for (const { clientResponseFormat, emptyBody } of cases) {
    let retries = 0;
    const result = await runEmptyTurnRetryLoop({
      providerResponse: new Response(emptyBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
      credentials: { connectionId: "conn-1" },
      provider: "antigravity",
      currentModel: "gemini-2.5-pro",
      model: "gemini-2.5-pro",
      targetFormat: FORMATS.ANTIGRAVITY,
      clientResponseFormat,
      isAborted: () => false,
      timeoutMs: 0,
      maxTimeoutMs: 0,
      maxRetries: 1,
      translatedBody: {},
      finalBody: {},
      providerUrl: "https://example.test",
      providerHeaders: {},
      correlationId: "corr-2",
      traceId: "trace-2",
      log: null,
      getProviderCredentials: async () => ({ connectionId: "conn-2" }),
      executeProviderRequest: async () => {
        retries += 1;
        return {
          response: new Response(validReply, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
        };
      },
      noteOutcome: () => {},
      logTargetRequest: () => {},
      captureBody: (b: unknown) => b,
    });
    assert.equal(retries, 1, `${clientResponseFormat}: expected 1 retry`);
    assert.equal(result.adopted, true, `${clientResponseFormat}: expected adopted retry`);
    const text = await result.providerResponse.text();
    assert.match(text, /recovered-answer/);
  }
});

test("runEmptyTurnRetryLoop waits on split draft block across Antigravity SSE frames and retries draft-only turn", async () => {
  const encoder = new TextEncoder();
  const splitCases = [
    ["<summary>draft", "</summary>"],
    ["<sum", "mary>draft", "</summary>"],
  ];
  const validReply = `data: ${JSON.stringify({
    candidates: [
      { content: { parts: [{ text: "recovered-after-split-draft" }] }, finishReason: "STOP" },
    ],
  })}\n\ndata: [DONE]\n\n`;

  for (const parts of splitCases) {
    const splitDraftStream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < parts.length; i++) {
          const isLast = i === parts.length - 1;
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                candidates: [
                  {
                    content: { parts: [{ text: parts[i] }] },
                    ...(isLast ? { finishReason: "STOP" } : {}),
                  },
                ],
              })}\n\n${isLast ? "data: [DONE]\n\n" : ""}`
            )
          );
        }
        controller.close();
      },
    });

    let retries = 0;
    const result = await runEmptyTurnRetryLoop({
      providerResponse: new Response(splitDraftStream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
      credentials: { connectionId: "conn-1" },
      provider: "antigravity",
      currentModel: "gemini-2.5-pro",
      model: "gemini-2.5-pro",
      targetFormat: FORMATS.ANTIGRAVITY,
      clientResponseFormat: FORMATS.OPENAI,
      isAborted: () => false,
      timeoutMs: 2000,
      maxTimeoutMs: 5000,
      maxRetries: 1,
      translatedBody: {},
      finalBody: {},
      providerUrl: "https://example.test",
      providerHeaders: {},
      correlationId: "corr-split-draft",
      traceId: "trace-split-draft",
      log: null,
      getProviderCredentials: async () => ({ connectionId: "conn-2" }),
      executeProviderRequest: async () => {
        retries += 1;
        return {
          response: new Response(validReply, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
        };
      },
      noteOutcome: () => {},
      logTargetRequest: () => {},
      captureBody: (b: unknown) => b,
    });

    assert.equal(
      retries,
      1,
      `split draft-only turn (${parts.join("|")}) must not early-pass and must retry`
    );
    assert.equal(result.adopted, true, "expected retry response to be adopted");
    const text = await result.providerResponse.text();
    assert.match(text, /recovered-after-split-draft/);
  }
});

test("runEmptyTurnRetryLoop retains EOF pass for unclosed draft tag when stream ends", async () => {
  const encoder = new TextEncoder();
  const unclosedStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            candidates: [
              { content: { parts: [{ text: "<summary>unclosed" }] }, finishReason: "STOP" },
            ],
          })}\n\ndata: [DONE]\n\n`
        )
      );
      controller.close();
    },
  });

  let retries = 0;
  const result = await runEmptyTurnRetryLoop({
    providerResponse: new Response(unclosedStream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    }),
    credentials: { connectionId: "conn-1" },
    provider: "antigravity",
    currentModel: "gemini-2.5-pro",
    model: "gemini-2.5-pro",
    targetFormat: FORMATS.ANTIGRAVITY,
    clientResponseFormat: FORMATS.OPENAI,
    isAborted: () => false,
    timeoutMs: 2000,
    maxTimeoutMs: 5000,
    maxRetries: 1,
    translatedBody: {},
    finalBody: {},
    providerUrl: "https://example.test",
    providerHeaders: {},
    correlationId: "corr-unclosed-draft",
    traceId: "trace-unclosed-draft",
    log: null,
    getProviderCredentials: async () => ({ connectionId: "conn-2" }),
    executeProviderRequest: async () => {
      retries += 1;
      return { response: new Response("", { status: 500 }) };
    },
    noteOutcome: () => {},
    logTargetRequest: () => {},
    captureBody: (b: unknown) => b,
  });

  assert.equal(retries, 0, "unclosed draft tag at EOF retains existing EOF pass classification");
  assert.equal(result.adopted, false);
  await result.providerResponse.body?.cancel().catch(() => {});
});

// --- Fork v3.8.55 + Hybrid Responses passthrough & Claude early-pass tests ---
import { initTranslators as initForkTranslators } from "../../open-sse/translator/index.ts";
initForkTranslators();

function claudeEvent(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function respOf(chunks: string[], counter: { reads: number }): Response {
  const enc = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      counter.reads += 1;
      if (index < chunks.length) {
        controller.enqueue(enc.encode(chunks[index++]));
        return;
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function baseDeps(response: Response, overrides: Record<string, unknown> = {}) {
  const logs: Array<{ tag: string; line: string }> = [];
  return {
    logs,
    deps: {
      providerResponse: response,
      credentials: { connectionId: "conn-1" },
      provider: "claude",
      currentModel: "claude-opus-5-5",
      model: "claude-opus-5-5",
      targetFormat: FORMATS.CLAUDE,
      clientResponseFormat: FORMATS.OPENAI,
      isAborted: () => false,
      timeoutMs: 1000,
      maxTimeoutMs: 2000,
      maxRetries: 1,
      translatedBody: {},
      finalBody: {},
      providerUrl: "https://api.anthropic.com/v1/messages",
      providerHeaders: {},
      correlationId: "corr-early-pass",
      traceId: "trace-early-pass",
      log: {
        info: (tag: string, line: string) => logs.push({ tag, line }),
        warn: (tag: string, line: string) => logs.push({ tag, line }),
        debug: (tag: string, line: string) => logs.push({ tag, line }),
      },
      getProviderCredentials: async () => ({ connectionId: "conn-2" }),
      executeProviderRequest: async () => {
        throw new Error("unexpected retry");
      },
      noteOutcome: () => {},
      logTargetRequest: () => {},
      captureBody: (body: unknown) => body,
      ...overrides,
    },
  };
}

test("runEmptyTurnRetryLoop early-passes Claude text_delta without draining tail", async () => {
  const tail = Array.from({ length: 20 }, (_, i) =>
    claudeEvent("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: `chunk-${i}-${"x".repeat(200)}` },
    })
  );
  const chunks = [
    claudeEvent("message_start", {
      type: "message_start",
      message: { id: "msg_1", role: "assistant", content: [], model: "claude-opus-5-5" },
    }),
    claudeEvent("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }),
    claudeEvent("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Hello" },
    }),
    ...tail,
    claudeEvent("message_stop", { type: "message_stop" }),
  ];
  const counter = { reads: 0 };
  const { deps, logs } = baseDeps(respOf(chunks, counter));

  await runEmptyTurnRetryLoop(deps);

  assert.ok(
    counter.reads < chunks.length,
    `expected early stop (${counter.reads}/${chunks.length})`
  );
  assert.ok(
    logs.some(
      (entry) =>
        entry.tag === "FLUSH_EMPTY_RETRY" &&
        entry.line.includes("verdict=pass idle=no") &&
        entry.line.includes("turn already carries usable content")
    ),
    `expected early-pass verdict log, got: ${JSON.stringify(logs)}`
  );
});

test("runEmptyTurnRetryLoop early-passes Claude tool_use block without draining tail", async () => {
  const tail = Array.from({ length: 20 }, (_, i) =>
    claudeEvent("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: `"k${i}":"${"y".repeat(200)}",` },
    })
  );
  const chunks = [
    claudeEvent("message_start", {
      type: "message_start",
      message: { id: "msg_2", role: "assistant", content: [], model: "claude-opus-5-5" },
    }),
    claudeEvent("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} },
    }),
    ...tail,
    claudeEvent("message_stop", { type: "message_stop" }),
  ];
  const counter = { reads: 0 };
  const { deps, logs } = baseDeps(respOf(chunks, counter));

  await runEmptyTurnRetryLoop(deps);

  assert.ok(
    counter.reads < chunks.length,
    `expected early stop (${counter.reads}/${chunks.length})`
  );
  assert.ok(
    logs.some(
      (entry) =>
        entry.tag === "FLUSH_EMPTY_RETRY" &&
        entry.line.includes("verdict=pass idle=no") &&
        entry.line.includes("turn already carries usable content")
    ),
    `expected early-pass verdict log, got: ${JSON.stringify(logs)}`
  );
});

test("runEmptyTurnRetryLoop retries dropped Claude stream and early-passes retry", async () => {
  const dropped = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new Error("upstream reset"));
    },
  });
  const tail = Array.from({ length: 20 }, (_, i) =>
    claudeEvent("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: `retry-${i}-${"z".repeat(200)}` },
    })
  );
  const usefulChunks = [
    claudeEvent("message_start", {
      type: "message_start",
      message: { id: "msg_4", role: "assistant", content: [], model: "claude-opus-5-5" },
    }),
    claudeEvent("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }),
    claudeEvent("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "ok" },
    }),
    ...tail,
    claudeEvent("message_stop", { type: "message_stop" }),
  ];

  let retried = false;
  const counter = { reads: 0 };
  const response = new Response(dropped, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
  const { deps, logs } = baseDeps(response, {
    timeoutMs: 0,
    executeProviderRequest: async () => {
      retried = true;
      return { response: respOf(usefulChunks, counter) };
    },
  });

  const result = await runEmptyTurnRetryLoop(deps);
  assert.equal(retried, true);
  assert.equal(result.adopted, true);
  assert.ok(
    counter.reads < usefulChunks.length,
    `expected early stop on retry (${counter.reads}/${usefulChunks.length})`
  );
  assert.ok(
    logs.some(
      (entry) =>
        entry.tag === "FLUSH_EMPTY_RETRY" && entry.line.includes("stream dropped before any output")
    ),
    `expected retry log, got: ${JSON.stringify(logs)}`
  );
  assert.ok(
    logs.some(
      (entry) =>
        entry.tag === "FLUSH_EMPTY_RETRY" &&
        entry.line.includes("verdict=pass idle=no") &&
        entry.line.includes("turn already carries usable content")
    ),
    `expected early-pass verdict log on retry, got: ${JSON.stringify(logs)}`
  );
});

function responsesEvent(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

test("runEmptyTurnRetryLoop early-passes Responses passthrough output_text.delta without draining tail", async () => {
  const tail = Array.from({ length: 20 }, (_, i) =>
    responsesEvent("response.output_text.delta", {
      type: "response.output_text.delta",
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      delta: `tail-${i}-${"x".repeat(200)}`,
    })
  );
  const chunks = [
    responsesEvent("response.created", { type: "response.created", response: { id: "resp_1" } }),
    responsesEvent("response.output_item.added", {
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "msg_1", type: "message", role: "assistant", content: [] },
    }),
    responsesEvent("response.output_text.delta", {
      type: "response.output_text.delta",
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      delta: "Hello",
    }),
    ...tail,
    responsesEvent("response.completed", {
      type: "response.completed",
      response: { id: "resp_1", status: "completed", output: [] },
    }),
  ];
  const counter = { reads: 0 };
  const { deps, logs } = baseDeps(respOf(chunks, counter), {
    provider: "codex",
    currentModel: "gpt-6.3-astra-high",
    model: "gpt-6.3-astra-high",
    targetFormat: FORMATS.OPENAI_RESPONSES,
    clientResponseFormat: FORMATS.OPENAI_RESPONSES,
  });

  await runEmptyTurnRetryLoop(deps);

  assert.ok(
    counter.reads < chunks.length,
    `expected early stop (${counter.reads}/${chunks.length})`
  );
  assert.ok(
    logs.some(
      (entry) =>
        entry.tag === "FLUSH_EMPTY_RETRY" &&
        entry.line.includes("verdict=pass idle=no") &&
        entry.line.includes("turn already carries usable content")
    ),
    `expected early-pass verdict log, got: ${JSON.stringify(logs)}`
  );
});

test("runEmptyTurnRetryLoop early-passes Responses passthrough function_call without draining tail", async () => {
  const tail = Array.from({ length: 20 }, (_, i) =>
    responsesEvent("response.function_call_arguments.delta", {
      type: "response.function_call_arguments.delta",
      item_id: "fc_1",
      output_index: 0,
      delta: `"k${i}":"${"y".repeat(200)}",`,
    })
  );
  const chunks = [
    responsesEvent("response.created", { type: "response.created", response: { id: "resp_2" } }),
    responsesEvent("response.output_item.added", {
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "read", arguments: "" },
    }),
    ...tail,
    responsesEvent("response.completed", {
      type: "response.completed",
      response: { id: "resp_2", status: "completed", output: [] },
    }),
  ];
  const counter = { reads: 0 };
  const { deps, logs } = baseDeps(respOf(chunks, counter), {
    provider: "codex",
    currentModel: "gpt-6.3-astra-high",
    model: "gpt-6.3-astra-high",
    targetFormat: FORMATS.OPENAI_RESPONSES,
    clientResponseFormat: FORMATS.OPENAI_RESPONSES,
  });

  await runEmptyTurnRetryLoop(deps);

  assert.ok(
    counter.reads < chunks.length,
    `expected early stop (${counter.reads}/${chunks.length})`
  );
  assert.ok(
    logs.some(
      (entry) =>
        entry.tag === "FLUSH_EMPTY_RETRY" &&
        entry.line.includes("verdict=pass idle=no") &&
        entry.line.includes("turn already carries usable content")
    ),
    `expected early-pass verdict log, got: ${JSON.stringify(logs)}`
  );
});

test("Responses passthrough reasoning-only turn does not early-pass and retries as empty", async () => {
  const reasoningChunks = [
    responsesEvent("response.created", { type: "response.created", response: { id: "resp_3" } }),
    responsesEvent("response.reasoning_summary_text.delta", {
      type: "response.reasoning_summary_text.delta",
      item_id: "rs_1",
      output_index: 0,
      summary_index: 0,
      delta: "thinking only",
    }),
    responsesEvent("response.completed", {
      type: "response.completed",
      response: { id: "resp_3", status: "completed", output: [] },
    }),
  ];
  const retryChunks = [
    responsesEvent("response.output_text.delta", {
      type: "response.output_text.delta",
      item_id: "msg_2",
      output_index: 0,
      content_index: 0,
      delta: "final answer",
    }),
    responsesEvent("response.completed", {
      type: "response.completed",
      response: { id: "resp_4", status: "completed", output: [] },
    }),
  ];

  let retried = false;
  const { deps, logs } = baseDeps(respOf(reasoningChunks, { reads: 0 }), {
    provider: "codex",
    currentModel: "gpt-6.3-astra-high",
    model: "gpt-6.3-astra-high",
    targetFormat: FORMATS.OPENAI_RESPONSES,
    clientResponseFormat: FORMATS.OPENAI_RESPONSES,
    executeProviderRequest: async () => {
      retried = true;
      return { response: respOf(retryChunks, { reads: 0 }) };
    },
  });

  const result = await runEmptyTurnRetryLoop(deps);
  assert.equal(retried, true);
  assert.equal(result.adopted, true);
  assert.ok(
    logs.some((entry) => entry.tag === "FLUSH_EMPTY_RETRY" && entry.line.includes("empty turn")),
    `expected empty turn retry log, got: ${JSON.stringify(logs)}`
  );
});

test("Responses passthrough split tool-rejection banner does not early-pass and retries", async () => {
  const bannerChunks = [
    responsesEvent("response.created", { type: "response.created", response: { id: "resp_b1" } }),
    responsesEvent("response.output_text.delta", {
      type: "response.output_text.delta",
      delta: "\u26A0\uFE0F Could not ",
    }),
    responsesEvent("response.output_text.delta", {
      type: "response.output_text.delta",
      delta: "execute tool: bash",
    }),
    responsesEvent("response.completed", {
      type: "response.completed",
      response: { id: "resp_b1", status: "completed", output: [] },
    }),
  ];
  const retryChunks = [
    responsesEvent("response.output_text.delta", {
      type: "response.output_text.delta",
      delta: "recovered answer",
    }),
    responsesEvent("response.completed", {
      type: "response.completed",
      response: { id: "resp_b2", status: "completed", output: [] },
    }),
  ];
  let retried = false;
  const { deps } = baseDeps(respOf(bannerChunks, { reads: 0 }), {
    provider: "codex",
    currentModel: "gpt-6.3-astra-high",
    model: "gpt-6.3-astra-high",
    targetFormat: FORMATS.OPENAI_RESPONSES,
    clientResponseFormat: FORMATS.OPENAI_RESPONSES,
    executeProviderRequest: async () => {
      retried = true;
      return { response: respOf(retryChunks, { reads: 0 }) };
    },
  });
  const result = await runEmptyTurnRetryLoop(deps);
  assert.equal(retried, true);
  assert.equal(result.adopted, true);
});
