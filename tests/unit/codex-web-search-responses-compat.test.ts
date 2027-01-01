import assert from "node:assert/strict";
import test from "node:test";
import { normalizeCodexTools } from "../../open-sse/executors/codex/tools.ts";
import { sanitizeResponsesApiResponse } from "../../open-sse/handlers/responseSanitizer.ts";

test("normalizeCodexTools drops empty or unsupported web_search filters", () => {
  const body = {
    tools: [
      { type: "web_search", filters: {} },
      { type: "web_search", filters: { allowed_domains: [] } },
      { type: "web_search", filters: { excluded_domains: ["evil.com"] } },
      { type: "web_search_preview", filters: null },
    ],
  };

  normalizeCodexTools(body);

  assert.deepEqual(body.tools, [
    { type: "web_search" },
    { type: "web_search" },
    { type: "web_search" },
    { type: "web_search_preview" },
  ]);
});

test("normalizeCodexTools preserves non-empty allowed_domains and strips excluded_domains", () => {
  const body = {
    tools: [
      {
        type: "web_search",
        search_context_size: "medium",
        filters: {
          allowed_domains: [" iana.org ", "", "example.com"],
          excluded_domains: ["evil.com"],
        },
      },
    ],
  };

  normalizeCodexTools(body);

  assert.deepEqual(body.tools, [
    {
      type: "web_search",
      search_context_size: "medium",
      filters: {
        allowed_domains: ["iana.org", "example.com"],
      },
    },
  ]);
});

test("sanitizeResponsesApiResponse preserves or defaults status on Responses message output items", () => {
  const withStatus = sanitizeResponsesApiResponse({
    id: "resp_1",
    object: "response",
    status: "completed",
    output: [
      {
        id: "ws_1",
        type: "web_search_call",
        status: "completed",
        action: { type: "search", query: "iana example.com" },
      },
      {
        id: "msg_1",
        type: "message",
        role: "assistant",
        status: "completed",
        phase: "final_answer",
        content: [{ type: "output_text", text: "Result", annotations: [] }],
      },
    ],
  }) as { output: Array<Record<string, unknown>> };

  assert.equal(withStatus.output[1].status, "completed");
  assert.equal(withStatus.output[1].phase, "final_answer");

  const withoutStatus = sanitizeResponsesApiResponse({
    id: "resp_2",
    object: "response",
    status: "incomplete",
    output: [
      {
        id: "msg_2",
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Partial", annotations: [] }],
      },
    ],
  }) as { output: Array<Record<string, unknown>> };

  assert.equal(withoutStatus.output[0].status, "incomplete");

  const fromChat = sanitizeResponsesApiResponse({
    id: "chatcmpl_1",
    object: "chat.completion",
    model: "test",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
  }) as { output: Array<Record<string, unknown>> };

  assert.equal(fromChat.output[0].status, "completed");
});
