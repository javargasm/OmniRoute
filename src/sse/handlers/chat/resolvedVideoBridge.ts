import { errorResponse } from "@omniroute/open-sse/utils/error.ts";
import {
  guardrailRegistry,
  resolveDisabledGuardrails,
  type GuardrailContext,
} from "@/lib/guardrails";
import { deriveVideoBridgeLog } from "./videoBridgeLog";

export type VideoBridgeResult = {
  guardrail: "video-bridge";
  meta?: Record<string, unknown> | null;
};

// Only the video guardrail waits for the effective connection model. Never replay the registry.
export async function runResolvedVideoBridge(
  body: Record<string, unknown>,
  context: GuardrailContext
) {
  try {
    const disabledGuardrails = resolveDisabledGuardrails({ ...context, body });
    const guardrail = guardrailRegistry.list().find((item) => item.name === "video-bridge");
    const outcome =
      guardrail?.enabled && !disabledGuardrails.includes(guardrail.name)
        ? await guardrail.preCall(body, { ...context, disabledGuardrails })
        : undefined;
    if (outcome && outcome.block) return errorResponse(400, "Video bridge rejected request");
    const payload = outcome ? (outcome.modifiedPayload ?? body) : body;
    const result: VideoBridgeResult = {
      guardrail: "video-bridge",
      meta: outcome ? outcome.meta : null,
    };
    return { payload, result, log: deriveVideoBridgeLog([result], payload) };
  } catch {
    return errorResponse(503, "Video bridge unavailable");
  }
}
