/**
 * Kiro client identity (#19607, #21648): one Kiro IDE version for every Kiro request, a
 * machineId derived from the account, operator overrides that cannot pin a stale identity, and
 * a catalog request shaped like the Kiro IDE's own (`origin` + `profileArn`, `nextToken` pages
 * up to 10, the fixed profileArn for Builder ID and GitHub/Google logins).
 */
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";

import { KiroExecutor } from "../../open-sse/executors/kiro.ts";
import {
  getKiroAmzUserAgent,
  getKiroUserAgent,
} from "../../open-sse/config/providerHeaderProfiles.ts";
import {
  clearKiroModelCache,
  fetchKiroAvailableModels,
  KIRO_CLI_USER_AGENT,
  KIRO_CLI_X_AMZ_USER_AGENT,
} from "../../open-sse/services/kiroModels.ts";
import { discoverKiroProfileArnAcrossRegions } from "../../open-sse/services/kiroRegion.ts";
import { buildProviderHeaders } from "../../open-sse/services/provider.ts";
import { discoverKiroProfileArn, getKiroUsage } from "../../open-sse/services/usage/kiro.ts";
import {
  __getDispatcherOptionsForTest,
  __getProxyDispatcherOptionsForTest,
} from "../../open-sse/utils/proxyDispatcher.ts";
import { resetDbInstance } from "../../src/lib/db/core.ts";
import { KiroService } from "../../src/lib/oauth/services/kiro.ts";
import { validateKiroApiKeyRuntimeProbe } from "../../src/lib/providers/validation/kiro.ts";
import { KIRO_IDE_VERSION_PIN, getKiroIdeVersion } from "../../open-sse/shared/kiroIdentity.ts";
import { checkFallbackError } from "../../open-sse/services/accountFallback.ts";
import {
  classifyProviderError,
  PROVIDER_ERROR_TYPES,
} from "../../open-sse/services/errorClassifier.ts";

const account = {
  authMethod: "idc",
  clientId: "example-kiro-client",
  profileArn: "arn:aws:codewhisperer:eu-central-1:123456789012:profile/test",
};
const accessToken = "example-access-token";
const apiKey = "example-api-key";

test.after(() => resetDbInstance());

// The fork pins the Kiro CLI wire identity (KIRO_CLI_VERSION) on every Kiro endpoint; the
// SDK api name still separates the streaming and runtime clients.
function identityMatches(
  headersInit: HeadersInit | undefined,
  seed: string,
  client: "streaming" | "runtime"
): boolean {
  const headers = new Headers(headersInit);
  const api = client === "streaming" ? "codewhispererstreaming" : "codewhispererruntime";

  const agent = headers.get("user-agent") ?? "";
  return (
    headers.get("x-amz-user-agent") === getKiroAmzUserAgent(api) &&
    agent === getKiroUserAgent(api) &&
    !agent.includes(seed) &&
    !agent.includes(accessToken)
  );
}

function outdatedClient(): Response {
  return Response.json({ message: "This version of Kiro is no longer supported" }, { status: 400 });
}

test("inference and translator send the streaming identity for the authenticated account", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url, init?: RequestInit) => {
    if (!identityMatches(init?.headers, account.clientId, "streaming")) return outdatedClient();
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${accessToken}`);
    assert.equal(headers.get("tokentype"), null);
    return new Response(new Uint8Array());
  });
  const credentials = { accessToken, providerSpecificData: account };
  const executor = new KiroExecutor();
  const result = await executor.execute({ model: "auto", body: {}, stream: true, credentials });
  assert.equal(result.response.status, 200);
  await result.response.body?.cancel();
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.equal(
    identityMatches(buildProviderHeaders("kiro", credentials), account.clientId, "streaming"),
    true
  );
  assert.equal(
    identityMatches(
      executor.buildHeaders({ ...credentials, accessToken: "rotated" }),
      account.clientId,
      "streaming"
    ),
    true
  );
});

test("the live catalog advertises the runtime identity", async (t) => {
  t.after(clearKiroModelCache);
  // Catalog discovery goes through management.<region>.kiro.dev with the Kiro CLI identity.
  const fetchImpl: typeof fetch = async (_url, init) => {
    const headers = new Headers(init?.headers);
    if (
      headers.get("user-agent") !== KIRO_CLI_USER_AGENT ||
      headers.get("x-amz-user-agent") !== KIRO_CLI_X_AMZ_USER_AGENT
    )
      return outdatedClient();
    // `auto` is filtered from the catalog (INVALID_MODEL_ID upstream), so use a real model.
    return Response.json({ models: [{ modelId: "claude-sonnet-5", modelName: "Sonnet 5" }] });
  };
  const result = await fetchKiroAvailableModels({
    accessToken,
    providerSpecificData: account,
    fetchImpl,
  });
  assert.equal(result.source, "api");
  assert.equal(result.models[0].id, "claude-sonnet-5");
});

test("all three quota attempts carry the runtime identity and the external IdP token type", async (t) => {
  let accepted = 0;
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url, init?: RequestInit) => {
    if (!identityMatches(init?.headers, account.clientId, "runtime")) return outdatedClient();
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${accessToken}`);
    assert.equal(headers.get("tokentype"), "EXTERNAL_IDP");
    accepted += 1;
    if (accepted < 3) return new Response(null, { status: 404 });
    return Response.json({
      usageBreakdownList: [{ resourceType: "CREDIT", usageLimitWithPrecision: 50 }],
    });
  });
  const result = await getKiroUsage(accessToken, { ...account, authMethod: "external_idp" });
  assert.equal(fetchMock.mock.callCount(), 3);
  assert.equal(accepted, 3);
  assert.ok("quotas" in result);
  assert.deepEqual(result.quotas, {
    credit: { used: 0, total: 50, remaining: 50, resetAt: null, unlimited: false },
  });
});

test("API-key validation and inference use the key identity even when a profile is known", async (t) => {
  const operations: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const path = new URL(input).pathname;
    const client = path === "/generateAssistantResponse" ? "streaming" : "runtime";
    if (!identityMatches(init?.headers, apiKey, client)) return outdatedClient();
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${apiKey}`);
    assert.equal(headers.get("tokentype"), "API_KEY");
    operations.push(path);
    return Response.json({ profiles: [{ arn: account.profileArn }] });
  });
  const credential = await new KiroService().validateApiKey(apiKey, "eu-central-1");
  assert.equal(credential.profileArn, account.profileArn);
  const probe = await validateKiroApiKeyRuntimeProbe({
    apiKey,
    region: credential.region,
    profileArn: credential.profileArn,
  });
  assert.equal(probe.method, "kiro_generate_assistant_response");
  assert.deepEqual(operations, ["/ListAvailableModels", "/", "/generateAssistantResponse"]);
  const executor = new KiroExecutor();
  for (const key of [{ accessToken: apiKey }, { apiKey }]) {
    const headers = executor.buildHeaders({
      ...key,
      providerSpecificData: { ...account, authMethod: "api_key" },
    });
    assert.equal(identityMatches(headers, apiKey, "streaming"), true);
  }
});

test("both profile discovery paths advertise the runtime identity", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url, init?: RequestInit) => {
    if (!identityMatches(init?.headers, accessToken, "runtime")) return outdatedClient();
    return Response.json({ profiles: [{ arn: account.profileArn }] });
  });
  const acrossRegions = await discoverKiroProfileArnAcrossRegions(accessToken, "eu-central-1");
  const regional = await discoverKiroProfileArn(
    accessToken,
    "https://q.eu-central-1.amazonaws.com",
    "eu-central-1"
  );
  assert.equal(acrossRegions, account.profileArn);
  assert.equal(regional, account.profileArn);
  assert.equal(fetchMock.mock.callCount(), 2);
});

test("direct and proxied requests use the TLS library's curve and certificate defaults", () => {
  const direct = __getDispatcherOptionsForTest("oidc.us-east-1.amazonaws.com");
  const proxied = __getProxyDispatcherOptionsForTest({});
  for (const options of [direct.connect, proxied.requestTls, proxied.proxyTls]) {
    assert.ok(options);
    assert.equal(Object.hasOwn(options, "ecdhCurve"), false);
    assert.equal(Object.hasOwn(options, "rejectUnauthorized"), false);
  }
});

beforeEach(() => {
  clearKiroModelCache();
});

type HeaderMap = Record<string, string>;

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T) {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(vars)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function header(headers: HeaderMap, name: string): string | undefined {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? headers[key] : undefined;
}

const IDC_US_EAST = { authMethod: "idc", region: "us-east-1" };

async function captureExecute(
  credentials: Record<string, unknown>,
  respond: () => Response = () => new Response("ok", { status: 200 }),
  log?: { warn?: (tag: string, message: string) => void }
): Promise<Array<{ url: string; headers: HeaderMap }>> {
  const executor = new KiroExecutor();
  executor.transformEventStreamToSSE = () =>
    new Response("data: [DONE]\n\n", {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  const originalFetch = globalThis.fetch;
  const seen: Array<{ url: string; headers: HeaderMap }> = [];
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    seen.push({ url: String(url), headers: { ...((init?.headers ?? {}) as HeaderMap) } });
    return respond();
  }) as typeof fetch;
  try {
    await executor.execute({
      model: "claude-sonnet-4.5",
      body: { conversationState: {} },
      stream: true,
      credentials,
      log,
    } as Parameters<KiroExecutor["execute"]>[0]);
  } finally {
    globalThis.fetch = originalFetch;
  }
  return seen;
}

// ── version ────────────────────────────────────────────────────────────────

test("getKiroIdeVersion defaults to the pinned Kiro IDE release", async () => {
  await withEnv({ KIRO_IDE_VERSION: undefined }, () => {
    assert.equal(getKiroIdeVersion(), KIRO_IDE_VERSION_PIN);
  });
});

test("KIRO_IDE_VERSION moves the identity forward without a release", async () => {
  await withEnv({ KIRO_IDE_VERSION: "9.1.2" }, () => {
    assert.equal(getKiroIdeVersion(), "9.1.2");
  });
});

test("KIRO_IDE_VERSION at or below the pin, or malformed, is ignored", async () => {
  // Kiro only raises its floor, so an older value can only be a stale .env entry.
  for (const stale of ["0.10.32", "1.4.121", KIRO_IDE_VERSION_PIN, "latest", "1.4", " "]) {
    await withEnv({ KIRO_IDE_VERSION: stale }, () => {
      assert.equal(getKiroIdeVersion(), KIRO_IDE_VERSION_PIN, `value ${JSON.stringify(stale)}`);
    });
  }
});

// ── machineId ──────────────────────────────────────────────────────────────

// ── inference ──────────────────────────────────────────────────────────────

test("a KIRO_USER_AGENT newer than the pin is honored", async () => {
  const custom = "aws-sdk-js/1.0.0 m/E KiroIDE-9.0.0-operator";
  await withEnv({ KIRO_USER_AGENT: custom }, async () => {
    const [call] = await captureExecute({
      accessToken: "t",
      connectionId: "conn-custom",
      providerSpecificData: IDC_US_EAST,
    });
    assert.equal(header(call.headers, "User-Agent"), custom);
  });
});

test("other 400s do not log the version-gate hint", async () => {
  const warnings: string[] = [];
  await captureExecute(
    { accessToken: "t", connectionId: "conn-400", providerSpecificData: IDC_US_EAST },
    () =>
      new Response(JSON.stringify({ message: "Invalid model ID.", reason: "INVALID_MODEL_ID" }), {
        status: 400,
      }),
    { warn: (_tag, message) => warnings.push(message) }
  );
  assert.deepEqual(warnings, []);
});

test("a region-restricted model (INVALID_MODEL_ID) falls back without banning the connection", () => {
  // Claude requested from an unsupported egress region, live 2026-11-16. The same account
  // serves the model from another egress, so this must stay a no-cooldown fallback, never a ban.
  const body = {
    message: "Invalid model ID. Please select a different model to continue.",
    reason: "INVALID_MODEL_ID",
  };
  const type = classifyProviderError(400, body, "kiro");
  assert.notEqual(type, PROVIDER_ERROR_TYPES.FORBIDDEN);
  assert.notEqual(type, PROVIDER_ERROR_TYPES.ACCOUNT_DEACTIVATED);
  const fallback = checkFallbackError(400, JSON.stringify(body), 0, "claude-haiku-4.5", "kiro");
  assert.equal(fallback.shouldFallback, true);
  assert.equal(fallback.cooldownMs, 0);
  assert.notEqual(fallback.permanent, true);
});

// ── catalog ────────────────────────────────────────────────────────────────

const PROFILE_ARN = "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST";

function catalogUpstream(handler: (url: URL) => { status?: number; body: unknown }) {
  const calls: Array<{ url: URL; headers: HeaderMap }> = [];
  const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
    const parsed = new URL(String(url));
    calls.push({ url: parsed, headers: { ...((init?.headers ?? {}) as HeaderMap) } });
    const { status = 200, body } = handler(parsed);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

test("catalog follows nextToken and merges every page", async () => {
  const { calls, fetchImpl } = catalogUpstream((url) => {
    const page = Number(url.searchParams.get("nextToken") ?? "0");
    return {
      body: {
        models: [{ modelId: `model-${page}` }],
        ...(page < 2 ? { nextToken: String(page + 1) } : {}),
      },
    };
  });
  const result = await fetchKiroAvailableModels({
    accessToken: "tok",
    connectionId: "conn-pages",
    providerSpecificData: { ...IDC_US_EAST, profileArn: PROFILE_ARN },
    fetchImpl,
  });
  assert.deepEqual(
    result.models.map((m) => m.id),
    ["model-0", "model-1", "model-2"]
  );
  assert.equal(calls.length, 3);
  assert.equal(calls[2].url.searchParams.get("profileArn"), PROFILE_ARN);
});

test("catalog stops after 10 pages, like the Kiro IDE", async () => {
  let page = 0;
  const { calls, fetchImpl } = catalogUpstream(() => {
    page += 1;
    return { body: { models: [{ modelId: `model-${page}` }], nextToken: `next-${page}` } };
  });
  const result = await fetchKiroAvailableModels({
    accessToken: "tok",
    connectionId: "conn-cap",
    providerSpecificData: { ...IDC_US_EAST, profileArn: PROFILE_ARN },
    fetchImpl,
  });
  assert.equal(calls.length, 10);
  assert.equal(result.models.length, 10);
});

test("a region-filtered catalog is kept as is, with no origin-only retry", async () => {
  // Unsupported egress region, live 2026-11-16: the profileArn call answers 200 with 9 models
  // and no Claude. Re-asking without the profileArn (or with an old IDE version) would list
  // models this egress cannot call, so the short list is the answer.
  const { calls, fetchImpl } = catalogUpstream(() => ({
    body: { models: [{ modelId: "deepseek-3.2" }, { modelId: "glm-5" }] },
  }));
  const result = await fetchKiroAvailableModels({
    accessToken: "tok",
    connectionId: "conn-geo",
    providerSpecificData: { ...IDC_US_EAST, profileArn: PROFILE_ARN },
    fetchImpl,
  });
  assert.deepEqual(
    result.models.map((m) => m.id),
    ["deepseek-3.2", "glm-5"]
  );
  assert.equal(calls.length, 1);
});

/**
 * Upstream for a connection that stored no profileArn. ListAvailableProfiles answers the
 * profile; ListAvailableModels answers the IdC 400 without a profileArn, as it did live on
 * 2026-11-16 with KiroIDE-1.4.178.
 */
function profileLessUpstream() {
  const calls: Array<{ url: URL; target: string | null }> = [];
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
    const parsed = new URL(String(url));
    const target = header((init?.headers ?? {}) as HeaderMap, "x-amz-target") ?? null;
    calls.push({ url: parsed, target });
    if (target === "AmazonCodeWhispererService.ListAvailableProfiles") {
      return json(200, { profiles: [{ arn: PROFILE_ARN }] });
    }
    if (parsed.searchParams.get("profileArn") === PROFILE_ARN) {
      return json(200, { models: [{ modelId: "claude-sonnet-4.5" }] });
    }
    return json(400, { message: "Invalid profileArn.", missingPermissions: null, reason: null });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const isProfileLookup = (call: { target: string | null }) =>
  call.target === "AmazonCodeWhispererService.ListAvailableProfiles";

test("an IdC connection without a stored profileArn looks it up before listing models", async () => {
  // kiro-cli imports and some IdC logins store no profileArn. With a current Kiro IDE
  // version the origin-only call answers 400 "Invalid profileArn.", so without the lookup
  // these connections fell back to the static catalog.
  for (const authMethod of ["idc", "imported"]) {
    clearKiroModelCache();
    const { calls, fetchImpl } = profileLessUpstream();
    const result = await fetchKiroAvailableModels({
      accessToken: "tok",
      connectionId: `conn-no-arn-${authMethod}`,
      providerSpecificData: { authMethod, region: "us-east-1" },
      fetchImpl,
    });
    assert.equal(result.source, "api", `${authMethod}: ${JSON.stringify(result.failure)}`);
    assert.deepEqual(
      result.models.map((m) => m.id),
      ["claude-sonnet-4.5"]
    );
    assert.ok(calls.some(isProfileLookup), `${authMethod} must look the profile up`);
    const catalogCalls = calls.filter((call) => !isProfileLookup(call));
    assert.equal(catalogCalls[0]?.url.searchParams.get("profileArn"), PROFILE_ARN);
  }
});

test("the catalog cache is per egress: a proxy change does not serve the other egress's list", async () => {
  // Kiro filters the catalog by egress region. On the test instance a connection switched
  // its proxy back on and kept getting the 9-model list fetched without the proxy, served
  // from the 5-minute cache keyed on the connection alone.
  let egress = "us";
  const { calls, fetchImpl } = catalogUpstream(() => ({
    body: {
      models:
        egress === "us"
          ? [{ modelId: "deepseek-3.2" }, { modelId: "glm-5" }]
          : [{ modelId: "deepseek-3.2" }],
    },
  }));
  const base = {
    accessToken: "tok",
    connectionId: "conn-egress",
    providerSpecificData: { ...IDC_US_EAST, profileArn: PROFILE_ARN },
    fetchImpl,
  };
  const viaProxy = await fetchKiroAvailableModels({ ...base, egressKey: "http://127.0.0.1:7890" });
  egress = "cn";
  const direct = await fetchKiroAvailableModels({ ...base, egressKey: "direct" });
  assert.deepEqual(
    viaProxy.models.map((m) => m.id),
    ["deepseek-3.2", "glm-5"]
  );
  assert.deepEqual(
    direct.models.map((m) => m.id),
    ["deepseek-3.2"]
  );
  assert.equal(calls.length, 2, "each egress must fetch its own catalog");

  // The same egress is still served from the cache.
  await fetchKiroAvailableModels({ ...base, egressKey: "direct" });
  assert.equal(calls.length, 2);
});

// ── inference profileArn ───────────────────────────────────────────────────

test("inference sends the Kiro IDE's fixed profileArn for logins that store none", async () => {
  // Live 2026-11-16, Builder ID token, US egress, invalid model id: every host
  // (runtime.us-east-1.kiro.dev, codewhisperer.us-east-1, q.us-east-1) with KiroIDE-1.4.121 or
  // 1.4.178 answers 400 "profileArn is required for this request." without a profileArn and
  // passes that check (400 INVALID_MODEL_ID) with the BuilderId fixed ARN. In the dashboard
  // every test message from the Builder ID connection failed with that 400.
  const { buildKiroPayload } = await import("../../open-sse/translator/request/openai-to-kiro.ts");
  const BUILDER_ID_ARN = "arn:aws:codewhisperer:us-east-1:638616132270:profile/AAAACCCCXXXX";
  const SOCIAL_ARN = "arn:aws:codewhisperer:us-east-1:699475941385:profile/EHGA3GRVQMUK";
  const body = { messages: [{ role: "user", content: "ping" }] };
  const cases: Array<{ psd: Record<string, unknown>; expected: string | undefined }> = [
    { psd: { authMethod: "builder-id", region: "us-east-1" }, expected: BUILDER_ID_ARN },
    { psd: { authMethod: "imported", provider: "Github" }, expected: SOCIAL_ARN },
    { psd: { authMethod: "imported", provider: "Google" }, expected: SOCIAL_ARN },
    // Manual token import of a social login (#23126).
    { psd: { authMethod: "imported", provider: "Imported" }, expected: SOCIAL_ARN },
    // A stored profileArn always wins.
    {
      psd: { authMethod: "imported", provider: "Github", profileArn: PROFILE_ARN },
      expected: PROFILE_ARN,
    },
    { psd: { authMethod: "builder-id", profileArn: PROFILE_ARN }, expected: PROFILE_ARN },
    // Logins bound to their own profile get no fixed one.
    { psd: { authMethod: "idc", region: "us-east-1" }, expected: undefined },
    { psd: { authMethod: "api_key", region: "us-east-1" }, expected: undefined },
    { psd: { authMethod: "external_idp", region: "us-east-1" }, expected: undefined },
  ];
  for (const { psd, expected } of cases) {
    const payload = buildKiroPayload("deepseek-3.2", body, true, {
      providerSpecificData: psd,
    }) as { profileArn?: string };
    assert.equal(payload.profileArn, expected, JSON.stringify(psd));
  }
});

// ── usage / profile discovery ──────────────────────────────────────────────
