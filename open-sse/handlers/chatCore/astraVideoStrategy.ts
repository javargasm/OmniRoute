import { hasVideoAttachment, isCodexAstra } from "@/lib/astraVideo/detect";
import type { ProviderCredentials } from "../../executors/base.ts";
import { CodexExecutor } from "../../executors/codex.ts";
import { createCodexVideoTransport } from "../../executors/codex/videoTransport.ts";
import { getExecutor } from "../../executors/index.ts";
import {
  runAstraVideo,
  videoErrorStatus,
  type AstraVideoJob,
} from "../../services/astraVideo/loop.ts";
import { VideoFailure } from "../../services/astraVideo/turn.ts";
import {
  isCodexConnectionFenceCurrent,
  type CodexConnectionFence,
} from "../../services/codexAccount/fences.ts";
import { createErrorResult } from "../../utils/error.ts";
import {
  recordNonStreamingUsageStats,
  type RecordNonStreamingUsageStatsContext,
} from "./nonStreamingUsageStats.ts";
import { resolveEffectiveServiceTier } from "./serviceTier.ts";

type AstraRoute = {
  modelInfo: { provider: string; model: string };
  body: unknown;
  astraVideo?: AstraVideoJob;
  isCombo?: boolean;
  videoBridgeLog?: unknown;
};

export function rejectInvalidAstraRoute(args: AstraRoute) {
  const astraTarget = isCodexAstra(args.modelInfo?.provider, args.modelInfo?.model);
  if (
    args.astraVideo
      ? !astraTarget || args.isCombo
      : astraTarget && (args.videoBridgeLog || hasVideoAttachment(args.body))
  )
    return createErrorResult(503, "Astra video requires a reserved OAuth request.");
  return null;
}

export async function executeAstraVideoStrategy(
  args: {
    modelInfo: AstraRoute["modelInfo"];
    connectionId: string;
    credentials: ProviderCredentials;
    apiKeyInfo?: RecordNonStreamingUsageStatsContext["apiKeyInfo"];
  },
  job: AstraVideoJob,
  fence: CodexConnectionFence | null
) {
  if (!args.apiKeyInfo?.id) return createErrorResult(401, "Astra video requires authentication.");
  if (!fence || fence.connectionId !== args.connectionId)
    return createErrorResult(403, "Astra video account unavailable.");
  const settled = new Set<string>();
  try {
    const executor = await getExecutor("codex");
    if (!(executor instanceof CodexExecutor))
      return createErrorResult(503, "Codex video transport unavailable.");
    const answer = await runAstraVideo({
      job,
      transport: createCodexVideoTransport(executor),
      model: args.modelInfo.model,
      credentials: args.credentials,
      connectionId: args.connectionId,
      current: () => isCodexConnectionFenceCurrent(fence),
      settle(sendId, usage, startTime, tier) {
        if (settled.has(sendId)) return;
        settled.add(sendId);
        recordNonStreamingUsageStats(usage, {
          provider: "codex",
          model: args.modelInfo.model,
          connectionId: args.connectionId,
          apiKeyInfo: args.apiKeyInfo,
          startTime,
          traceEnabled: false,
          effectiveServiceTier: resolveEffectiveServiceTier("codex", null, {
            service_tier: tier,
          }),
          isCombo: false,
          comboStrategy: null,
        });
      },
    });
    const response = Response.json(answer);
    return { success: true as const, response };
  } catch (error) {
    return createErrorResult(
      videoErrorStatus(error),
      "Astra video could not complete the requested sampling.",
      error instanceof VideoFailure && error.status === 429 ? error.retryAfterMs : null
    );
  }
}
