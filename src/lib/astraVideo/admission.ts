import { z } from "zod";
import { stripContextWindowSuffix } from "@omniroute/open-sse/services/model.ts";
import { errorResponse } from "@omniroute/open-sse/utils/error.ts";
import { isReservedComboName } from "@/lib/combos/autoNames";
import { videoCoverageSchema, type VideoInterval } from "./coverage";
import { videoFileReference, type VideoFileReference } from "./fileId";
import { hasVideoAttachment, hasLocalVideoFile, isCodexAstra } from "./detect";
import { AstraPublication } from "./publication";
import { astraVideoOptions } from "./options";

type Body = Record<string, unknown>;
const url = z.union([
  z.string(),
  z
    .object({ url: z.string() })
    .strict()
    .transform((v) => v.url),
]);
const clipSchema = z.union([
  videoFileReference
    .extend({ type: z.enum(["input_video", "input_video_reference", "input_file"]) })
    .transform(({ file_id }) => ({ file_id })),
  z
    .strictObject({ type: z.literal("file"), file: videoFileReference })
    .transform(({ file }) => file),
  z
    .object({ type: z.enum(["input_video", "video_url"]), video_url: url })
    .strict()
    .transform((v) => v.video_url),
  z
    .object({ type: z.literal("input_video"), input_video: url })
    .strict()
    .transform((v) => v.input_video),
  z
    .object({ type: z.literal("input_video"), url })
    .strict()
    .transform((v) => v.url),
]);
const textSchema = z.object({ type: z.enum(["text", "input_text"]), text: z.string() }).strict();
const messageSchema = z
  .object({
    type: z.literal("message").optional(),
    role: z.literal("user"),
    content: z.array(z.unknown()),
  })
  .strict();
export type ReservedVideo = {
  readonly publication: AstraPublication;
  model: string;
  source: string | VideoFileReference;
  interval?: VideoInterval;
};
export type VideoAdmission = {
  readonly publication: AstraPublication;
  readonly body: Body;
  readonly model: string;
  consume(request: Request): ReservedVideo | undefined;
};

export async function classifyVideoTarget(
  model: unknown,
  path: string
): Promise<"other" | "astra" | "unknown"> {
  if (
    typeof model !== "string" ||
    !model.trim() ||
    model.length > 512 ||
    /^data:/i.test(model.trim())
  )
    return "unknown";
  try {
    const { getComboForModel } = await import("@/sse/services/model");
    const { resolveModelAliasWithSeedFallback } = await import("@/lib/modelAliasResolver");
    const { resolveCcDiscoveryAliasStrip } = await import("@/lib/ccDiscoveryAliasResolve");
    const { resolveModelOrError } = await import("@/sse/handlers/chatHelpers");
    const name = stripContextWindowSuffix(model.trim().replace(/^no-think\//i, ""));
    if (!name || isReservedComboName(name) || (await getComboForModel(model))) return "unknown";
    const cc = await resolveCcDiscoveryAliasStrip(name);
    const alias = await resolveModelAliasWithSeedFallback(cc.stripped ? cc.model : name);
    if (
      !alias ||
      isReservedComboName(alias) ||
      (alias !== model && (await getComboForModel(alias)))
    )
      return "unknown";
    const resolved = await resolveModelOrError(alias, { model: alias }, path);
    if (resolved.error || !resolved.provider || !resolved.model || resolved.provider === "auto")
      return "unknown";
    if (isCodexAstra(resolved.provider, resolved.model)) return "astra";
    if (!alias.includes("/") && /responses/.test(path) && isCodexAstra("codex", resolved.model))
      return "astra";
    return "other";
  } catch {
    return "unknown";
  }
}

export function parseReservedVideo(
  body: Body,
  model: string
): { video: ReservedVideo; body: Body } | Response {
  const invalid = () =>
    errorResponse(
      400,
      "Expected one inline video or local video file_id and user text without tools or history"
    );
  const { messages, input: responseInput, ...rest } = body;
  if (hasVideoAttachment(rest)) return invalid();
  const input = messages ?? responseInput;
  if (
    !Array.isArray(input) ||
    input.length !== 1 ||
    (body.messages !== undefined && body.input !== undefined) ||
    [
      "tools",
      "tool_choice",
      "functions",
      "previous_response_id",
      "conversation",
      "prompt",
      "instructions",
    ].some((key) => key in body) ||
    body.store === true
  )
    return invalid();
  const message = messageSchema.safeParse(input[0]);
  if (!message.success) return invalid();
  const coverage = videoCoverageSchema.safeParse(body);
  if (!coverage.success) return errorResponse(400, "Invalid video coverage or interval");
  if (coverage.data.video_coverage === "exhaustive")
    return errorResponse(422, "Sampled video cannot guarantee exhaustive coverage");
  const text: string[] = [];
  let source: ReservedVideo["source"] | undefined;
  for (const part of message.data.content) {
    const parsed = textSchema.safeParse(part);
    if (parsed.success) {
      if (hasVideoAttachment(parsed.data)) return invalid();
      text.push(parsed.data.text);
      continue;
    }
    const clip = clipSchema.safeParse(part);
    if (!clip.success || source !== undefined) return invalid();
    source = clip.data;
  }
  if (!source) return invalid();
  if (typeof source === "string") {
    if (!/^data:video\/(?:mp4|webm);base64,/i.test(source)) return invalid();
    const payloadStart = source.indexOf(",") + 1;
    const encodedLength = source.length - payloadStart;
    if (!encodedLength || encodedLength % 4 !== 0) return invalid();
    const byteLength =
      (encodedLength / 4) * 3 - (source.endsWith("==") ? 2 : source.endsWith("=") ? 1 : 0);
    if (byteLength > 16 * 1024 * 1024) return errorResponse(413, "Video too large");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(source.slice(payloadStart))) return invalid();
  }
  const options = astraVideoOptions(body);
  if (!options) return errorResponse(400, "Invalid Astra video options");
  const prompt = text.join("\n");
  return {
    video: {
      publication: new AstraPublication(),
      source,
      model,
      interval: coverage.data.video_interval,
    },
    body: {
      model,
      ...(typeof body.stream === "boolean" ? { stream: body.stream } : {}),
      ...options,
      store: false,
      [body.messages ? "messages" : "input"]: [
        { role: "user", content: prompt || "Inspect this video." },
      ],
    },
  };
}

export async function reserveVideo(
  request: Request,
  body: Body
): Promise<VideoAdmission | Response | null> {
  if (!hasVideoAttachment(body)) return null;
  const { resolveApiKeyForcedModel } = await import("@/sse/handlers/apiKeyForcedModel");
  const { resolveRoutingModel } = await import("@/sse/handlers/resolveRoutingModel");
  const original = typeof body.model === "string" ? body.model : null;
  const model = resolveRoutingModel(
    request,
    { model: original },
    await resolveApiKeyForcedModel(request)
  );
  const path = new URL(request.url).pathname;
  const candidate = await classifyVideoTarget(model, path);
  if (candidate !== "astra" && hasLocalVideoFile(body))
    return errorResponse(400, "Local video files require Codex Astra");
  if (
    candidate === "other" &&
    (original === model || !original || (await classifyVideoTarget(original, path)) === "other")
  )
    return null;
  if (candidate !== "astra" || !model)
    return errorResponse(400, "Video requires an unambiguous model");
  const parsed = parseReservedVideo(body, model);
  if (parsed instanceof Response) return parsed;
  // Keep the source outside the serializable body, scoped to this authenticated POST.
  let video: ReservedVideo | undefined = parsed.video;
  return {
    body: parsed.body,
    publication: parsed.video.publication,
    model,
    consume(caller) {
      if (caller !== request) return undefined;
      const value = video;
      video = undefined;
      return value;
    },
  };
}
