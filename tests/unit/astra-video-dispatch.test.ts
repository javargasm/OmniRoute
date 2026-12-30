import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";

import { CodexExecutor } from "../../open-sse/executors/codex.ts";
import { createCodexVideoTransport } from "../../open-sse/executors/codex/videoTransport.ts";
import { clearDispatcherCache } from "../../open-sse/utils/proxyDispatcher.ts";
import { proxyFetch, runCommittedWithProxyContext } from "../../open-sse/utils/proxyFetch.ts";
import { resetDbInstance } from "../../src/lib/db/core.ts";

const model = "gpt-6.3-astra";
const installation = randomUUID();
const claim = { "https://api.openai.com/auth": { chatgpt_data_residency: "eu" } };
const accessToken = `test.${Buffer.from(JSON.stringify(claim)).toString("base64url")}.fixture`;
const original = globalThis.fetch;
const transport = createCodexVideoTransport(new CodexExecutor());

test.afterEach(() => {
  globalThis.fetch = original;
});
test.after(() => {
  clearDispatcherCache();
  resetDbInstance();
});

function execute(
  session: string,
  mode = "session",
  debit = (_headers: Headers, _bytes: Uint8Array) => {}
) {
  return transport(
    {
      model,
      credentials: {
        accessToken,
        connectionId: "same",
        astraCatalog: {
          status: "available",
          id: model,
          fast: false,
          efforts: ["low", "medium", "high", "xhigh"],
        },
        providerSpecificData: {
          workspaceId: "same",
          codexInstallationId: installation,
          codexFingerprintMode: mode,
          codexPromptCacheKeyScope: "thread",
        },
      },
      clientHeaders: {
        "session-id": "external",
        "thread-id": "external",
        "x-codex-turn-state": "external",
      },
      body: {
        model,
        _nativeCodexPassthrough: true,
        input: [{ role: "user", content: "read" }],
        prompt_cache_key: session,
        client_metadata: {
          session_id: "external",
          root_turn_id: "external",
          "x-codex-turn-metadata": JSON.stringify({ thread_id: "external" }),
        },
      },
    },
    { session, authorize: async () => {}, debit }
  );
}

for (const mode of ["session", "full", "device", "off"]) {
  test(`Astra ${mode}: isolate private transaction while retaining account residency`, async () => {
    const seen: RequestInit[] = [];
    globalThis.fetch = async (_url, init) => {
      seen.push(init!);
      return Response.json({});
    };
    const first = randomUUID();
    const second = randomUUID();
    const turns = new Set<string>();
    for (const id of [first, second, first]) {
      await execute(id, mode);
      const request = seen.at(-1)!;
      const headers = new Headers(request.headers);
      const body = JSON.parse(new TextDecoder().decode(request.body as Uint8Array));
      assert.equal(headers.get("session-id"), id);
      assert.equal(headers.get("session_id"), id);
      assert.equal(body.prompt_cache_key, id);
      assert.equal(headers.get("x-codex-turn-state"), null);
      assert.equal(headers.get("x-openai-internal-codex-residency"), "eu");
      assert.equal(headers.get("chatgpt-account-id"), "same");
      assert.equal(headers.get("x-codex-installation-id"), mode === "off" ? null : installation);
      assert.doesNotMatch(JSON.stringify([Array.from(headers), body.client_metadata]), /external/);
      if (mode === "off" || mode === "device") {
        assert.equal(headers.get("thread-id"), null);
        assert.equal(body.client_metadata?.thread_id, undefined);
        continue;
      }
      assert.equal(headers.get("thread-id"), id);
      assert.equal(headers.get("x-client-request-id"), id);
      assert.equal(headers.get("x-codex-window-id"), `${id}:0`);
      const meta = JSON.parse(headers.get("x-codex-turn-metadata")!);
      assert.equal(meta.session_id, id);
      assert.equal(meta.thread_id, id);
      assert.equal(meta.window_id, `${id}:0`);
      assert.equal(meta.installation_id, installation);
      assert.ok(meta.turn_id && !turns.has(meta.turn_id));
      turns.add(meta.turn_id);
      assert.equal(body.client_metadata.session_id, id);
      assert.equal(body.client_metadata.thread_id, id);
      assert.equal(body.client_metadata.turn_id, meta.turn_id);
      assert.equal(body.client_metadata["x-codex-window-id"], meta.window_id);
      assert.equal(body.client_metadata["x-codex-installation-id"], installation);
    }
    assert.equal(seen.length, 3);
  });
}

for (const route of ["direct", "proxy", "relay"]) {
  test(`Astra ${route}: one physical attempt at most, no retry or fallback`, async (t) => {
    const keys = [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "no_proxy",
      "PROXY_STRICT_POST_REPLAY_ENABLED",
    ];
    for (const key of keys) {
      const old = process.env[key];
      delete process.env[key];
      t.after(() => {
        if (old !== undefined) process.env[key] = old;
        else delete process.env[key];
      });
    }
    const context =
      route === "direct"
        ? null
        : route === "proxy"
          ? "http://127.0.0.1:8888"
          : { type: "vercel", host: "relay.invalid", relayAuth: "fixture" };
    for (const code of ["ECONNREFUSED", "UND_ERR_SOCKET"]) {
      let debited: Uint8Array | undefined;
      let calls = 0;
      let fallback = 0;
      let uploaded = 0;
      const attempts: RequestInit[] = [];
      globalThis.fetch = (url, init) =>
        proxyFetch(url, init, {
          recordTraffic: (_proxy, delta) => {
            uploaded += delta.uploadBytes ?? 0;
          },
          undiciFetch: async (_input, options) => {
            calls++;
            attempts.push(options!);
            throw Object.assign(new Error("fetch failed"), { code });
          },
          nativeFetch: async () => {
            fallback++;
            throw new Error("unexpected native");
          },
          findWorkingProxy: async () => {
            fallback++;
            return null;
          },
        });
      await assert.rejects(
        runCommittedWithProxyContext(context, () =>
          execute(randomUUID(), "session", (_headers, bytes) => {
            assert.equal(debited, undefined);
            debited = bytes;
          })
        )
      );
      assert.equal(calls, route === "relay" ? 0 : 1);
      assert.equal(fallback, 0);
      if (route !== "relay") {
        assert.ok(debited);
        assert.equal(uploaded, debited.byteLength);
        assert.equal(attempts[0].redirect, "error");
        assert.ok(
          attempts[0].body instanceof ReadableStream,
          "Undici can replay byte arrays on HTTP 421"
        );
        assert.deepEqual(
          new Uint8Array(await new Response(attempts[0].body).arrayBuffer()),
          debited
        );
      }
    }
  });
}

test("Astra: HTTP 421 cannot replay the POST inside fetch", async (t) => {
  const received: Buffer[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(Buffer.concat(chunks));
    res.writeHead(421).end();
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  let debited: Uint8Array | undefined;
  globalThis.fetch = (_url, init) => proxyFetch(`http://127.0.0.1:${address.port}/responses`, init);
  const response = await execute(randomUUID(), "session", (_headers, bytes) => {
    debited = bytes;
  });
  await response.text();
  assert.equal(response.status, 421);
  assert.equal(received.length, 1);
  assert.deepEqual(new Uint8Array(received[0]), debited);
});
