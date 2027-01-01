import assert from "node:assert/strict";
import test from "node:test";
import "../_setup/isolateDataDir.ts";
import { parseReservedVideo } from "../../src/lib/astraVideo/admission.ts";
import { hasVideoAttachment } from "../../src/lib/astraVideo/detect.ts";

const clip = { type: "input_video", video_url: "data:video/mp4;base64,AQID" };
const interval = { start_ms: 5, end_ms: 1000 };
const model = "cx/gpt-6.3-astra";
const prompt = "Don't inspect every frame. No necesito cada fotograma.";
const input = [{ role: "user", content: [{ type: "input_text", text: prompt }, clip] }];

test("video carriers and malformed attachments are detected in media slots", () => {
  for (const part of [
    clip,
    { type: "video_url", video_url: { url: "https://example.invalid" } },
    { type: "file", file: { file_data: clip.video_url } },
    { type: "input_video_reference" },
    { type: "INPUT_VIDEO" },
    { video_url: null },
    { source: { media_type: "video/mp4" } },
    { inline_data: { mime_type: "video/webm" } },
    { type: "input_text", text: `  ${clip.video_url}` },
    clip.video_url,
  ]) {
    assert.ok(hasVideoAttachment({ messages: [{ role: "user", content: [part] }] }));
    assert.ok(hasVideoAttachment({ input: [part] }));
  }
  assert.ok(
    hasVideoAttachment({ contents: [{ parts: [{ fileData: { mimeType: "video/mp4" } }] }] })
  );
  assert.ok(hasVideoAttachment({ input: [{ type: "function_call_output", output: [clip] }] }));
  assert.ok(hasVideoAttachment({ messages: [{ attachments: [clip] }] }));
});

test("tool content lists retain untyped video carriers while JSON results stay opaque", () => {
  for (const part of [
    { video_url: clip.video_url },
    { source: { media_type: "video/mp4" } },
    clip.video_url,
  ]) {
    assert.ok(hasVideoAttachment({ messages: [{ role: "tool", content: [part] }] }));
    assert.ok(
      hasVideoAttachment({ messages: [{ content: [{ type: "tool_result", content: [part] }] }] })
    );
  }
  assert.ok(hasVideoAttachment({ messages: [{ role: "tool", attachments: [clip] }] }));
  assert.equal(
    hasVideoAttachment({
      messages: [{ role: "tool", content: [{ type: "json", video_url: clip.video_url }] }],
    }),
    false
  );
});

test("JSON results, schema fields, metadata and tool arguments are not attachments", () => {
  const result = { video_url: clip.video_url, mime_type: "video/mp4" };
  const schema = { type: "object", properties: { video_url: { type: "string" } } };
  for (const body of [
    { metadata: clip, input: "What is input_video?" },
    { messages: [{ role: "user", content: [{ type: "text", text: "hello", metadata: clip }] }] },
    { response_format: { type: "json_schema", json_schema: { schema } } },
    { text: { format: { schema } }, tools: [{ parameters: schema }] },
    { input: [{ type: "function_call", arguments: result }] },
    { input: [{ type: "function_call_output", output: [result, { type: "record", ...result }] }] },
    { input: [{ type: "function_call_output", output: result }] },
    { messages: [{ role: "tool", content: result }] },
    { messages: [{ content: [{ type: "tool_result", content: result }] }] },
    { messages: [{ content: [{ type: "json", content: result }] }] },
  ])
    assert.equal(hasVideoAttachment(body), false);
});

test("coverage is explicit, private and backwards compatible with video_interval", () => {
  for (const options of [
    {},
    { video_coverage: "overview" },
    { video_interval: interval },
    { video_coverage: "interval", video_interval: interval },
  ]) {
    const parsed = parseReservedVideo({ input, ...options }, model);
    assert.ok(!(parsed instanceof Response));
    assert.deepEqual(parsed.video.interval, options.video_interval);
    assert.deepEqual(parsed.body.input, [{ role: "user", content: prompt }]);
    assert.ok(!("video_coverage" in parsed.body || "video_interval" in parsed.body));
  }
});

test("unsupported exhaustive sampling returns 422; malformed controls return 400", () => {
  for (const options of [
    { video_coverage: "exhaustive" },
    { video_coverage: "exhaustive", video_interval: interval },
    { video_coverage: "interval" },
    { video_coverage: "overview", video_interval: interval },
    { video_coverage: "all" },
    { video_coverage: null },
    { video_coverage: { mode: "interval" } },
    { video_interval: { ...interval, start_ms: 0.5 } },
    { video_interval: { ...interval, end_ms: 5 } },
    { video_interval: { ...interval, extra: true } },
  ]) {
    const parsed = parseReservedVideo({ messages: input, ...options }, model);
    assert.ok(parsed instanceof Response);
    assert.equal(parsed.status, options.video_coverage === "exhaustive" ? 422 : 400);
  }
});

test("late intervals are legal up to the five-minute boundary, never beyond", () => {
  const body = {
    model,
    input,
    video_coverage: "interval",
    video_interval: { start_ms: 299000, end_ms: 300000 },
  };
  assert.ok(!(parseReservedVideo(body, model) instanceof Response));
  const rejected = parseReservedVideo(
    { ...body, video_interval: { ...body.video_interval, end_ms: 300001 } },
    model
  );
  assert.ok(rejected instanceof Response);
  assert.equal(rejected.status, 400);
});

test("local file references stay private and cannot be combined with other sources", () => {
  const file_id = `file-av-${"a".repeat(32)}`;
  for (const part of [
    { type: "input_video", file_id },
    { type: "input_video_reference", file_id },
    { type: "input_file", file_id },
    { type: "file", file: { file_id } },
  ]) {
    const body = { input: [{ role: "user", content: [part] }] };
    assert.ok(hasVideoAttachment(body));
    const parsed = parseReservedVideo(body, model);
    assert.ok(!(parsed instanceof Response));
    assert.deepEqual(parsed.video.source, { file_id });
    assert.ok(!JSON.stringify(parsed.body).includes(file_id));
  }
  for (const part of [
    { type: "input_video", file_id: "file-other" },
    { ...clip, file_id },
    { type: "input_video", file_id: "../../file-av-invalid" },
  ]) {
    assert.ok(
      parseReservedVideo({ input: [{ role: "user", content: [part] }] }, model) instanceof Response
    );
  }
  assert.equal(
    hasVideoAttachment({ input: [{ type: "input_file", file_id: "file-ordinary" }] }),
    false
  );
});
