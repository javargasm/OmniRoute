import { isAstraRequest } from "@omniroute/open-sse/executors/codex/astraPolicy.ts";
import {
  dataUriKind,
  inspectAttachmentPart,
} from "@omniroute/open-sse/utils/mediaAttachmentParts.ts";

export function isCodexAstra(provider: unknown, model: unknown): boolean {
  return (
    (provider === "codex" || provider === "cx") &&
    typeof model === "string" &&
    isAstraRequest(model.trim())
  );
}

type Part = Record<string, unknown>;
const isPart = (value: unknown): value is Part =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const videoUri = (value: unknown) =>
  typeof value === "string" && dataUriKind(value.trimStart()) === "video";

const localFile = (value: unknown) => typeof value === "string" && value.startsWith("file-av-");

function videoMarker(part: Part): boolean {
  return (
    localFile(part.file_id) ||
    (typeof part.type === "string" &&
      /^(?:video|video_url|video_source|input_video|input_video_reference)$/i.test(
        part.type.trim()
      )) ||
    ["video_url", "input_video", "video_source", "input_video_reference"].some((key) =>
      Object.hasOwn(part, key)
    ) ||
    [part.mimeType, part.mime_type, part.media_type, part.mediaType].some(
      (mime) => typeof mime === "string" && /^video\//i.test(mime.trimStart())
    ) ||
    [part.url, part.data, part.file_data, part.file_url, part.fileUri, part.file_uri].some(videoUri)
  );
}

function videoPart(value: Part): boolean {
  if (inspectAttachmentPart(value)?.kind === "video" || videoMarker(value)) return true;
  if ((value.type === "text" || value.type === "input_text") && videoUri(value.text)) return true;
  // Incomplete carriers can lack a type or reference and still contain video bytes.
  return [
    value.source,
    value.file,
    value.document,
    value.file_url,
    value.inlineData,
    value.inline_data,
    value.fileData,
    value.file_data,
    value.image_url,
    value.input_image,
    value.input_audio,
  ].some((carrier) => (isPart(carrier) ? videoMarker(carrier) : videoUri(carrier)));
}

// Only descend through media slots, never arbitrary JSON, schemas or tool arguments.
export function hasVideoAttachment(body: unknown): boolean {
  return hasAttachment(body, videoPart, videoUri);
}

export function hasLocalVideoFile(body: unknown): boolean {
  return hasAttachment(
    body,
    (part) => localFile(part.file_id) || (isPart(part.file) && localFile(part.file.file_id)),
    () => false
  );
}

function hasAttachment(
  body: unknown,
  matches: (part: Part) => boolean,
  scalar: (value: unknown) => boolean
): boolean {
  const pending: unknown[] = [body];
  while (pending.length) {
    const item = pending.pop();
    if (Array.isArray(item)) {
      for (const part of item) pending.push(part);
      continue;
    }
    if (!isPart(item)) {
      if (scalar(item)) return true;
      continue;
    }
    if (item === body) pending.push(item.messages, item.input, item.contents);
    if (item.type === "json" || item.type === "input_json" || item.type === "output_json") continue;
    if (matches(item)) return true;
    if (item.type === "function_call_output") {
      // Responses output arrays can also contain untyped application records.
      if (Array.isArray(item.output)) {
        for (const part of item.output) {
          if (
            isPart(part) &&
            typeof part.type === "string" &&
            /^(?:video|video_url|video_source|input_video|input_video_reference|file|file_url|input_file|document|input_image|image_url|input_text|text)$/i.test(
              part.type.trim()
            )
          )
            pending.push(part);
        }
      }
      if (item.attachments !== undefined) pending.push(item.attachments);
      continue;
    }
    if (item.type === "tool_result" || item.role === "tool") {
      // A bare object is a JSON result; an explicit content list carries media parts.
      if (Array.isArray(item.content)) pending.push(item.content);
      if (item.attachments !== undefined) pending.push(item.attachments);
      continue;
    }
    for (const slot of [item.content, item.parts, item.attachments]) {
      if (slot !== undefined) pending.push(slot);
    }
  }
  return false;
}
