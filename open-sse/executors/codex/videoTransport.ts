import type { CodexClientIdentity } from "../../config/codexIdentity.ts";
import type { AstraVideoTransport } from "../../services/astraVideo/loop.ts";
import { isCodexPatCredentials } from "../../services/codexAccountHeaders.ts";
import { errorResponse } from "../../utils/error.ts";
import {
  PROXY_FETCH_SINGLE_ATTEMPT,
  type FetchWithDispatcherOptions,
} from "../../utils/proxyFetchTransportSupport.ts";
import type { CodexExecutor } from "../codex.ts";
import { assertDispatchUrlAllowed } from "../dispatchPin.ts";
import { isAstraRequest } from "./astraPolicy.ts";

export function createCodexVideoTransport(executor: CodexExecutor): AstraVideoTransport {
  return async (input, dispatch) => {
    const prepared = await executor.prepareCodexRequest({
      ...input,
      stream: true,
      credentials: {
        ...input.credentials,
        requestEndpointPath: "/v1/responses",
        providerSpecificData: {
          ...input.credentials.providerSpecificData,
          preserveEncryptedReasoning: true,
        },
      },
    });
    if ("response" in prepared) return prepared.response;
    const { nextInput, appServerRequired } = prepared;
    const { credentials } = nextInput;
    if (
      !isAstraRequest(input.model) ||
      appServerRequired ||
      isCodexPatCredentials(credentials) ||
      !credentials.accessToken ||
      credentials.apiKey ||
      credentials.providerSpecificData?.codexTransport === "websocket"
    ) {
      return errorResponse(400, "Astra video requires Codex OAuth HTTP.");
    }
    const url = executor.buildUrl(input.model, true, 0, credentials);
    if (url !== "https://chatgpt.com/backend-api/codex/responses")
      throw new Error("Invalid Astra endpoint");
    assertDispatchUrlAllowed("codex", url);
    // This transaction owns the conversation, not the shared OAuth account.
    // Preserve device policy, installation, per-turn IDs and residency.
    const identity = credentials.providerSpecificData?.codexClientIdentity as
      CodexClientIdentity | undefined;
    const privateCredentials = {
      ...credentials,
      providerSpecificData: {
        ...credentials.providerSpecificData,
        codexOriginalIdentityHeaders: null,
        codexTurnStateEcho: null,
        codexClientIdentity: identity && {
          ...identity,
          sessionId: dispatch.session,
          clientSessionId: dispatch.session,
          threadId: dispatch.session,
          windowId: `${dispatch.session}:0`,
        },
      },
    };
    const privateBody: Record<string, unknown> = {
      ...(nextInput.body as Record<string, unknown>),
      prompt_cache_key: dispatch.session,
    };
    delete privateBody.client_metadata;
    const headers = new Headers(
      executor.buildHeaders(privateCredentials, true, null, input.model, undefined, privateBody)
    );
    const wire = executor.transformRequest(input.model, privateBody, true, privateCredentials);
    // The generic stateless sanitizer drops function IDs. These belong to this private replay.
    const replay = (nextInput.body as Record<string, unknown>).input;
    if (Array.isArray(wire.input) && Array.isArray(replay)) {
      for (const [index, item] of wire.input.entries()) {
        const source = replay[index];
        if (
          item?.type === "function_call" &&
          item.call_id === source?.call_id &&
          typeof source.id === "string" &&
          /^fc_[a-zA-Z0-9_-]{1,61}$/.test(source.id)
        )
          item.id = source.id;
      }
    }
    const bytes = new TextEncoder().encode(JSON.stringify(wire));
    await dispatch.authorize();
    input.signal?.throwIfAborted();
    dispatch.debit(headers, bytes);
    const options: FetchWithDispatcherOptions = {
      [PROXY_FETCH_SINGLE_ATTEMPT]: true,
      method: "POST",
      headers,
      body: bytes,
      redirect: "error",
      cache: "no-store",
      signal: input.signal,
    };
    return fetch(url, options);
  };
}
