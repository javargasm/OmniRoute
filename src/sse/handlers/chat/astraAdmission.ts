import { errorResponse } from "@omniroute/open-sse/utils/error.ts";
import { classifyVideoTarget, type ReservedVideo } from "@/lib/astraVideo/admission";
import { hasVideoAttachment } from "@/lib/astraVideo/detect";
import {
  isLiveAstraVideoKey,
  readAstraVideoPolicy,
  resolveAstraVideoGrant,
  type AstraVideoGrant,
} from "@/lib/astraVideo/grants";

export type AuthorizedVideo = { video: ReservedVideo; grant: AstraVideoGrant; apiKey: string };

export async function authorizeVideo(
  video: ReservedVideo,
  apiKey: string | null | undefined,
  keyId: string | null | undefined
): Promise<AuthorizedVideo | Response> {
  if (!apiKey) return errorResponse(401, "Astra video requires authentication");
  if (!keyId || !(await isLiveAstraVideoKey(apiKey, keyId)))
    return errorResponse(403, "Astra video requires a database key");
  if (process.env.OMNIROUTE_ASTRA_VIDEO_ENABLED !== "1")
    return errorResponse(503, "Astra video admission disabled");
  const videoPolicy = await readAstraVideoPolicy();
  if (!videoPolicy) return errorResponse(503, "Astra video policy unavailable");
  const grant = resolveAstraVideoGrant(videoPolicy, keyId);
  if (!grant) return errorResponse(403, "Astra video permission denied");
  return { video, grant, apiKey };
}

export async function resolvePrivateVideoModel(model: string, path: string, body: unknown) {
  if ((await classifyVideoTarget(model, path)) !== "astra" || hasVideoAttachment(body))
    return errorResponse(400, "Astra video routing changed");
  const { resolveModelAliasWithSeedFallback } = await import("@/lib/modelAliasResolver");
  const alias = await resolveModelAliasWithSeedFallback(model);
  if (!alias) return errorResponse(400, "Astra video model unavailable");
  return path.includes("/responses") && !alias.includes("/") ? `codex/${alias}` : alias;
}
