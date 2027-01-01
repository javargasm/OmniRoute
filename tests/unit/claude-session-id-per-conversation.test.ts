/**
 * Real Claude Code CLI (2.1.337, REA: `Jt()` → `id: RCr() ?? jCe()`, rotated by
 * `/clear`/resume) mints one session UUID per CLI conversation and sends the same value
 * in `X-Claude-Code-Session-Id` and `metadata.user_id.session_id`.
 *
 * OmniRoute used to key the synthesized session id on the OAuth access token, so every
 * client conversation and every API key routed to a seat shared ONE session id for the
 * token's lifetime (~8h). Production logs showed 5–30 unrelated conversations and up to
 * 3 API keys inside a single session id — a shape the real CLI never produces.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { DefaultExecutor } from "../../open-sse/executors/default.ts";
import { getSessionId } from "../../open-sse/executors/claudeIdentity.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const realFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = realFetch;
});

type Captured = { headers: Record<string, string>; body: Record<string, unknown> };

function stubAnthropic(): Captured[] {
  const captured: Captured[] = [];
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("/api/claude_cli/bootstrap")) {
      return new Response(JSON.stringify({ oauth_account: { account_uuid: "acct-uuid-1" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    captured.push({
      headers: (init?.headers as Record<string, string>) || {},
      body: JSON.parse(String(init?.body ?? "{}")),
    });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return captured;
}

async function send(
  conversationId: string | null,
  token = "sk-ant-oat-session-test",
  connectionId = "seat-1"
) {
  const executor = new DefaultExecutor("claude");
  await executor.execute({
    model: "claude-sonnet-5-5",
    body: {
      model: "claude-sonnet-5-5",
      max_tokens: 64,
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    },
    stream: false,
    credentials: {
      accessToken: token,
      connectionId,
      providerSpecificData: { cliUserID: "a".repeat(64), accountUUID: "acct-uuid-1" },
    },
    conversationId,
  } as never);
}

function sessionOf(c: Captured): { header: string; meta: string } {
  const meta = JSON.parse(String((c.body.metadata as { user_id: string }).user_id)) as {
    session_id: string;
  };
  return { header: c.headers["X-Claude-Code-Session-Id"], meta: meta.session_id };
}

test("different conversations on the same seat get different session ids", async () => {
  const captured = stubAnthropic();
  await send("conv_aaaaaaaa-0000-4000-8000-000000000001");
  await send("conv_bbbbbbbb-0000-4000-8000-000000000002");

  assert.equal(captured.length, 2);
  const a = sessionOf(captured[0]);
  const b = sessionOf(captured[1]);
  assert.match(a.header, UUID_RE);
  assert.match(b.header, UUID_RE);
  assert.notEqual(a.header, b.header, "two conversations must not share one session id");
});

test("every turn of one conversation keeps the same session id in header and metadata", async () => {
  const captured = stubAnthropic();
  const conv = "conv_cccccccc-0000-4000-8000-000000000003";
  await send(conv);
  await send(conv);

  const first = sessionOf(captured[0]);
  const second = sessionOf(captured[1]);
  assert.equal(first.header, first.meta, "header and metadata.user_id.session_id must match");
  assert.equal(first.header, second.header, "turns of one conversation share the session id");
});

test("conversation session id survives an OAuth token refresh", async () => {
  const captured = stubAnthropic();
  const conv = "conv_dddddddd-0000-4000-8000-000000000004";
  await send(conv, "sk-ant-oat-before-refresh");
  await send(conv, "sk-ant-oat-after-refresh");

  assert.equal(sessionOf(captured[0]).header, sessionOf(captured[1]).header);
});

test("the same conversation id on two seats yields different session ids", async () => {
  const captured = stubAnthropic();
  const conv = "conv_eeeeeeee-0000-4000-8000-000000000005";
  await send(conv, "sk-ant-oat-seat-a", "seat-a");
  const executor = new DefaultExecutor("claude");
  await executor.execute({
    model: "claude-sonnet-5-5",
    body: {
      model: "claude-sonnet-5-5",
      max_tokens: 64,
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    },
    stream: false,
    credentials: {
      accessToken: "sk-ant-oat-seat-b",
      connectionId: "seat-b",
      providerSpecificData: { cliUserID: "b".repeat(64), accountUUID: "acct-uuid-2" },
    },
    conversationId: conv,
  } as never);

  assert.notEqual(sessionOf(captured[0]).header, sessionOf(captured[1]).header);
});

test("without a conversation id the per-token fallback is unchanged", async () => {
  const captured = stubAnthropic();
  const token = "sk-ant-oat-no-conversation";
  await send(null, token);
  assert.equal(sessionOf(captured[0]).header, getSessionId(token));
});
