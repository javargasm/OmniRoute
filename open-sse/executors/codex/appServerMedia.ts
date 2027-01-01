import { z } from "zod";
import { isAstraSlug } from "../../config/gpt62Models.ts";
import { detectMediaParts } from "../../utils/mediaParts.ts";
import type { ExecuteInput } from "../base.ts";

/** A single text UserInput as accepted by turn/start (text_elements is required). */
interface CodexTextUserInput {
  type: "text";
  text: string;
  text_elements: [];
}

/** An image UserInput as accepted by turn/start: an inline data URI. */
interface CodexImageUserInput {
  type: "image";
  url: string;
  detail?: CodexImageDetail;
}

type CodexAudioUserInput = { type: "audio"; url: string } | { type: "audio"; fileId: string };
export type CodexUserInput = CodexTextUserInput | CodexImageUserInput | CodexAudioUserInput;

const CODEX_IMAGE_DETAILS = ["auto", "low", "high", "original"] as const;
type CodexImageDetail = (typeof CODEX_IMAGE_DETAILS)[number];

const mediaSource = z.union([
  z.string(),
  z.strictObject({ url: z.string(), detail: z.string().optional() }),
]);
const imagePart = z.strictObject({
  type: z.literal("input_image"),
  image_url: mediaSource,
  detail: z.string().optional(),
});
const audioPart = z.union([
  z.strictObject({ type: z.literal("input_audio"), audio_url: z.string() }),
  z.strictObject({
    type: z.literal("input_audio"),
    file_id: z.string().regex(/^file-[A-Za-z0-9_-]{1,128}$/),
  }),
]);
const audioHeader = /^data:audio\/(?:wav|x-wav|mpeg|mp3|mp4|m4a|webm|ogg);base64$/i;
const imageHeader = /^data:image\/(?:png|jpeg|jpg|webp|gif|bmp);base64$/i;

function validInlineMedia(url: string, header: RegExp): boolean {
  const comma = url.indexOf(",");
  if (comma < 0 || comma > 48 || !header.test(url.slice(0, comma))) return false;
  const data = url.slice(comma + 1);
  return data.length > 0 && data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(data);
}

function mediaInput(part: unknown): CodexImageUserInput | CodexAudioUserInput | null {
  if (asRecord(part)?.type === "input_audio") {
    const parsed = audioPart.safeParse(part);
    if (!parsed.success) return null;
    if ("file_id" in parsed.data) return { type: "audio", fileId: parsed.data.file_id };
    const url = parsed.data.audio_url;
    return validInlineMedia(url, audioHeader) ? { type: "audio", url } : null;
  }
  const parsed = imagePart.safeParse(part);
  if (!parsed.success) return null;
  const raw = parsed.data.image_url;
  const url = typeof raw === "string" ? raw : raw.url;
  if (!validInlineMedia(url, imageHeader)) return null;
  const detail = parsed.data.detail ?? (typeof raw === "string" ? undefined : raw.detail);
  const image: CodexImageUserInput = { type: "image", url };
  if (CODEX_IMAGE_DETAILS.includes(detail as CodexImageDetail))
    image.detail = detail as CodexImageDetail;
  return image;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function isMediaType(type: unknown): boolean {
  return typeof type === "string" && /audio|image|video|^(?:input_)?file$/i.test(type);
}

/** Supplied by the host only after authenticating the caller and binding the file to this account. */
export type AudioFileAuthorizer = (
  input: ExecuteInput,
  connectionId: string,
  fileId: string
) => boolean;

export type MediaResult =
  | { kind: "ready"; prompt: CodexUserInput[] }
  | { kind: "format" }
  | { kind: "capability" }
  | { kind: "authorization" }
  | { kind: "check_failed" };

export async function prepareAppServerMedia(
  input: ExecuteInput,
  model: string,
  authorize?: AudioFileAuthorizer
): Promise<MediaResult> {
  const { input: items, messages, contents, attachments } = asRecord(input.body) ?? {};
  // Only validated Responses parts may bypass detection, including on native tool replay.
  const unchecked: unknown[] = [messages, contents, attachments];
  const prompt: CodexUserInput[] = [];
  const fileIds: string[] = [];
  let hasAudio = false;
  for (const item of Array.isArray(items) ? items : [items]) {
    const record = asRecord(item);
    const content = record?.content;
    if (content !== undefined && isMediaType(record?.type)) return { kind: "format" };
    const output = record?.output;
    if (output !== undefined) {
      for (const part of Array.isArray(output) ? output : [output]) {
        if (isMediaType(asRecord(part)?.type)) return { kind: "format" };
        unchecked.push(part);
      }
    }
    for (const part of Array.isArray(content) ? content : [content ?? item]) {
      const rec = asRecord(part);
      if (rec?.type === "input_image" || rec?.type === "input_audio") {
        const media = mediaInput(part);
        if (!media) return { kind: "format" };
        if (media.type === "audio") {
          hasAudio = true;
          if ("fileId" in media) fileIds.push(media.fileId);
        }
        prompt.push(media);
        continue;
      }
      if (isMediaType(rec?.type)) return { kind: "format" };
      // Keep output at detector depth zero without scanning it again inside the item.
      unchecked.push(
        part === item && output !== undefined ? { ...record, output: undefined } : part
      );
      const text = typeof part === "string" ? part : rec?.text;
      if (typeof text === "string" && text.length)
        prompt.push({ type: "text", text, text_elements: [] });
    }
  }
  if (
    detectMediaParts([{ content: unchecked }]).some(
      ({ kind }) => kind === "audio" || kind === "image" || kind === "video"
    )
  )
    return { kind: "format" };

  if (prompt.every((part) => part.type === "text")) {
    const text =
      typeof items === "string"
        ? items
        : prompt
            .map((part) => part.text)
            .join("\n")
            .trim();
    return { kind: "ready", prompt: [{ type: "text", text, text_elements: [] }] };
  }
  if (!hasAudio) return { kind: "ready", prompt };
  const connectionId = input.credentials?.connectionId;
  if (!connectionId || isAstraSlug(model)) return { kind: "capability" };
  try {
    for (const id of fileIds) {
      if (authorize?.(input, connectionId, id) !== true) return { kind: "authorization" };
    }
    const { hasCodexInlineAudio } = await import("@/lib/db/models/inputModalities");
    if (!hasCodexInlineAudio(model, connectionId)) return { kind: "capability" };
  } catch {
    return { kind: "check_failed" };
  }
  return { kind: "ready", prompt };
}
