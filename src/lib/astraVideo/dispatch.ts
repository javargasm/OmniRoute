import { randomUUID } from "node:crypto";
import { z } from "zod";
import { scopeCodexServiceTierDefault } from "@omniroute/open-sse/config/codexServiceTierModels.ts";
import { resolveCodexAdvertisedVersion } from "@omniroute/open-sse/config/codexClient.ts";
import type { ProviderCredentials } from "@omniroute/open-sse/executors/base.ts";
import { validateAstraRequest } from "@omniroute/open-sse/executors/codex/astraPolicy.ts";
import { isCodexAppServerRequired } from "@omniroute/open-sse/executors/codex/appServerTransport.ts";
import { handleChatCore } from "@omniroute/open-sse/handlers/chatCore.ts";
import { isCodexPatCredentials } from "@omniroute/open-sse/services/codexAccountHeaders.ts";
import {
  astraVideoAccountId,
  videoErrorStatus,
  type AstraVideoJob,
} from "@omniroute/open-sse/services/astraVideo/loop.ts";
import {
  runCommittedWithProxyContext,
  resolveProxyForRequest,
  getActiveProxyContext,
} from "@omniroute/open-sse/utils/proxyFetch.ts";
import { isRelayType } from "@omniroute/open-sse/utils/relayProxyTypes.ts";
import { errorResponse } from "@omniroute/open-sse/utils/error.ts";
import {
  captureCodexConnectionFence,
  isCodexConnectionFenceCurrent,
} from "@/lib/db/codexConnectionFences";
import { toProviderConnection } from "@/lib/db/providers/lazyConnectionView";
import { getProviderConnectionById } from "@/lib/db/providers";
import {
  getApiKeyCodexServiceTier,
  withApiKeyCodexServiceMode,
} from "@/lib/providers/codexApiKeyServiceMode";
import { getCodexRequestDefaults } from "@/lib/providers/requestDefaults";
import { authorizeRequiredApiKeyStream } from "@/shared/utils/requiredApiKeyTransport";
import { checkAndRefreshToken } from "@/sse/services/tokenRefresh";
import { refreshAstraCatalog, selectedAstraCatalog } from "@/sse/services/astraInventory";
import type { ReservedVideo } from "./admission";
import {
  type AstraVideoGrant,
  isLiveAstraVideoKey,
  readAstraVideoPolicy,
  resolveAstraVideoGrant,
} from "./grants";
import { astraVideoOptions } from "./options";
import { acquireAstraLease, AstraWorkerError } from "./worker";

type Dispatch = {
  route: { level: string; proxy: unknown } | null;
  video: ReservedVideo;
  grant: AstraVideoGrant;
  apiKey: string;
  model: string;
  credentials: ProviderCredentials;
  body: Record<string, unknown>;
  signal?: AbortSignal;
  apiKeyTier?: string;
  clientHeaders?: Record<string, string>;
};
const promptSchema = z.tuple([z.object({ role: z.literal("user"), content: z.string().min(1) })]);

export async function dispatchAstraVideo(input: Dispatch): Promise<Response> {
  try {
    const { route } = input;
    // A null result means proxy resolution failed open, not an explicit direct route.
    const unsafe = () => errorResponse(503, "Astra video requires a safe single-attempt transport");
    if (!route || (!route.proxy && route.level !== "direct")) return unsafe();
    const rejection = await authorizeRequiredApiKeyStream(input.signal);
    if (rejection) return rejection;
    return await runCommittedWithProxyContext(route.proxy, () => {
      const context = getActiveProxyContext();
      const target = resolveProxyForRequest("https://chatgpt.com/backend-api/codex/responses");
      if (
        context &&
        typeof context === "object" &&
        "type" in context &&
        isRelayType(String(context.type).toLowerCase())
      )
        return unsafe();
      if (
        (route.proxy && target.source !== "context") ||
        (target.source !== "direct" && !target.proxyUrl)
      )
        return unsafe();
      return executeAstraVideo(input);
    });
  } catch (error) {
    return errorResponse(videoErrorStatus(error, 503), "Astra video unavailable");
  }
}

async function executeAstraVideo({
  video,
  grant,
  apiKey,
  model,
  credentials,
  body,
  signal,
  apiKeyTier,
  clientHeaders,
}: Dispatch): Promise<Response> {
  const prompt = promptSchema.safeParse(body.messages ?? body.input);
  if (!prompt.success) return errorResponse(400, "Invalid Astra video prompt");
  const { connectionId } = credentials;
  const accountId = astraVideoAccountId(credentials);
  const denied = () => errorResponse(403, "Astra video authorization failed");
  if (
    !accountId ||
    !connectionId ||
    !grant.connectionIds.includes(connectionId) ||
    !credentials.accessToken ||
    isCodexPatCredentials(credentials)
  )
    return denied();
  const original = captureCodexConnectionFence(credentials, connectionId);
  if (!original) return denied();
  const controller = new AbortController();
  const lifecycle = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let fence = original;
  async function authorize(connection: string, account: string) {
    const current = resolveAstraVideoGrant(await readAstraVideoPolicy(), grant.keyId);
    const active = await getProviderConnectionById(connection);
    if (
      process.env.OMNIROUTE_ASTRA_VIDEO_ENABLED !== "1" ||
      lifecycle.aborted ||
      connection !== connectionId ||
      account !== accountId ||
      !active?.isActive ||
      active.provider !== "codex" ||
      astraVideoAccountId(toProviderConnection(active)) !== accountId ||
      !current ||
      current.revision !== grant.revision ||
      current.audio !== grant.audio ||
      current.principalId !== grant.principalId ||
      current.workspaceId !== grant.workspaceId ||
      !current.connectionIds.includes(connection) ||
      !(await isLiveAstraVideoKey(apiKey, grant.keyId, connection)) ||
      !isCodexConnectionFenceCurrent(fence)
    ) {
      const denied = new AstraWorkerError(403);
      controller.abort(denied);
      throw denied;
    }
  }
  await authorize(connectionId, accountId);
  const refreshed = withApiKeyCodexServiceMode(
    "codex",
    await checkAndRefreshToken("codex", credentials),
    apiKeyTier
  );
  const next = captureCodexConnectionFence(refreshed, connectionId);
  if (
    !next ||
    next.ownerEpoch !== original.ownerEpoch ||
    refreshed.connectionId !== connectionId ||
    astraVideoAccountId(refreshed) !== accountId ||
    isCodexPatCredentials(refreshed)
  )
    return denied();
  fence = next;
  await authorize(connectionId, accountId);
  // Rotation changes the catalog fingerprint even when the OAuth owner is unchanged.
  if (next.credentialRevision !== original.credentialRevision) {
    const active = toProviderConnection(await getProviderConnectionById(connectionId));
    if (
      !active.isActive ||
      active.id !== connectionId ||
      active.provider !== "codex" ||
      astraVideoAccountId(active) !== accountId
    )
      return denied();
    const snapshot = await selectedAstraCatalog(
      active,
      model,
      resolveCodexAdvertisedVersion(clientHeaders)
    );
    if (
      !snapshot.astraCatalog ||
      snapshot.astraCatalog.id !== credentials.astraCatalog?.id ||
      !isCodexConnectionFenceCurrent(next)
    )
      return denied();
    refreshed.astraCatalog = snapshot.astraCatalog;
  }
  await refreshAstraCatalog(refreshed, connectionId);
  const options = astraVideoOptions(body);
  if (!options) return errorResponse(400, "Invalid Astra video options");
  const defaults = getCodexRequestDefaults(refreshed.providerSpecificData);
  const invalid = validateAstraRequest(
    { model, body: { model, ...options }, credentials: refreshed, stream: true, clientHeaders },
    isCodexAppServerRequired(refreshed),
    getApiKeyCodexServiceTier(refreshed),
    defaults.reasoningEffort,
    scopeCodexServiceTierDefault(defaults.serviceTier, model)
  );
  if (invalid) return errorResponse(400, invalid);
  const lease = await acquireAstraLease({
    keyId: grant.keyId,
    principalId: grant.principalId,
    workspaceId: grant.workspaceId,
    revision: grant.revision,
    connectionId,
    signal: lifecycle,
  });
  let bytes: Buffer | undefined;
  let checking = false;
  const timer = setInterval(() => {
    if (checking) return;
    checking = true;
    void authorize(connectionId, accountId)
      .catch(() => controller.abort())
      .finally(() => {
        checking = false;
      });
  }, 1000);
  let retained = false;
  const dispose = async () => {
    clearInterval(timer);
    try {
      await lease.close();
    } finally {
      controller.abort();
    }
  };
  try {
    await authorize(connectionId, accountId);
    let source: AstraVideoJob["source"];
    if (typeof video.source === "string") {
      const encoded = video.source.slice(video.source.indexOf(",") + 1);
      if (encoded.length > Math.ceil((16 * 1024 * 1024) / 3) * 4)
        return errorResponse(413, "Video too large");
      bytes = Buffer.from(encoded, "base64");
      if (bytes.length > 16 * 1024 * 1024) return errorResponse(413, "Video too large");
      if (!bytes.length || bytes.toString("base64") !== encoded)
        return errorResponse(400, "Malformed video data");
      source = bytes;
    } else source = video.source;
    const job: AstraVideoJob = {
      prompt: prompt.data[0].content,
      audioAllowed: grant.audio,
      onText: video.publication.onText,
      options,
      interval: video.interval,
      source,
      lease,
      authorize,
      signal: AbortSignal.any([lifecycle, lease.signal]),
    };
    const result = await handleChatCore({
      body,
      modelInfo: { provider: "codex", model },
      credentials: refreshed,
      connectionId,
      apiKeyInfo: { id: grant.keyId },
      astraVideo: job,
      log: null,
      onCredentialsRefreshed: null,
      onRequestSuccess: null,
      onStreamFailure: null,
      onDisconnect: null,
      clientRawRequest: null,
      userAgent: null,
      comboName: null,
      sessionAffinityKey: randomUUID(),
      skipUpstreamRetry: true,
      nonReplayableRequest: true,
    });
    if (result?.success && result.response) {
      retained = video.publication.retain({
        authorize: async () => {
          await lease.checkpoint();
          await authorize(connectionId, accountId);
          lease.signal.throwIfAborted();
        },
        dispose,
      });
      if (!retained) return errorResponse(503, "Astra video publication unavailable");
    }
    return result?.response ?? errorResponse(502, "Astra video failed");
  } finally {
    bytes?.fill(0);
    if (!retained) await dispose();
  }
}
