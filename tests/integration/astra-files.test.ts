import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { clip, fixture, media } from "../helpers/astraWorker";

const model = "cx/gpt-6.3-astra";
const base = "http://localhost/api/v1/";
const auth = (key: string) => ({ authorization: `Bearer ${key}` });

test(
  "private multipart Files and Astra inference share an owner, never a video blob",
  { skip: !media, timeout: 65000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "astra-files-"));
    Object.assign(process.env, {
      HOME: home,
      DATA_DIR: home,
      API_KEY_SECRET: "test-only",
      REQUIRE_API_KEY: "true",
      OMNIROUTE_ASTRA_VIDEO_ENABLED: "1",
      CODEX_CLIENT_VERSION: "0.180.0",
    });
    const before = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 503 });
    const { resetDbInstance } = await import("../../src/lib/db/core.ts");
    t.after(() => {
      globalThis.fetch = before;
      resetDbInstance();
      rmSync(home, { recursive: true, force: true });
    });
    const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
    const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
    const { replaceSyncedAvailableModelsForConnection } =
      await import("../../src/lib/db/models.ts");
    const key = await createApiKey("test", "first");
    const other = await createApiKey("other", "second");
    const connection = await createProviderConnection({
      provider: "codex",
      authType: "oauth",
      name: "file-test",
      accessToken: "fixture-token",
      isActive: true,
      testStatus: "active",
      providerSpecificData: { workspaceId: "owner", planType: "plus" },
    });
    const connectionId = String(connection.id);
    await replaceSyncedAvailableModelsForConnection("codex", connectionId, [
      {
        id: "gpt-6.3-astra",
        name: "Astra",
        discoverySource: "live",
        supportedInApi: true,
        visibility: "list",
        supportsAudio: true,
        supportedThinkingEfforts: ["low", "medium", "high", "xhigh"],
      },
    ]);
    const f = await fixture(t, "normal", {
      keyId: key.id,
      connectionId,
      principalId: "p",
      workspaceId: "w",
      revision: 1,
    });
    f.policy(1, true);
    const policy = JSON.parse(
      (await import("node:fs")).readFileSync(join(f.dir, "policy"), "utf8")
    );
    policy.bindings[1].keyId = other.id;
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(f.dir, "policy"), JSON.stringify(policy), { mode: 0o600 });
    const substitute = (code: string) => `data:text/javascript,${encodeURIComponent(code)}`;
    const realWorker = new URL("../../src/lib/astraVideo/worker.ts", import.meta.url).href;
    const realGrant = new URL("../../src/lib/astraVideo/grants.ts", import.meta.url).href;
    const grant = substitute(
      `export * from "${realGrant}"; export const readAstraVideoPolicy=async()=>(${JSON.stringify(policy)});`
    );
    const adapter = substitute(
      `export * from "${realWorker}"; import {acquireAstraLease as real} from "${realWorker}";export const endpoint=${JSON.stringify(f.socket)};export const acquireAstraLease=owner=>real(owner,endpoint);`
    );
    const hooks = registerHooks({
      resolve(specifier, ctx, next) {
        if (
          specifier === "@/lib/astraVideo/grants" ||
          (specifier === "./grants" && ctx.parentURL?.includes("/astraVideo/"))
        )
          return { url: grant, shortCircuit: true };
        if (
          specifier === "@/lib/astraVideo/worker" ||
          (specifier === "./worker" && ctx.parentURL?.includes("/astraVideo/"))
        )
          return { url: adapter, shortCircuit: true };
        return next(specifier, ctx);
      },
    });
    t.after(() => hooks.deregister());
    const files = await import("../../src/app/api/v1/files/route.ts");
    const byId = await import("../../src/app/api/v1/files/[id]/route.ts");
    const content = await import("../../src/app/api/v1/files/[id]/content/route.ts");
    const responses = await import("../../src/app/api/v1/responses/route.ts");
    const chat = await import("../../src/app/api/v1/chat/completions/route.ts");
    const { getFile, getFileContent, countFiles } = await import("../../src/lib/db/files.ts");
    const upload = (body: FormData, headers: Record<string, string> = auth(key.key)) =>
      files.POST(new Request(base + "files", { method: "POST", headers, body }));
    const form = (data: Uint8Array, first = false, mime = "video/mp4") => {
      const body = new FormData();
      if (!first) body.append("purpose", "astra_video");
      body.append("file", new Blob([new Uint8Array(data)], { type: mime }), "private-name.mp4");
      if (first) body.append("purpose", "astra_video");
      return body;
    };
    const item = (id: string, as: string, method: "GET" | "DELETE") =>
      byId[method](new Request(base + "files/" + id, { method, headers: auth(as) }), {
        params: Promise.resolve({ id }),
      });
    const video = clip(f.dir, false, true);
    await t.test("file-first MP4 and WebM stay generic regardless of the Astra flag", async () => {
      const data = Buffer.concat([video, Buffer.alloc(131073, 0xab)]);
      try {
        for (const flag of ["0", "1"]) {
          process.env.OMNIROUTE_ASTRA_VIDEO_ENABLED = flag;
          for (const ext of ["mp4", "webm"]) {
            const body = new FormData();
            const type = `video/${ext}`;
            body.append("file", new Blob([new Uint8Array(data)], { type }), `generic.${ext}`);
            body.append("purpose", "user_data");
            body.append("expires_after[anchor]", "created_at");
            body.append("expires_after[seconds]", "600");
            const response = await upload(body);
            const record = await response.json();
            assert.equal(response.status, 200, JSON.stringify(record));
            assert.equal(record.purpose, "user_data");
            assert.equal(record.filename, `generic.${ext}`);
            assert.equal(getFile(record.id)?.mimeType, type);
            assert.deepEqual(getFileContent(record.id), data);
            assert.equal((await item(record.id, key.key, "DELETE")).status, 200);
          }
        }
      } finally {
        process.env.OMNIROUTE_ASTRA_VIDEO_ENABLED = "1";
      }
    });
    await t.test("file-first validation precedes worker access", async () => {
      process.env.OMNIROUTE_ASTRA_VIDEO_ENABLED = "0";
      try {
        assert.equal((await upload(form(video, true))).status, 503);
        const duplicate = form(video, true);
        duplicate.append("purpose", "user_data");
        assert.equal((await upload(duplicate)).status, 400);
        const twoFiles = form(video, true);
        twoFiles.append("file", new Blob(["duplicate"]), "b.mp4");
        assert.equal((await upload(twoFiles)).status, 400);
        assert.equal(
          (
            await upload(form(video, true), {
              ...auth(key.key),
              "content-length": String(130 * 1024 * 1024),
            })
          ).status,
          413
        );
      } finally {
        process.env.OMNIROUTE_ASTRA_VIDEO_ENABLED = "1";
      }
    });
    await t.test(
      "rejects missing auth, oversize, invalid signatures and duplicate parts before commit",
      async () => {
        assert.equal((await upload(form(video), {})).status, 401);
        assert.equal(
          (
            await upload(form(video), {
              ...auth(key.key),
              "content-length": String(130 * 1024 * 1024),
            })
          ).status,
          413
        );
        assert.equal((await upload(form(Buffer.from("not video")))).status, 415);
        const twice = form(video);
        twice.append("purpose", "astra_video");
        assert.equal((await upload(twice)).status, 400);
        const twoFiles = form(video);
        twoFiles.append("file", new Blob([new Uint8Array(video)], { type: "video/mp4" }), "b.mp4");
        assert.equal((await upload(twoFiles)).status, 400);
        assert.equal(countFiles({ purpose: "astra_video" }), 0);
      }
    );
    await t.test("chunked uploads enforce the byte cap even without Content-Length", async () => {
      const header = Buffer.from(
        '--cut\r\nContent-Disposition: form-data; name="purpose"\r\n\r\nastra_video\r\n--cut\r\nContent-Disposition: form-data; name="file"; filename="clip.mp4"\r\nContent-Type: video/mp4\r\n\r\n'
      );
      const pad = Buffer.alloc(65536);
      const cap = 128 * 1024 * 1024;
      for (const extra of [0, 1]) {
        let remaining = cap + extra - video.length;
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(header);
            c.enqueue(video);
          },
          pull(c) {
            if (remaining > 0) {
              const n = Math.min(pad.length, remaining);
              remaining -= n;
              c.enqueue(pad.subarray(0, n));
            } else {
              c.enqueue(Buffer.from("\r\n--cut--\r\n"));
              c.close();
            }
          },
        });
        const init: RequestInit & { duplex: "half" } = {
          method: "POST",
          duplex: "half",
          headers: { ...auth(key.key), "content-type": "multipart/form-data; boundary=cut" },
          body,
        };
        const response = await files.POST(new Request(base + "files", init));
        const payload = await response.json();
        assert.equal(response.status, extra ? 413 : 200, JSON.stringify(payload));
        if (!extra) {
          assert.equal(payload.bytes, cap);
          assert.equal((await item(payload.id, key.key, "DELETE")).status, 200);
        }
      }
    });
    await t.test("interrupted transfers release their workspace reservation", async () => {
      const { beginVideoUpload } = await import("../../src/lib/astraVideo/files.ts");
      const abort = new AbortController();
      const caller = { apiKey: key.key, keyId: key.id, signal: abort.signal };
      const pending = await beginVideoUpload(caller, "video/mp4", f.socket);
      try {
        await pending.write(video);
        assert.equal((await upload(form(video))).status, 429);
      } finally {
        abort.abort();
        pending.abort();
      }
      await assert.rejects(pending.commit());
    });
    const free = Buffer.alloc(17 * 1024 * 1024);
    free.writeUInt32BE(free.length);
    free.write("free", 4);
    const large = Buffer.concat([video, free]);
    const req = new Request(base + "files", {
      method: "POST",
      body: form(large, true),
      headers: auth(key.key),
    });
    t.mock.method(req, "formData", () => {
      throw new Error("must stream");
    });
    const created = await files.POST(req);
    const record = await created.json();
    assert.equal(created.status, 200, JSON.stringify(record));
    assert.match(record.id, /^file-av-[a-f0-9]{32}$/);
    assert.equal(record.bytes, large.length);
    assert.equal(record.expires_at - record.created_at, 900);
    assert.equal(record.purpose, "astra_video");
    assert.doesNotMatch(JSON.stringify(record), /private-name/);
    assert.equal(getFile(record.id), null);
    const id = record.id;
    assert.deepEqual(await (await item(id, key.key, "GET")).json(), record);
    assert.equal((await item(id, other.key, "GET")).status, 404);
    assert.equal((await item(id, other.key, "DELETE")).status, 404);
    assert.equal(
      (
        await content.GET(
          new Request(base + "files/" + id + "/content", { headers: auth(key.key) }),
          { params: Promise.resolve({ id }) }
        )
      ).status,
      404
    );
    let sends = 0;
    globalThis.fetch = async (_url, init) => {
      if (!(init?.body instanceof Uint8Array)) return new Response(null, { status: 503 });
      const text = new TextDecoder().decode(init.body);
      assert.ok(!text.includes(id));
      assert.doesNotMatch(text, /data:video|private-name/);
      const first = ++sends % 2 === 1;
      if (!first) assert.match(text, /input_audio/);
      const result = first
        ? {
            id: "fc_clip",
            type: "function_call",
            status: "completed",
            call_id: "read",
            name: "video_view",
            arguments: JSON.stringify({ start_ms: 0, end_ms: 2000, fps: "1", short_side: "256" }),
          }
        : {
            id: "msg_clip",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "verified" }],
          };
      const response = {
        id: `resp_${sends}`,
        model: "gpt-6.3-astra",
        status: "completed",
        output: [result],
        usage: { input_tokens: 7, output_tokens: 1 },
      };
      return new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    };
    const ask = (as: string, isChat = false) => {
      const part = isChat
        ? { type: "file", file: { file_id: id } }
        : { type: "input_video", file_id: id };
      const route = isChat ? chat : responses;
      return route.POST(
        new Request(base + (isChat ? "chat/completions" : "responses"), {
          method: "POST",
          headers: { ...auth(as), "content-type": "application/json" },
          body: JSON.stringify({
            model,
            stream: false,
            [isChat ? "messages" : "input"]: [{ role: "user", content: [part] }],
          }),
        })
      );
    };
    assert.equal((await ask(other.key)).status, 404);
    assert.equal(sends, 0);
    for (const isChat of [false, true]) {
      const r = await ask(key.key, isChat);
      const text = await r.text();
      assert.equal(r.status, 200, text);
      assert.match(text, /verified/);
      assert.ok(!text.includes(id));
    }
    assert.equal(sends, 4);
    const second = await upload(form(clip(f.dir, true), false, "video/webm"), {
      "x-api-key": key.key,
    });
    assert.equal(second.status, 200);
    const secondId = (await second.json()).id;
    assert.equal((await upload(form(video))).status, 429);
    assert.equal((await item(secondId, key.key, "DELETE")).status, 200);
    const lease = await f.get();
    assert.ok((await lease.probe({ file_id: id })).has_audio);
    assert.equal((await item(id, key.key, "DELETE")).status, 200);
    await assert.rejects(lease.checkpoint(), { status: 404 });
    await lease.close();
    assert.equal((await item(id, key.key, "GET")).status, 404);
    assert.equal((await ask(key.key)).status, 404);
    assert.equal(sends, 4);
    assert.equal((await item(id, key.key, "DELETE")).status, 404);
  }
);
