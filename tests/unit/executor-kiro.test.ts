import test from "node:test";
import assert from "node:assert/strict";

import { KiroExecutor } from "../../open-sse/executors/kiro.ts";
import { _clearTokenRotationMap, runWithOnPersist } from "../../open-sse/services/tokenRefresh.ts";
import { runNonStreamingProviderLeg } from "../../open-sse/handlers/chatCore/nonStreamingProviderLeg.ts";
import { createPassthroughStreamWithLogger, createSSEStream } from "../../open-sse/utils/stream.ts";
import {
  createStreamContentWatcher,
  ensureStreamReadiness,
  hasStreamReadinessSignal,
} from "../../open-sse/utils/streamReadiness.ts";
import { getRegistryEntry } from "../../open-sse/config/providerRegistry.ts";

const textEncoder = new TextEncoder();

function crc32(buf) {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }

  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function concatArrays(...arrays) {
  const total = arrays.reduce((sum, array) => sum + array.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const array of arrays) {
    result.set(array, offset);
    offset += array.length;
  }
  return result;
}

function encodeHeader(name, value) {
  const nameBytes = textEncoder.encode(name);
  const valueBytes = textEncoder.encode(value);
  const header = new Uint8Array(1 + nameBytes.length + 1 + 2 + valueBytes.length);
  let offset = 0;
  header[offset++] = nameBytes.length;
  header.set(nameBytes, offset);
  offset += nameBytes.length;
  header[offset++] = 7;
  header[offset++] = (valueBytes.length >> 8) & 0xff;
  header[offset++] = valueBytes.length & 0xff;
  header.set(valueBytes, offset);
  return header;
}

function buildEventFrame(eventType, payload) {
  const headers = encodeHeader(":event-type", eventType);
  const payloadBytes =
    payload === null
      ? new Uint8Array()
      : typeof payload === "string"
        ? textEncoder.encode(payload)
        : textEncoder.encode(JSON.stringify(payload));
  const totalLength = 12 + headers.length + payloadBytes.length + 4;
  const frame = new Uint8Array(totalLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, totalLength, false);
  view.setUint32(4, headers.length, false);
  view.setUint32(8, crc32(frame.slice(0, 8)), false);
  frame.set(headers, 12);
  frame.set(payloadBytes, 12 + headers.length);
  view.setUint32(totalLength - 4, crc32(frame.slice(0, totalLength - 4)), false);
  return frame;
}

function buildExceptionFrame(exceptionType: string, message: string) {
  const h1 = encodeHeader(":message-type", "exception");
  const h2 = encodeHeader(":exception-type", exceptionType);
  const h3 = encodeHeader(":content-type", "application/json");
  const headers = concatArrays(h1, h2, h3);
  const payloadBytes = textEncoder.encode(JSON.stringify({ message }));
  const totalLength = 12 + headers.length + payloadBytes.length + 4;
  const frame = new Uint8Array(totalLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, totalLength, false);
  view.setUint32(4, headers.length, false);
  view.setUint32(8, crc32(frame.slice(0, 8)), false);
  frame.set(headers, 12);
  frame.set(payloadBytes, 12 + headers.length);
  view.setUint32(totalLength - 4, crc32(frame.slice(0, totalLength - 4)), false);
  return frame;
}

function buildIncompleteFramePrefix(totalLength: number, prefixBytes = 8) {
  const prefix = new Uint8Array(prefixBytes);
  new DataView(prefix.buffer).setUint32(0, totalLength, false);
  return prefix;
}

function buildEventStreamResponse(frames) {
  return buildEventStreamResponseFromChunks(frames);
}

function buildEventStreamResponseFromChunks(chunks) {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/vnd.amazon.eventstream" },
    }
  );
}

function parseSSEJsonChunks(text) {
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6).trim())
    .filter((payload) => payload && payload !== "[DONE]")
    .map((payload) => JSON.parse(payload));
}

test("KiroExecutor.transformEventStreamToSSE emits an early role-only start chunk that satisfies stream readiness", async () => {
  const executor = new KiroExecutor();
  // A corrupted prelude frame must NOT trigger the start chunk; only the first
  // successfully-parsed frame should. Here the first valid frame is metadata-only
  // (contextUsageEvent emits no SSE of its own), proving the start chunk is driven
  // by frame parsing rather than by the first content token.
  const invalidPreludeFrame = buildEventFrame("assistantResponseEvent", { content: "skip me" });
  invalidPreludeFrame[8] ^= 0xff;

  const response = buildEventStreamResponse([
    invalidPreludeFrame,
    buildEventFrame("contextUsageEvent", { contextUsagePercentage: 5 }),
    buildEventFrame("assistantResponseEvent", { content: "Answer" }),
    buildEventFrame("messageStopEvent", {}),
    buildEventFrame("metricsEvent", { inputTokens: 3, outputTokens: 5 }),
  ]);

  const transformed = executor.transformEventStreamToSSE(response, "kiro-model");
  const text = await transformed.text();
  const chunks = parseSSEJsonChunks(text);

  // The very first emitted chunk is a role-only start frame (no content yet).
  assert.equal(chunks[0].object, "chat.completion.chunk");
  assert.equal(chunks[0].choices[0].delta.role, "assistant");
  assert.equal(chunks[0].choices[0].delta.content, undefined);

  // That first frame alone must release the backend stream-readiness gate so the
  // client is not held until the first content token (the slow-Kiro regression).
  const firstFrameText = `data: ${JSON.stringify(chunks[0])}\n\n`;
  assert.equal(hasStreamReadinessSignal(firstFrameText), true);

  // Content is still delivered, and role is not duplicated on the content delta.
  const contentChunk = chunks.find((chunk) => chunk.choices?.[0]?.delta?.content === "Answer");
  assert.ok(contentChunk);
  assert.equal(contentChunk.choices[0].delta.role, undefined);
  assert.match(text, /\[DONE\]/);
});

test("KiroExecutor.buildHeaders includes Kiro-specific auth and metadata", () => {
  const executor = new KiroExecutor();
  const headers = executor.buildHeaders({ accessToken: "kiro-token" }, true);

  assert.equal(headers.Authorization, "Bearer kiro-token");
  assert.equal(headers["anthropic-beta"], "prompt-caching-2024-07-31");
  assert.equal(headers["x-amzn-bedrock-cache-control"], "enable");
  assert.equal(headers["Content-Type"], "application/x-amz-json-1.0");
  assert.equal(headers["x-amzn-codewhisperer-optout"], "true");
  assert.match(headers["User-Agent"], /AmazonQ-For-CLI/);
  assert.match(headers["X-Amz-User-Agent"] || headers["x-amz-user-agent"], /aws-sdk/);
  assert.ok(headers["Amz-Sdk-Invocation-Id"]);
});

test("KiroExecutor.buildHeaders marks long-lived Kiro API keys", () => {
  const executor = new KiroExecutor();
  const headers = executor.buildHeaders(
    { apiKey: "kiro-api-key", providerSpecificData: { authMethod: "api_key" } },
    true
  );

  assert.equal(headers.Authorization, "Bearer kiro-api-key");
  assert.equal(headers.tokentype, "API_KEY");
});

test("KiroExecutor.transformRequest defaults to DEFAULT_PROFILE_ARN for builder-id accounts", () => {
  const executor = new KiroExecutor();
  const body = {
    model: "kiro-model",
    conversationState: {
      currentMessage: { userInputMessage: { modelId: "kiro-model" } },
    },
  };
  const result = executor.transformRequest("kiro-model", body, true, {
    providerSpecificData: { authMethod: "builder-id" },
  }) as Record<string, unknown>;
  assert.equal(
    result.profileArn,
    "arn:aws:codewhisperer:us-east-1:638616132270:profile/AAAACCCCXXXX"
  );
});

test("KiroExecutor.transformRequest does not infer a Builder ID profile for IdC or external IdP", () => {
  const executor = new KiroExecutor();
  const body = {
    model: "kiro-model",
    conversationState: {
      currentMessage: { userInputMessage: { modelId: "kiro-model" } },
    },
  };

  for (const authMethod of ["idc", "external_idp"]) {
    const result = executor.transformRequest("kiro-model", body, true, {
      providerSpecificData: { authMethod },
    }) as Record<string, unknown>;

    assert.equal(result.profileArn, undefined, authMethod);
  }
});

test("Amazon Q applies the default profile only to Builder ID credentials", () => {
  const executor = new KiroExecutor("amazon-q");
  const body = {
    model: "kiro-model",
    conversationState: {
      currentMessage: { userInputMessage: { modelId: "kiro-model" } },
    },
  };

  const builderId = executor.transformRequest("kiro-model", body, true, {
    providerSpecificData: { authMethod: "builder-id" },
  }) as Record<string, unknown>;
  assert.equal(
    builderId.profileArn,
    "arn:aws:codewhisperer:us-east-1:638616132270:profile/AAAACCCCXXXX"
  );

  const idc = executor.transformRequest("kiro-model", body, true, {
    providerSpecificData: { authMethod: "idc" },
  }) as Record<string, unknown>;
  assert.equal(idc.profileArn, undefined);
});

test("KiroExecutor strips historical images from prebuilt envelopes without mutating them", () => {
  const executor = new KiroExecutor();
  const body = {
    model: "kiro-model",
    conversationState: {
      currentMessage: {
        userInputMessage: {
          modelId: "kiro-model",
          images: [{ format: "png", source: { bytes: "current-image" } }],
        },
      },
      history: [
        {
          userInputMessage: {
            modelId: "kiro-model",
            images: [{ format: "png", source: { bytes: "historical-image-1" } }],
          },
        },
        { assistantResponseMessage: { content: "acknowledged" } },
        {
          userInputMessage: {
            modelId: "kiro-model",
            images: [{ format: "jpeg", source: { bytes: "historical-image-2" } }],
          },
        },
      ],
    },
  };
  const originalBody = structuredClone(body);

  const result = executor.transformRequest("kiro-model", body, true, {
    providerSpecificData: { authMethod: "builder-id" },
  }) as {
    conversationState: typeof body.conversationState;
  };

  assert.equal(result.conversationState.history[0].userInputMessage?.images, undefined);
  assert.equal(result.conversationState.history[2].userInputMessage?.images, undefined);
  assert.deepEqual(
    result.conversationState.currentMessage.userInputMessage.images,
    originalBody.conversationState.currentMessage.userInputMessage.images
  );
  assert.deepEqual(
    body,
    originalBody,
    "transformRequest must not mutate a caller-provided envelope"
  );
});

test("KiroExecutor.transformRequest removes the top-level model field", () => {
  const executor = new KiroExecutor();
  const body = {
    model: "kiro-model",
    conversationState: {
      currentMessage: {
        userInputMessage: {
          modelId: "kiro-model",
        },
      },
    },
  };

  const result = executor.transformRequest("kiro-model", body, true, {});
  assert.equal("model" in result, false);
  const kiroResult = result as unknown as {
    conversationState: { currentMessage: { userInputMessage: { modelId: string } } };
  };
  assert.equal(kiroResult.conversationState.currentMessage.userInputMessage.modelId, "kiro-model");
});

test("KiroExecutor.transformRequest forwards additionalModelRequestFields (thinking) to AWS", () => {
  const executor = new KiroExecutor();
  const body = {
    model: "kiro-model",
    conversationState: {
      currentMessage: { userInputMessage: { modelId: "kiro-model" } },
    },
    additionalModelRequestFields: {
      output_config: { effort: "high" },
      thinking: { type: "adaptive", display: "summarized" },
      max_tokens: 32000,
    },
  };

  const result = executor.transformRequest("kiro-model", body, true, {}) as unknown as Record<
    string,
    unknown
  >;
  // The thinking control must survive the strict allowlist — otherwise graded
  // reasoning never reaches CodeWhisperer (the field the openai-to-kiro
  // translator builds would be silently dropped).
  assert.deepEqual(result.additionalModelRequestFields, {
    output_config: { effort: "high" },
    thinking: { type: "adaptive", display: "summarized" },
    max_tokens: 32000,
  });
});

test("KiroExecutor.transformEventStreamToSSE converts text, tool calls, usage and DONE", async () => {
  const executor = new KiroExecutor();
  const invalidPreludeFrame = buildEventFrame("assistantResponseEvent", { content: "skip me" });
  invalidPreludeFrame[8] ^= 0xff;

  const response = buildEventStreamResponse([
    invalidPreludeFrame,
    buildEventFrame("assistantResponseEvent", { content: "Hello " }),
    buildEventFrame("codeEvent", { content: "world" }),
    buildEventFrame("toolUseEvent", {
      toolUseId: "tool_1",
      name: "read_file",
      input: { path: "/tmp/a" },
    }),
    buildEventFrame("metricsEvent", { inputTokens: 4, outputTokens: 6 }),
    buildEventFrame("contextUsageEvent", { contextUsagePercentage: 10 }),
    buildEventFrame("meteringEvent", {}),
  ]);

  const transformed = executor.transformEventStreamToSSE(response, "kiro-model");
  const text = await transformed.text();

  assert.equal(transformed.status, 200);
  assert.equal(transformed.headers.get("Content-Type"), "text/event-stream");
  assert.match(text, /"content":"Hello "/);
  assert.match(text, /"content":"world"/);
  assert.match(text, /"name":"read_file"/);
  assert.match(text, /"arguments":"\{\\"path\\":\\"\/tmp\/a\\"\}"/);
  assert.match(text, /"prompt_tokens":4/);
  assert.match(text, /"completion_tokens":6/);
  assert.match(text, /"finish_reason":"tool_calls"/);
  assert.match(text, /\[DONE\]/);
});

test("KiroExecutor normalizes Bedrock cache-token fields from a metricsEvent", async () => {
  const executor = new KiroExecutor();
  const response = buildEventStreamResponse([
    buildEventFrame("assistantResponseEvent", { content: "cached" }),
    buildEventFrame("metricsEvent", {
      inputTokens: 7,
      outputTokens: 2,
      cacheReadInputTokens: 1024,
      cacheWriteInputTokens: 256,
    }),
  ]);

  const transformed = executor.transformEventStreamToSSE(response, "kiro-model");
  const chunks = parseSSEJsonChunks(await transformed.text());
  const finish = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason);

  assert.deepEqual(finish.usage, {
    prompt_tokens: 7,
    completion_tokens: 2,
    total_tokens: 9,
    cache_read_input_tokens: 1024,
    cache_creation_input_tokens: 256,
  });
});

test("KiroExecutor does not invent cache tokens for the live API-key event shape", async () => {
  const executor = new KiroExecutor();
  const response = buildEventStreamResponse([
    buildEventFrame("assistantResponseEvent", {
      content: "live-shaped response",
      modelId: "claude-sonnet-4.5",
    }),
    buildEventFrame("metadataEvent", { stopReason: "END_TURN" }),
    buildEventFrame("contextUsageEvent", { contextUsagePercentage: 4.93 }),
    buildEventFrame("meteringEvent", {
      unit: "credit",
      unitPlural: "credits",
      usage: 0.022,
    }),
  ]);

  const transformed = executor.transformEventStreamToSSE(response, "kiro-model");
  const chunks = parseSSEJsonChunks(await transformed.text());
  const finish = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason);

  assert.equal(finish.usage.cache_read_input_tokens, undefined);
  assert.equal(finish.usage.cache_creation_input_tokens, undefined);
});

// The cache-field fix in d205650a7 landed inside the `metricsEvent` branch, but
// live API-key traffic (the test above) sends no `metricsEvent` at all — it sends
// a `metadataEvent`. The corrected code was therefore unreachable in production
// and cache stats stayed empty. Usage extraction now accepts both frames.
test("KiroExecutor reads usage and cache tokens from a metadataEvent frame", async () => {
  const executor = new KiroExecutor();
  const response = buildEventStreamResponse([
    buildEventFrame("assistantResponseEvent", { content: "cached reply" }),
    buildEventFrame("metadataEvent", {
      stopReason: "END_TURN",
      usage: {
        inputTokens: 12,
        outputTokens: 3,
        cacheReadInputTokens: 2048,
        cacheWriteInputTokens: 512,
      },
    }),
  ]);

  const transformed = executor.transformEventStreamToSSE(response, "kiro-model");
  const chunks = parseSSEJsonChunks(await transformed.text());
  const finish = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason);

  assert.deepEqual(finish.usage, {
    prompt_tokens: 12,
    completion_tokens: 3,
    total_tokens: 15,
    cache_read_input_tokens: 2048,
    cache_creation_input_tokens: 512,
  });
});

test("KiroExecutor maps authoritative metadataEvent stop reasons to OpenAI finish reasons", async () => {
  const executor = new KiroExecutor();
  const cases = [
    {
      stopReason: "END_TURN",
      payload: { stopReason: "END_TURN" },
      expected: "stop",
      frames: [],
    },
    {
      stopReason: "TOOL_USE",
      payload: { stopReason: "TOOL_USE" },
      expected: "tool_calls",
      frames: [],
    },
    {
      stopReason: "CONTENT_FILTERED",
      payload: { stopReason: "CONTENT_FILTERED" },
      expected: "content_filter",
      frames: [
        buildEventFrame("toolUseEvent", {
          toolUseId: "tool_before_filter",
          name: "read_file",
          input: { path: "/tmp/partial" },
        }),
      ],
    },
    {
      stopReason: "MAX_TOKENS",
      // A tool frame makes the legacy heuristic choose tool_calls. The
      // authoritative metadata must instead expose the truncation as length.
      payload: { metadataEvent: { stopReason: "MAX_TOKENS" } },
      expected: "length",
      frames: [
        buildEventFrame("toolUseEvent", {
          toolUseId: "tool_at_limit",
          name: "read_file",
          input: { path: "/tmp/partial" },
        }),
      ],
    },
  ];

  for (const { stopReason, payload, expected, frames } of cases) {
    const response = buildEventStreamResponse([
      buildEventFrame("assistantResponseEvent", { content: "partial response" }),
      ...frames,
      buildEventFrame("metadataEvent", payload),
    ]);
    const chunks = parseSSEJsonChunks(
      await executor.transformEventStreamToSSE(response, "kiro-model").text()
    );
    const finish = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason);
    assert.equal(finish.choices[0].finish_reason, expected, stopReason);
  }
});

test("KiroExecutor preserves CONTENT_FILTERED for empty and reasoning-only streams", async () => {
  const executor = new KiroExecutor();
  for (const nested of [false, true]) {
    for (const reasoning of [false, true]) {
      const metadata = { stopReason: "CONTENT_FILTERED" };
      const response = buildEventStreamResponse([
        ...(reasoning
          ? [buildEventFrame("reasoningContentEvent", { text: "Considering the request." })]
          : []),
        buildEventFrame("metadataEvent", nested ? { metadataEvent: metadata } : metadata),
        buildEventFrame("contextUsageEvent", { contextUsagePercentage: 1 }),
      ]);
      const text = await executor.transformEventStreamToSSE(response, "claude-opus-5.5").text();
      const chunks = parseSSEJsonChunks(text);
      const finishes = chunks.filter((chunk) => chunk.choices?.[0]?.finish_reason);
      assert.equal(finishes.length, 1);
      assert.equal(finishes[0].choices[0].finish_reason, "content_filter");
      assert.equal(
        chunks.some((chunk) => chunk.choices?.[0]?.delta?.content),
        false
      );
      assert.equal(
        chunks.some((chunk) => chunk.choices?.[0]?.delta?.tool_calls),
        false
      );
      assert.equal(text.split("data: [DONE]").length - 1, 1);
      const watcher = createStreamContentWatcher();
      for (let offset = 0; offset < text.length; offset += 11) {
        watcher.note(text.slice(offset, offset + 11));
      }
      watcher.finish();
      if (reasoning) {
        assert.equal(watcher.sawContent(), true);
      } else {
        assert.equal(watcher.sawContent(), false);
        assert.equal(watcher.sawLegitEmptyTerminal(), true);
        assert.equal(watcher.sawError(), true);
      }
      const error = chunks.find((chunk) => chunk.error)?.error;
      assert.equal(error?.code, "content_filter");
      assert.match(error?.message, /Kiro.*safety filter/i);
    }
  }
});

test("Kiro refusal survives client stream handling with one error and terminal", async () => {
  const executor = new KiroExecutor();
  const response = executor.transformEventStreamToSSE(
    buildEventStreamResponse([
      buildEventFrame("reasoningContentEvent", { text: "Considering." }),
      buildEventFrame("metadataEvent", {
        stopReason: "CONTENT_FILTERED",
        stopDetails: { refusal: { category: "REASONING_EXTRACTION" } },
      }),
    ]),
    "claude-opus-5.5"
  );
  const failures: Array<{ status: number; code?: string }> = [];
  const stream = response.body!.pipeThrough(
    createPassthroughStreamWithLogger(
      "kiro",
      null,
      null,
      "claude-opus-5.5",
      null,
      { messages: [{ role: "user", content: "Hi" }] },
      null,
      null,
      (failure) => {
        failures.push(failure);
        return true;
      }
    )
  );
  const text = await new Response(stream).text();
  const chunks = parseSSEJsonChunks(text);
  assert.equal(chunks.filter((chunk) => chunk.error?.code === "content_filter").length, 1);
  assert.match(text, /REASONING_EXTRACTION/);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].status, 400);
  assert.equal(failures[0].code, "content_filter");
  assert.equal(
    chunks.some((chunk) => chunk.choices?.[0]?.finish_reason === "stop"),
    false
  );
  assert.equal(text.split("data: [DONE]").length - 1, 1);
});

test("Kiro refusal never exposes unrecognized categories or provider explanations", async () => {
  const response = new KiroExecutor().transformEventStreamToSSE(
    buildEventStreamResponse([
      buildEventFrame("metadataEvent", {
        stopReason: "CONTENT_FILTERED",
        stopDetails: {
          refusal: { category: "sk-private", explanation: "at /home/private/file.ts:42" },
        },
      }),
    ]),
    "claude-opus-5.5"
  );
  const text = await response.text();
  const errors = parseSSEJsonChunks(text).filter((chunk) => chunk.error);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].error.code, "content_filter");
  assert.match(errors[0].error.message, /safety filter/);
  assert.doesNotMatch(text, /sk-private|\/home\/private/);
});

test("Kiro refusal reaches translated Claude and Responses streams as a typed error", async () => {
  for (const format of ["claude", "openai-responses"]) {
    const response = new KiroExecutor().transformEventStreamToSSE(
      buildEventStreamResponse([
        buildEventFrame("metadataEvent", { stopReason: "CONTENT_FILTERED" }),
      ]),
      "claude-opus-5.5"
    );
    const text = await new Response(
      response.body!.pipeThrough(
        createSSEStream({
          mode: "translate",
          sourceFormat: format,
          targetFormat: "openai",
          provider: "kiro",
          model: "claude-opus-5.5",
        })
      )
    ).text();
    assert.match(text, /"code":"content_filter"/);
    assert.match(text, format === "claude" ? /event: error/ : /event: response.failed/);
    assert.doesNotMatch(text, /data: \[DONE\]/);
  }
});

test("Kiro refusal reaches non-streaming clients as HTTP 400 without retry", async () => {
  const executor = new KiroExecutor();
  for (const nested of [false, true]) {
    let calls = 0;
    const metadata = {
      stopReason: "CONTENT_FILTERED",
      stopDetails: {
        refusal: {
          category: "REASONING_EXTRACTION",
          explanation: "secret API_KEY=sk-private at /home/private/server.ts:42",
        },
      },
    };
    const result = await runNonStreamingProviderLeg({
      phase: "initial",
      sourceBody: { model: "claude-opus-5.5", messages: [{ role: "user", content: "Hi" }] },
      allowAccountRotation: true,
      allowModelFallback: true,
      provider: "kiro",
      model: "claude-opus-5.5",
      targetFormat: "openai",
      setRequestWireState: () => {},
      executeProviderRequest: async () => {
        calls++;
        return {
          response: executor.transformEventStreamToSSE(
            buildEventStreamResponse([
              buildEventFrame("reasoningContentEvent", { text: "Considering." }),
              buildEventFrame("metadataEvent", nested ? { metadataEvent: metadata } : metadata),
            ]),
            "claude-opus-5.5"
          ),
          url: "https://runtime.us-east-1.kiro.dev/",
          headers: {},
          transformedBody: {},
        };
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.kind, "error");
    if (result.kind !== "error") continue;
    assert.equal(result.receipt.httpStatus, 400);
    assert.equal(result.result.response.status, 400);
    const body = await result.result.response.json();
    assert.equal(body.error.code, "content_filter");
    assert.match(body.error.message, /REASONING_EXTRACTION/);
    assert.doesNotMatch(JSON.stringify(body), /sk-private|\/home\/private|Considering/);
  }
});

// Cache counts can arrive on a frame carrying no input/output totals. Dropping
// the frame (the old behavior, gated on `inputTokens > 0 || outputTokens > 0`)
// lost the cache accounting entirely.
test("KiroExecutor keeps cache tokens that arrive without input/output totals", async () => {
  const executor = new KiroExecutor();
  const response = buildEventStreamResponse([
    buildEventFrame("assistantResponseEvent", { content: "hi" }),
    buildEventFrame("contextUsageEvent", { contextUsagePercentage: 10 }),
    buildEventFrame("metadataEvent", {
      usage: { cacheReadInputTokens: 900 },
    }),
  ]);

  const transformed = executor.transformEventStreamToSSE(response, "kiro-model");
  const chunks = parseSSEJsonChunks(await transformed.text());
  const finish = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason);

  assert.deepEqual(finish.usage, {
    prompt_tokens: 19999,
    completion_tokens: 1,
    total_tokens: 20000,
    cache_read_input_tokens: 900,
  });
});

// snake_case spellings appear on some Kiro frames; a cache count must not be
// dropped just because it is not the Bedrock camelCase spelling.
test("KiroExecutor accepts snake_case cache token spellings", async () => {
  const executor = new KiroExecutor();
  const response = buildEventStreamResponse([
    buildEventFrame("assistantResponseEvent", { content: "ok" }),
    buildEventFrame("metadataEvent", {
      usage: {
        prompt_tokens: 5,
        completion_tokens: 1,
        cache_read_input_tokens: 64,
        cache_creation_input_tokens: 32,
      },
    }),
  ]);

  const transformed = executor.transformEventStreamToSSE(response, "kiro-model");
  const chunks = parseSSEJsonChunks(await transformed.text());
  const finish = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason);

  assert.deepEqual(finish.usage, {
    prompt_tokens: 5,
    completion_tokens: 1,
    total_tokens: 6,
    cache_read_input_tokens: 64,
    cache_creation_input_tokens: 32,
  });
});

test("KiroExecutor preserves explicit zero cache usage fields", async () => {
  const executor = new KiroExecutor();
  const response = buildEventStreamResponse([
    buildEventFrame("metadataEvent", {
      usage: {
        inputTokens: 12,
        outputTokens: 3,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: 0,
      },
    }),
  ]);

  const chunks = parseSSEJsonChunks(
    await executor.transformEventStreamToSSE(response, "kiro-model").text()
  );
  const finish = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason);

  assert.deepEqual(finish.usage, {
    prompt_tokens: 12,
    completion_tokens: 3,
    total_tokens: 15,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  });
});

test("KiroExecutor merges cache-only metadata usage with later metrics totals", async () => {
  const executor = new KiroExecutor();
  const response = buildEventStreamResponse([
    buildEventFrame("metadataEvent", { usage: { cacheReadInputTokens: 900 } }),
    buildEventFrame("metricsEvent", { inputTokens: 12, outputTokens: 3 }),
  ]);

  const chunks = parseSSEJsonChunks(
    await executor.transformEventStreamToSSE(response, "kiro-model").text()
  );
  const finish = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason);

  assert.deepEqual(finish.usage, {
    prompt_tokens: 12,
    completion_tokens: 3,
    total_tokens: 15,
    cache_read_input_tokens: 900,
  });
});

test("KiroExecutor merges partial usage fields regardless of event order", async () => {
  const executor = new KiroExecutor();
  const response = buildEventStreamResponse([
    buildEventFrame("metricsEvent", { inputTokens: 12, outputTokens: 3 }),
    buildEventFrame("metadataEvent", { usage: { cacheReadInputTokens: 900 } }),
    buildEventFrame("metricsEvent", { cacheWriteInputTokens: 24 }),
  ]);

  const chunks = parseSSEJsonChunks(
    await executor.transformEventStreamToSSE(response, "kiro-model").text()
  );
  const finish = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason);

  assert.deepEqual(finish.usage, {
    prompt_tokens: 12,
    completion_tokens: 3,
    total_tokens: 15,
    cache_read_input_tokens: 900,
    cache_creation_input_tokens: 24,
  });
});

test("KiroExecutor keeps previously reported totals when a later frame is partial", async () => {
  const executor = new KiroExecutor();
  const response = buildEventStreamResponse([
    buildEventFrame("metricsEvent", { inputTokens: 12, outputTokens: 3 }),
    buildEventFrame("metadataEvent", { usage: { outputTokens: 4 } }),
  ]);

  const chunks = parseSSEJsonChunks(
    await executor.transformEventStreamToSSE(response, "kiro-model").text()
  );
  const finish = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason);

  assert.deepEqual(finish.usage, {
    prompt_tokens: 12,
    completion_tokens: 4,
    total_tokens: 16,
  });
});

test("KiroExecutor treats explicit zero input and output tokens as authoritative", async () => {
  const executor = new KiroExecutor();
  const response = buildEventStreamResponse([
    buildEventFrame("assistantResponseEvent", { content: "response that must not be estimated" }),
    buildEventFrame("contextUsageEvent", { contextUsagePercentage: 10 }),
    buildEventFrame("metricsEvent", { inputTokens: 0, outputTokens: 0 }),
  ]);

  const chunks = parseSSEJsonChunks(
    await executor.transformEventStreamToSSE(response, "kiro-model").text()
  );
  const finish = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason);

  assert.deepEqual(finish.usage, {
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
  });
});

// Live generateAssistantResponse sends NO token counts — only
// contextUsageEvent.contextUsagePercentage plus a meteringEvent credit figure.
// The synthesized usage is therefore an estimate, and the context budget the
// percentage applies to decides it. A fixed 200000 undercounts claude-sonnet-5
// (1M window) by 5x, and those numbers feed usage_history and the API-key
// token-limit counters.
test("KiroExecutor scales the usage estimate by the model's own context window", async () => {
  const executor = new KiroExecutor();
  const estimateFor = async (model) => {
    const response = buildEventStreamResponse([
      buildEventFrame("assistantResponseEvent", { content: "x".repeat(400) }),
      buildEventFrame("contextUsageEvent", { contextUsagePercentage: 10 }),
    ]);
    const chunks = parseSSEJsonChunks(
      await executor.transformEventStreamToSSE(response, model).text()
    );
    return chunks.find((chunk) => chunk.choices?.[0]?.finish_reason).usage;
  };

  // 10% of 200000, with the 100-token completion carved out of the total.
  assert.deepEqual(await estimateFor("claude-sonnet-4.5"), {
    prompt_tokens: 19900,
    completion_tokens: 100,
    total_tokens: 20000,
  });

  // 10% of 1000000 — a fixed 200000 budget would have reported 20000 here.
  assert.deepEqual(await estimateFor("claude-sonnet-5"), {
    prompt_tokens: 99900,
    completion_tokens: 100,
    total_tokens: 100000,
  });

  // 10% of 1000000 — Kiro raised GPT-5.6 Sol/Terra/Luna from 272k to 1M on
  // 2026-09-14, so the old 272000 budget would have reported 27200 here.
  for (const model of ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"]) {
    assert.deepEqual(await estimateFor(model), {
      prompt_tokens: 99900,
      completion_tokens: 100,
      total_tokens: 100000,
    });
  }

  // Registry models without their own contextLength inherit defaultContextLength,
  // and an unknown id falls back to the same budget rather than reporting zero.
  assert.equal((await estimateFor("glm-5")).total_tokens, 20000);
  assert.equal((await estimateFor("not-a-kiro-model")).total_tokens, 20000);
});

// The percentage already covers the whole context, so adding a separately
// estimated completion on top would double-count it and inflate total_tokens
// past what Kiro reported.
test("KiroExecutor carves the completion estimate out of the reported total", async () => {
  const executor = new KiroExecutor();
  const response = buildEventStreamResponse([
    buildEventFrame("assistantResponseEvent", { content: "y".repeat(800) }),
    buildEventFrame("contextUsageEvent", { contextUsagePercentage: 5 }),
  ]);

  const chunks = parseSSEJsonChunks(
    await executor.transformEventStreamToSSE(response, "claude-sonnet-4.5").text()
  );
  const usage = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason).usage;

  // 5% of 200000 is 10000 and must stay the total, not become 10000 + 200.
  assert.equal(usage.total_tokens, 10000);
  assert.equal(usage.completion_tokens, 200);
  assert.equal(usage.prompt_tokens, 9800);
});

// With no percentage there is no total to split, so the output estimate has to
// stand on its own instead of being silently dropped.
test("KiroExecutor still reports a completion estimate without a context percentage", async () => {
  const executor = new KiroExecutor();
  const response = buildEventStreamResponse([
    buildEventFrame("assistantResponseEvent", { content: "z".repeat(400) }),
  ]);

  const chunks = parseSSEJsonChunks(
    await executor.transformEventStreamToSSE(response, "claude-sonnet-4.5").text()
  );
  const usage = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason).usage;

  assert.equal(usage.prompt_tokens, 0);
  assert.equal(usage.completion_tokens, 100);
  assert.equal(usage.total_tokens, 100);
});

test("KiroExecutor.transformEventStreamToSSE surfaces native reasoning frames as reasoning_content", async () => {
  const executor = new KiroExecutor();
  // Verified live wire format: Kiro streams adaptive-thinking reasoning as a
  // dedicated `reasoningContentEvent` frame carrying `{ reasoningContent }` or `{ text, signature }`.
  // Also cover the `reasoningText` object variant, `redactedContent`, and a signature-only frame.
  const response = buildEventStreamResponse([
    buildEventFrame("reasoningContentEvent", { reasoningContent: "Deep reasoning payload... " }),
    buildEventFrame("reasoningContentEvent", { text: "Let me think... " }),
    buildEventFrame("reasoningContentEvent", { text: "step two. " }),
    buildEventFrame("reasoningContentEvent", { signature: "sig-only-frame" }),
    buildEventFrame("reasoningContentEvent", { redactedContent: "safety-redacted-reasoning" }),
    buildEventFrame("assistantResponseEvent", { reasoningText: { text: "variant." } }),
    buildEventFrame("assistantResponseEvent", { content: "The answer is 42." }),
    buildEventFrame("metricsEvent", { inputTokens: 3, outputTokens: 5 }),
  ]);

  const transformed = executor.transformEventStreamToSSE(response, "kiro-model");
  const chunks = parseSSEJsonChunks(await transformed.text());
  const reasoning = chunks
    .map((c) => c.choices?.[0]?.delta?.reasoning_content)
    .filter(Boolean)
    .join("");
  const content = chunks
    .map((c) => c.choices?.[0]?.delta?.content)
    .filter(Boolean)
    .join("");

  assert.equal(
    reasoning,
    "Deep reasoning payload... Let me think... step two. variant.",
    "reasoningContentEvent frames (with reasoningContent / text) + reasoningText variant must all surface"
  );
  assert.match(content, /The answer is 42\./, "normal content must still flow");
});

test("KiroExecutor.transformEventStreamToSSE preserves visible content in combined reasoning frames", async () => {
  const executor = new KiroExecutor();
  const response = buildEventStreamResponse([
    buildEventFrame("assistantResponseEvent", {
      content: "Visible answer.",
      reasoningContent: "Private plan.",
    }),
    buildEventFrame("assistantResponseEvent", {
      content: " Still visible.",
      redactedContent: "opaque-redacted-state",
    }),
    buildEventFrame("messageStopEvent", {}),
    buildEventFrame("metricsEvent", { inputTokens: 3, outputTokens: 5 }),
  ]);

  const text = await executor.transformEventStreamToSSE(response, "kiro-model").text();
  const chunks = parseSSEJsonChunks(text);
  const deltas = chunks.map((chunk) => chunk.choices?.[0]?.delta ?? {});
  const visibleContent = deltas.map((delta) => delta.content || "").join("");
  const reasoning = deltas.map((delta) => delta.reasoning_content || "").join("");
  const firstReasoningIndex = deltas.findIndex(
    (delta) => delta.reasoning_content === "Private plan."
  );
  const firstContentIndex = deltas.findIndex((delta) => delta.content === "Visible answer.");

  assert.equal(visibleContent, "Visible answer. Still visible.");
  assert.equal(reasoning, "Private plan.");
  assert.equal(chunks[0].choices[0].delta.role, "assistant");
  assert.ok(firstReasoningIndex >= 0 && firstReasoningIndex < firstContentIndex);
  assert.equal(
    deltas.some((delta) => delta.content !== undefined && delta.reasoning_content !== undefined),
    false
  );
  assert.doesNotMatch(text, /opaque-redacted-state/);
  assert.equal(chunks.filter((chunk) => chunk.choices?.[0]?.finish_reason).length, 1);
  assert.match(text, /data: \[DONE\]/);
});

test("KiroExecutor.transformEventStreamToSSE parses fragmented frames and waits for post-stop usage", async () => {
  const executor = new KiroExecutor();
  const bytes = concatArrays(
    buildEventFrame("assistantResponseEvent", { content: "Hello fragmented" }),
    buildEventFrame("messageStopEvent", {}),
    buildEventFrame("metricsEvent", { inputTokens: 11, outputTokens: 13 }),
    buildEventFrame("contextUsageEvent", { contextUsagePercentage: 17 }),
    buildEventFrame("meteringEvent", {})
  );
  const response = buildEventStreamResponseFromChunks([
    bytes.subarray(0, 2),
    bytes.subarray(2, 9),
    bytes.subarray(9, 37),
    bytes.subarray(37, 91),
    bytes.subarray(91),
  ]);

  const transformed = executor.transformEventStreamToSSE(response, "kiro-model");
  const text = await transformed.text();
  const chunks = parseSSEJsonChunks(text);
  const finishChunks = chunks.filter((chunk) => chunk.choices?.[0]?.finish_reason);

  assert.match(text, /"content":"Hello fragmented"/);
  assert.equal(finishChunks.length, 1);
  assert.equal(finishChunks[0].choices[0].finish_reason, "stop");
  assert.deepEqual(finishChunks[0].usage, {
    prompt_tokens: 11,
    completion_tokens: 13,
    total_tokens: 24,
  });
  assert.match(text, /\[DONE\]/);
});

test("KiroExecutor.transformEventStreamToSSE deduplicates tool starts and handles malformed payload JSON", async () => {
  const executor = new KiroExecutor();
  const response = buildEventStreamResponse([
    buildEventFrame("toolUseEvent", {
      toolUseId: "tool_1",
      name: "read_file",
      input: { path: "/tmp/a" },
    }),
    buildEventFrame("toolUseEvent", {
      toolUseId: "tool_1",
      name: "read_file",
      input: '{"path":"/tmp/a","followUp":true}',
    }),
    buildEventFrame("assistantResponseEvent", "{not-json"),
    buildEventFrame("messageStopEvent", {}),
  ]);

  const transformed = executor.transformEventStreamToSSE(response, "kiro-model");
  const text = await transformed.text();
  const startMatches = text.match(/"id":"tool_1"/g) || [];

  assert.equal(startMatches.length, 1);
  assert.match(text, /"finish_reason":"tool_calls"/);
  assert.match(text, /\[DONE\]/);
});

test("KiroExecutor.execute returns upstream errors directly and transforms successful streams", async () => {
  const executor = new KiroExecutor();
  const originalFetch = globalThis.fetch;
  const rawResponse = new Response("ok", { status: 200 });
  let transformed = null;
  executor.transformEventStreamToSSE = (response, model) => {
    transformed = { response, model };
    return new Response("data: [DONE]\n\n", {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  };

  globalThis.fetch = async () => new Response("upstream error", { status: 429 });
  try {
    const errorResult = await executor.execute({
      model: "kiro-model",
      body: { conversationState: {} },
      stream: true,
      credentials: { accessToken: "kiro-token" },
    });
    assert.equal(errorResult.response.status, 429);
  } finally {
    globalThis.fetch = originalFetch;
  }

  globalThis.fetch = async () => rawResponse;
  try {
    const successResult = await executor.execute({
      model: "kiro-model",
      body: { conversationState: {} },
      stream: true,
      credentials: { accessToken: "kiro-token" },
    });

    assert.equal(successResult.response.status, 200);
    assert.equal(transformed.response, rawResponse);
    assert.equal(transformed.model, "kiro-model");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("KiroExecutor.refreshCredentials handles missing and AWS-style refresh tokens", async () => {
  const executor = new KiroExecutor();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /oidc\.us-east-1\.amazonaws\.com\/token$/);
    return new Response(
      JSON.stringify({
        accessToken: "new-access-token",
        refreshToken: "new-refresh-token",
        expiresIn: 3600,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    assert.equal(await executor.refreshCredentials({}, null), null);
    assert.equal(
      await executor.refreshCredentials(
        { refreshToken: "ignored", providerSpecificData: { authMethod: "api_key" } },
        null
      ),
      null
    );
    const result = await executor.refreshCredentials(
      {
        refreshToken: "refresh",
        providerSpecificData: { clientId: "client", clientSecret: "secret" },
      },
      null
    );
    assert.deepEqual(result, {
      accessToken: "new-access-token",
      refreshToken: "new-refresh-token",
      expiresIn: 3600,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("KiroExecutor.refreshCredentials returns null when the token refresh fails", async () => {
  // The test above rotated the same token string; the shared path remembers that for a minute.
  _clearTokenRotationMap();
  const executor = new KiroExecutor();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("refresh failed");
  };

  try {
    const result = await executor.refreshCredentials(
      {
        refreshToken: "failed-refresh",
        providerSpecificData: { clientId: "client", clientSecret: "secret" },
      },
      null
    );
    assert.equal(result, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("KiroExecutor.refreshCredentials deduplicates concurrent rotating-token refreshes", async () => {
  const executor = new KiroExecutor();
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let signalRefreshStarted!: () => void;
  let releaseRefresh!: () => void;
  const refreshStarted = new Promise<void>((resolve) => {
    signalRefreshStarted = resolve;
  });
  const refreshReleased = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });

  globalThis.fetch = async () => {
    fetchCalls += 1;
    signalRefreshStarted();
    await refreshReleased;
    return new Response(
      JSON.stringify({
        accessToken: "new-access-token",
        refreshToken: "rotated-refresh-token",
        expiresIn: 3600,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const credentials = {
    connectionId: "kiro-rotating-refresh-test",
    refreshToken: "old-refresh-token",
    providerSpecificData: { clientId: "client", clientSecret: "secret" },
  };

  try {
    const first = executor.refreshCredentials(credentials, null);
    await refreshStarted;
    const second = executor.refreshCredentials({ ...credentials }, null);
    releaseRefresh();

    const [firstResult, secondResult] = await Promise.all([first, second]);
    const expected = {
      accessToken: "new-access-token",
      refreshToken: "rotated-refresh-token",
      expiresIn: 3600,
    };
    assert.equal(fetchCalls, 1, "one rotating refresh request must serve both callers");
    assert.deepEqual(firstResult, expected);
    assert.deepEqual(secondResult, expected);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("KiroExecutor.transformEventStreamToSSE classifies EventStream exception frames and errors the stream", async () => {
  const executor = new KiroExecutor();
  const exceptionFrame = buildExceptionFrame("ThrottlingException", "Rate exceeded");
  const streamResponse = buildEventStreamResponse([exceptionFrame]);

  const transformed = executor.transformEventStreamToSSE(streamResponse, "claude-sonnet-4.5");
  const reader = transformed.body!.getReader();
  const decoder = new TextDecoder();
  let receivedText = "";
  let errorCaught: Record<string, unknown> | null = null;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      receivedText += decoder.decode(value, { stream: true });
    }
  } catch (err) {
    errorCaught = err as Record<string, unknown>;
  }

  assert.match(receivedText, /rate_limit_exceeded/);
  assert.match(receivedText, /Rate exceeded/);
  assert.ok(errorCaught, "Stream should throw error on exception frame");
  assert.equal(errorCaught.statusCode, 429);
  assert.equal(errorCaught.code, "rate_limit_exceeded");
  assert.equal(errorCaught.exceptionType, "ThrottlingException");
});

test("Kiro EventStream exceptions before readiness preserve their upstream classification", async () => {
  const executor = new KiroExecutor();
  const cases = [
    {
      exceptionType: "ThrottlingException",
      message: "Rate exceeded",
      status: 429,
      code: "rate_limit_exceeded",
      type: "requests",
      publicType: "rate_limit_error",
    },
    {
      exceptionType: "ServiceException",
      message: "Temporarily unavailable",
      status: 503,
      code: "internal_server_error",
      type: "api_error",
      publicType: "api_error",
    },
    {
      exceptionType: "ExpiredTokenException",
      message: "Access token expired",
      status: 401,
      code: "invalid_api_key",
      type: "authentication_error",
      publicType: "authentication_error",
    },
  ];

  for (const expected of cases) {
    const transformed = executor.transformEventStreamToSSE(
      buildEventStreamResponse([buildExceptionFrame(expected.exceptionType, expected.message)]),
      "claude-sonnet-4.5"
    );
    const readiness = await ensureStreamReadiness(transformed, { timeoutMs: 100 });

    assert.equal(readiness.ok, false, `${expected.exceptionType} must fail before readiness`);
    if (readiness.ok) continue;
    assert.equal(readiness.response.status, expected.status);
    assert.equal(readiness.code, expected.code);
    assert.equal(readiness.type, expected.type);
    assert.match(readiness.classificationReason, new RegExp(expected.message));
    const body = (await readiness.response.json()) as {
      error: { code: string; type: string; message: string };
    };
    assert.equal(body.error.code, expected.code);
    assert.equal(body.error.type, expected.publicType);
    assert.match(body.error.message, new RegExp(expected.message));
  }
});

test("Kiro EventStream exceptions after readiness retain their upstream error marker", async () => {
  const executor = new KiroExecutor();
  const transformed = executor.transformEventStreamToSSE(
    buildEventStreamResponse([
      buildEventFrame("contextUsageEvent", { contextUsagePercentage: 1 }),
      buildExceptionFrame("ThrottlingException", "Rate exceeded after stream start"),
    ]),
    "claude-sonnet-4.5"
  );
  const readiness = await ensureStreamReadiness(transformed, { timeoutMs: 100 });

  assert.equal(readiness.ok, true);
  if (!readiness.ok) return;
  const reader = readiness.response.body!.getReader();
  const decoder = new TextDecoder();
  const start = await reader.read();
  assert.equal(start.done, false);
  let receivedText = decoder.decode(start.value);
  assert.match(receivedText, /"role":"assistant"/);

  let forwardedError = "";
  let streamError: Record<string, unknown> | null = null;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      forwardedError += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    streamError = error as Record<string, unknown>;
  }

  assert.ok(streamError, "post-readiness Kiro exception must terminate the stream");
  assert.equal(streamError.statusCode, 429);
  assert.equal(streamError.code, "rate_limit_exceeded");
  assert.equal(streamError.type, "requests");
  assert.equal(streamError.isKiroEventStreamException, true);
  // A TransformStream may reject after handing off the role chunk before its
  // queued error frame becomes readable. The outer pipeline renders the
  // client-facing SSE error; this unit seam verifies the richer marker it uses.
  assert.ok(receivedText.includes('"role":"assistant"'));
  void forwardedError;
});

test("Kiro EventStream rejects an oversized declared frame before readiness", async () => {
  const executor = new KiroExecutor();
  const transformed = executor.transformEventStreamToSSE(
    buildEventStreamResponse([buildIncompleteFramePrefix(8 * 1024 * 1024 + 1, 16)]),
    "claude-sonnet-4.5"
  );
  const readiness = await ensureStreamReadiness(transformed, { timeoutMs: 100 });

  assert.equal(readiness.ok, false);
  if (readiness.ok) return;
  assert.equal(readiness.response.status, 502);
  assert.equal(readiness.code, "kiro_eventstream_frame_too_large");
  assert.equal(readiness.type, "stream_error");
});

test("Kiro EventStream rejects an incomplete frame instead of completing successfully", async () => {
  const executor = new KiroExecutor();
  const transformed = executor.transformEventStreamToSSE(
    buildEventStreamResponse([buildIncompleteFramePrefix(16)]),
    "claude-sonnet-4.5"
  );
  const readiness = await ensureStreamReadiness(transformed, { timeoutMs: 100 });

  assert.equal(readiness.ok, false);
  if (readiness.ok) return;
  assert.equal(readiness.response.status, 502);
  assert.equal(readiness.code, "kiro_eventstream_incomplete_frame");
  assert.equal(readiness.type, "stream_error");
});

test("Kiro EventStream rejects a fragmented response beyond its total byte limit", async () => {
  const executor = new KiroExecutor();
  const transformed = executor.transformEventStreamToSSE(
    buildEventStreamResponse([buildIncompleteFramePrefix(16, 4), new Uint8Array([0])]),
    "claude-sonnet-4.5",
    { maxEventStreamResponseBytes: 4 }
  );
  const readiness = await ensureStreamReadiness(transformed, { timeoutMs: 100 });

  assert.equal(readiness.ok, false);
  if (readiness.ok) return;
  assert.equal(readiness.response.status, 502);
  assert.equal(readiness.code, "kiro_eventstream_response_too_large");
  assert.equal(readiness.type, "stream_error");
});

test("Kiro EventStream rejects a fragmented incomplete frame beyond its buffer limit", async () => {
  const executor = new KiroExecutor();
  const transformed = executor.transformEventStreamToSSE(
    buildEventStreamResponse([buildIncompleteFramePrefix(16, 4), new Uint8Array([0])]),
    "claude-sonnet-4.5",
    { maxEventStreamBufferBytes: 4 }
  );
  const readiness = await ensureStreamReadiness(transformed, { timeoutMs: 100 });

  assert.equal(readiness.ok, false);
  if (readiness.ok) return;
  assert.equal(readiness.response.status, 502);
  assert.equal(readiness.code, "kiro_eventstream_buffer_too_large");
  assert.equal(readiness.type, "stream_error");
});

test("Kiro EventStream accepts one aggregate read containing multiple complete frames", async () => {
  const executor = new KiroExecutor();
  const first = buildEventFrame("contextUsageEvent", { contextUsagePercentage: 5 });
  const second = buildEventFrame("messageStopEvent", {});
  const transformed = executor.transformEventStreamToSSE(
    buildEventStreamResponse([concatArrays(first, second)]),
    "claude-sonnet-4.5",
    { maxEventStreamBufferBytes: Math.max(first.length, second.length) }
  );

  const text = await transformed.text();
  assert.match(text, /data: \[DONE\]/);
});

test("Kiro bills summed credits across metrics frames and requires metering in strict mode", async () => {
  process.env.KIRO_REQUIRE_CREDITS = "true";
  process.env.KIRO_CREDIT_PRICE_USD = "0.02";
  try {
    const executor = new KiroExecutor();
    const frames = [
      buildEventFrame("assistantResponseEvent", { content: "OK" }),
      buildEventFrame("meteringEvent", { unit: "credit", usage: 0.2 }),
      buildEventFrame("metricsEvent", { inputTokens: 100, outputTokens: 1 }),
      buildEventFrame("meteringEvent", { unit: "credit", usage: 0.3 }),
    ];
    const response = executor.transformEventStreamToSSE(
      buildEventStreamResponse(frames),
      "kiro-model"
    );
    const finish = parseSSEJsonChunks(await response.text()).find(
      (chunk) => chunk.choices?.[0]?.finish_reason
    );
    // 0.5 credits × $0.02 = $0.01 = 1e8 USD ticks; the reported tokens are kept.
    assert.equal(finish.usage.provider_credits, 0.5);
    assert.equal(finish.usage.cost_in_usd_ticks, 100_000_000);
    assert.equal(finish.usage.prompt_tokens, 100);

    const creditOnly = executor.transformEventStreamToSSE(
      buildEventStreamResponse([frames[1]]),
      "kiro-model"
    );
    const metered = parseSSEJsonChunks(await creditOnly.text()).find(
      (chunk) => chunk.choices?.[0]?.finish_reason
    );
    assert.equal(metered.usage.prompt_tokens, 0);
    assert.equal(metered.usage.provider_credits, 0.2);

    const missing = executor.transformEventStreamToSSE(
      buildEventStreamResponse(frames.slice(0, 1)),
      "kiro-model"
    );
    await assert.rejects(missing.text(), /without credit metering/);

    const malformed = executor.transformEventStreamToSSE(
      buildEventStreamResponse([buildEventFrame("meteringEvent", { unit: "token", usage: 1 })]),
      "kiro-model"
    );
    await assert.rejects(malformed.text(), /invalid credit metering/);
  } finally {
    delete process.env.KIRO_REQUIRE_CREDITS;
    delete process.env.KIRO_CREDIT_PRICE_USD;
  }
});

test("Kiro preserves required write arguments across string fragments and bills their credits", async () => {
  const executor = new KiroExecutor();
  const model = "gpt-5.6-luna";
  const args = { path: "diagnostic.txt", content: "Hello, UTF-8 ✓", i: "validate" };
  const serialized = JSON.stringify(args);
  const frames = [];
  for (let offset = 0; offset < serialized.length; offset += 3) {
    frames.push(
      buildEventFrame("toolUseEvent", {
        toolUseId: "test-write",
        name: "write",
        input: serialized.slice(offset, offset + 3),
      })
    );
  }
  frames.push(buildEventFrame("contextUsageEvent", { contextUsagePercentage: 10 }));
  frames.push(buildEventFrame("meteringEvent", { unit: "credit", usage: 0.25 }));

  const chunks = parseSSEJsonChunks(
    await executor.transformEventStreamToSSE(buildEventStreamResponse(frames), model).text()
  );
  const calls = chunks.flatMap((chunk) => chunk.choices?.[0]?.delta?.tool_calls ?? []);
  assert.deepEqual(JSON.parse(calls.map((call) => call.function?.arguments ?? "").join("")), args);

  const usage = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason)?.usage;
  const entry = getRegistryEntry("kiro");
  const contextLength =
    entry?.models?.find((m) => m.id === model)?.contextLength || entry?.defaultContextLength;
  assert.equal(usage.total_tokens, Math.floor((10 * contextLength) / 100));
  // 0.25 credits × default $0.02 = $0.005 = 5e7 USD ticks.
  assert.equal(usage.provider_credits, 0.25);
  assert.equal(usage.cost_in_usd_ticks, 50_000_000);
});

function reassembleToolArguments(chunks) {
  const perIndex = new Map();
  for (const chunk of chunks) {
    for (const call of chunk.choices?.[0]?.delta?.tool_calls ?? []) {
      perIndex.set(call.index, (perIndex.get(call.index) ?? "") + (call.function?.arguments ?? ""));
    }
  }
  return perIndex;
}

test("Kiro streams {} arguments for a tool call that carries no input (#18718)", async () => {
  const executor = new KiroExecutor();
  const response = buildEventStreamResponse([
    buildEventFrame("toolUseEvent", { toolUseId: "tool_status", name: "get_status" }),
    buildEventFrame("toolUseEvent", { toolUseId: "tool_empty", name: "list_items", input: "" }),
    buildEventFrame("toolUseEvent", {
      toolUseId: "tool_read",
      name: "read_file",
      input: { path: "/tmp/a" },
    }),
    buildEventFrame("messageStopEvent", {}),
  ]);

  const chunks = parseSSEJsonChunks(
    await executor.transformEventStreamToSSE(response, "kiro-model").text()
  );
  const args = reassembleToolArguments(chunks);

  assert.equal(args.get(0), "{}");
  assert.equal(args.get(1), "{}");
  assert.deepEqual(JSON.parse(args.get(2)), { path: "/tmp/a" });

  // The fill lands before the finish chunk, not after it.
  const finishAt = chunks.findIndex((chunk) => chunk.choices?.[0]?.finish_reason);
  const lastArgsAt = chunks.findLastIndex((chunk) => chunk.choices?.[0]?.delta?.tool_calls);
  assert.equal(chunks[finishAt].choices[0].finish_reason, "tool_calls");
  assert.ok(lastArgsAt < finishAt);
});

test("Kiro does not append {} to tool_call wrapper arguments", async () => {
  const executor = new KiroExecutor();
  const response = buildEventStreamResponse([
    buildEventFrame("toolUseEvent", {
      toolUseId: "wrapper_ok",
      name: "tool_call",
      input: { name: "mcp_search", arguments: { query: "router" } },
    }),
    buildEventFrame("messageStopEvent", {}),
  ]);

  const chunks = parseSSEJsonChunks(
    await executor.transformEventStreamToSSE(response, "kiro-model").text()
  );
  const args = reassembleToolArguments(chunks);

  assert.equal(args.size, 1);
  assert.deepEqual(JSON.parse(args.get(0)), {
    name: "mcp_search",
    arguments: { query: "router" },
  });
});

test("parallel Kiro and Amazon Q refreshes of one login send its single-use token once", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const provider of ["kiro", "amazon-q"]) {
      _clearTokenRotationMap();
      let posts = 0;
      globalThis.fetch = async () => {
        posts += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return Response.json({
          accessToken: "new-access-token",
          refreshToken: "new-refresh-token",
          expiresIn: 3600,
        });
      };
      const executor = new KiroExecutor(provider);
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          executor.refreshCredentials(
            {
              connectionId: `${provider}-parallel`,
              refreshToken: "single-use-refresh",
              providerSpecificData: { clientId: "client", clientSecret: "secret" },
            },
            null
          )
        )
      );
      assert.equal(posts, 1, provider);
      for (const result of results) assert.equal(result?.accessToken, "new-access-token");
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a re-registered Kiro client is in the tokens that are saved", async () => {
  _clearTokenRotationMap();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/client/register")) {
      return Response.json({
        clientId: "new-client",
        clientSecret: "new-secret",
        clientSecretExpiresAt: 1,
      });
    }
    if (JSON.parse(String(init?.body)).clientId !== "new-client") {
      return Response.json({ error: "invalid_client" }, { status: 400 });
    }
    return Response.json({ accessToken: "new-access-token", expiresIn: 3600 });
  };
  const saved: Array<Record<string, unknown>> = [];

  try {
    const result = await runWithOnPersist(
      async (tokens) => void saved.push(tokens),
      () =>
        new KiroExecutor().refreshCredentials(
          {
            connectionId: "kiro-reregistered",
            refreshToken: "kept-refresh",
            providerSpecificData: {
              clientId: "old-client",
              clientSecret: "old",
              region: "us-east-1",
            },
          },
          null
        )
    );
    assert.equal(saved.length, 1);
    for (const tokens of [saved[0], result]) {
      const data = tokens?.providerSpecificData as { clientId?: string; region?: string };
      assert.equal(data.clientId, "new-client");
      assert.equal(data.region, "us-east-1");
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
