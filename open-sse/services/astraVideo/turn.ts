import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { classifyBodyPrefix } from "../../utils/sseBodyPrefix.ts";

export class VideoFailure extends Error {
  constructor(
    readonly status = 502,
    readonly retryAfterMs: number | null = null
  ) {
    super("Astra video request failed.");
  }
}
const id = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
function retryAfterMs(headers: Headers) {
  const raw = headers.get("retry-after");
  if (!raw) return null;
  if (/^\d{1,8}$/.test(raw)) return Number(raw) * 1000 || null;
  const date = new Date(raw);
  const ms = date.getTime() - Date.now();
  return raw === date.toUTCString() && ms > 0 && ms <= 99_999_999_000 ? ms : null;
}
function failureStatus(error: unknown) {
  const parsed = z
    .object({
      code: z.string().nullish(),
      type: z.string().nullish(),
      status: z.number().optional(),
      status_code: z.number().optional(),
    })
    .safeParse(error);
  if (!parsed.success) return 502;
  const { code, type, status, status_code } = parsed.data;
  for (const value of [code, type]) {
    switch (value) {
      case "invalid_api_key":
      case "authentication_error":
      case "invalid_token":
      case "token_expired":
      case "unauthorized":
        return 401;
      case "permission_denied":
      case "permission_error":
      case "forbidden":
      case "subscription_required":
      case "origin_rejected":
        return 403;
      case "rate_limit_error":
      case "rate_limit_exceeded":
      case "usage_limit_reached":
      case "insufficient_quota":
        return 429;
    }
  }
  const http = status_code ?? status;
  return http === 401 || http === 403 || http === 429 ? http : 502;
}
const tokens = z.number().int().nonnegative().max(1_000_000_000);
const usageSchema = z.object({
  input_tokens: tokens,
  output_tokens: tokens,
  input_tokens_details: z.object({ cached_tokens: tokens.optional() }).optional(),
  output_tokens_details: z.object({ reasoning_tokens: tokens.optional() }).optional(),
});
export type Usage = z.infer<typeof usageSchema>;
const item = z.discriminatedUnion("type", [
  z
    .object({ id, type: z.literal("reasoning"), encrypted_content: z.string().min(1) })
    .passthrough(),
  z
    .object({
      id,
      type: z.literal("function_call"),
      name: z.literal("video_view"),
      call_id: id,
      status: z.literal("completed"),
      arguments: z.string(),
    })
    .passthrough(),
  z
    .object({
      id,
      type: z.literal("message"),
      role: z.literal("assistant"),
      phase: z.enum(["final_answer", "final"]).nullish(),
      status: z.literal("completed"),
      content: z
        .array(z.object({ type: z.literal("output_text"), text: z.string() }).passthrough())
        .min(1),
    })
    .passthrough(),
]);
const terminal = z.object({
  id,
  status: z.literal("completed"),
  model: z.string().optional(),
  error: z.null().optional(),
  output: z.array(item),
});
const eventSchema = z.object({
  type: z.string(),
  response: z.object({ usage: z.unknown().optional() }).passthrough().optional(),
  item_id: id.optional(),
  output_index: z.number().int().nonnegative().optional(),
  content_index: z.number().int().nonnegative().optional(),
  call_id: id.optional(),
  response_id: id.optional(),
  error: z.unknown().optional(),
  arguments: z.string().optional(),
  text: z.string().optional(),
  item: z.object({ id, type: z.string(), call_id: id.optional() }).passthrough().optional(),
  delta: z.unknown().optional(),
});

type Event = z.infer<typeof eventSchema>;
type Output = z.infer<typeof item>;
type Fragment = { chunks: string[]; value?: string };
type ItemStream = {
  kind: "message" | "function_call";
  parts: Fragment[];
  callId?: string;
  indexed: boolean;
};

/** Never splice partial terminal arrays with item snapshots from another position. */
class TurnOutput {
  private liveId?: string;
  private readonly indices = new Map<number, string>();
  private readonly positions = new Map<string, number>();
  private readonly added = new Map<string, Event["item"]>();
  private readonly done = new Map<number, Output>();
  private readonly fragments = new Map<string, ItemStream>();
  private bind(index: number | undefined, itemId: string) {
    if (index === undefined) return;
    const prior = this.indices.get(index),
      position = this.positions.get(itemId);
    if ((prior !== undefined && prior !== itemId) || (position !== undefined && position !== index))
      throw new VideoFailure();
    this.indices.set(index, itemId);
    this.positions.set(itemId, index);
  }
  // Only a declared final assistant item can commit the public response. Older
  // streams without a phase remain private until the terminal snapshot validates.
  liveText(event: Event): string | undefined {
    const { type, item_id, delta, output_index: index } = event;
    if (type !== "response.output_text.delta" || !item_id || typeof delta !== "string" || !delta)
      return;
    const added = this.added.get(item_id);
    if (
      added?.type !== "message" ||
      added.role !== "assistant" ||
      added.phase !== "final_answer" ||
      added.status !== "in_progress" ||
      added.call_id ||
      index === undefined ||
      event.content_index === undefined ||
      this.done.has(index) ||
      event.call_id
    ) {
      if (this.liveId) throw new VideoFailure();
      return;
    }
    if (!this.liveId) {
      if (
        event.content_index !== 0 ||
        this.fragments.get(item_id)?.parts[0]?.chunks.length !== 1 ||
        this.indices.size !== index + 1
      )
        return;
      for (let i = 0; i < index; i++) if (this.done.get(i)?.type !== "reasoning") return;
      this.liveId = item_id;
    }
    if (this.liveId !== item_id) throw new VideoFailure();
    return delta;
  }
  observe(event: Event) {
    const { type, item: part, item_id, output_index: index, call_id } = event;
    if (
      this.liveId &&
      ((part && part.id !== this.liveId) || type.startsWith("response.function_call_arguments."))
    )
      throw new VideoFailure();
    if (type === "response.output_item.added" || type === "response.output_item.done") {
      if (
        !part ||
        index === undefined ||
        this.done.has(index) ||
        (item_id && item_id !== part.id) ||
        (call_id && call_id !== part.call_id)
      )
        throw new VideoFailure();
      this.bind(index, part.id);
      if (type === "response.output_item.done") this.done.set(index, item.parse(part));
      else {
        if (this.added.has(part.id)) throw new VideoFailure();
        this.added.set(part.id, part);
      }
      return;
    }
    const text = type === "response.output_text.delta" || type === "response.output_text.done";
    if (
      !text &&
      type !== "response.function_call_arguments.delta" &&
      type !== "response.function_call_arguments.done"
    )
      return;
    if (!item_id) throw new VideoFailure();
    this.bind(index, item_id);
    const kind = text ? "message" : "function_call";
    const indexed = text && event.content_index !== undefined;
    const position = text ? (event.content_index ?? 0) : 0;
    const stream: ItemStream = this.fragments.get(item_id) ?? { kind, parts: [], indexed };
    if (
      stream.kind !== kind ||
      stream.indexed !== indexed ||
      (text && call_id) ||
      (call_id && stream.callId && stream.callId !== call_id) ||
      (index !== undefined && this.done.has(index)) ||
      (this.liveId && this.liveId !== item_id) ||
      position < stream.parts.length - 1 ||
      position > stream.parts.length
    )
      throw new VideoFailure();
    stream.callId ??= call_id;
    const fragment: Fragment = (stream.parts[position] ??= { chunks: [] });
    if (fragment.value !== undefined) throw new VideoFailure();
    if (type.endsWith(".delta")) {
      if (typeof event.delta !== "string") throw new VideoFailure();
      fragment.chunks.push(event.delta);
    } else {
      fragment.value = text ? event.text : event.arguments;
      if (
        fragment.value === undefined ||
        (fragment.chunks.length && fragment.chunks.join("") !== fragment.value) ||
        (this.liveId && !fragment.chunks.length && fragment.value)
      )
        throw new VideoFailure();
    }
    this.fragments.set(item_id, stream);
  }
  finish(snapshot: Output[]) {
    const output = snapshot.length
      ? snapshot
      : Array.from({ length: this.done.size }, (_, index) => this.done.get(index));
    if (!output.length) throw new VideoFailure();
    if (
      this.liveId &&
      !output.some(
        (part) =>
          part?.id === this.liveId &&
          part.type === "message" &&
          (part.phase === undefined || part.phase === "final_answer")
      )
    )
      throw new VideoFailure();
    let deltas: string[] = [];
    for (const [index, part] of output.entries()) {
      if (!part) throw new VideoFailure();
      this.bind(index, part.id);
      const prior = this.added.get(part.id);
      if (
        prior &&
        (prior.type !== part.type ||
          (prior.type === "message" &&
            prior.phase != null &&
            prior.phase !== "final_answer" &&
            prior.phase !== "final") ||
          (prior.call_id && prior.call_id !== part.call_id) ||
          (prior.name && prior.name !== part.name))
      )
        throw new VideoFailure();
      if (this.done.has(index) && !isDeepStrictEqual(this.done.get(index), part))
        throw new VideoFailure();
      const stream = this.fragments.get(part.id);
      if (!stream) continue;
      if (
        part.type !== stream.kind ||
        (stream.callId && stream.callId !== part.call_id) ||
        (part.type === "message" && stream.parts.length !== part.content.length)
      )
        throw new VideoFailure();
      for (const [position, fragment] of stream.parts.entries()) {
        const value = part.type === "message" ? part.content[position].text : part.arguments;
        if ((fragment.value ?? fragment.chunks.join("")) !== value) throw new VideoFailure();
      }
      if (part.type === "message")
        deltas = stream.parts.flatMap(({ chunks }, i) =>
          chunks.length ? chunks : [part.content[i].text]
        );
      this.fragments.delete(part.id);
    }
    if (this.indices.size !== output.length || this.fragments.size) throw new VideoFailure();
    return { output, deltas };
  }
}

export async function readTurn(
  response: Response,
  model: string,
  signal: AbortSignal,
  report: (usage: Usage) => void,
  onText?: (delta: string, responseId: string) => Promise<void>
) {
  const mime = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  let format =
    mime === "text/event-stream" ? "sse" : mime === "application/json" ? "json" : "unknown";
  if (!response.ok || !response.body || (mime && format === "unknown")) {
    void response.body?.cancel().catch(() => undefined);
    throw new VideoFailure(
      [400, 401, 403, 429, 503, 504].includes(response.status) ? response.status : 502,
      response.status === 429 ? retryAfterMs(response.headers) : null
    );
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const output = new TurnOutput();
  let bytes = 0,
    buffer = "",
    responseId: string | undefined,
    identified = false;
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        if (format !== "json") throw new VideoFailure();
        const body = JSON.parse(buffer + decoder.decode());
        const status = failureStatus(body?.error);
        throw new VideoFailure(status, status === 429 ? retryAfterMs(response.headers) : null);
      }
      if ((bytes += value.byteLength) > 1024 * 1024) throw new VideoFailure();
      buffer += decoder.decode(value, { stream: true });
      // Some direct Codex responses omit Content-Type. Inspect once, without consuming a second stream.
      if (format === "unknown") {
        const prefix = buffer.slice(0, 4096);
        const kind = classifyBodyPrefix(prefix);
        if (kind === "unknown" && bytes < 4096) continue;
        if (kind === "sse") format = "sse";
        else if (prefix.trimStart().startsWith("{")) format = "json";
        else throw new VideoFailure();
      }
      if (format === "json") continue;
      for (;;) {
        const boundary = /\r?\n\r?\n/.exec(buffer);
        if (!boundary) break;
        const data = buffer
          .slice(0, boundary.index)
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        buffer = buffer.slice(boundary.index + boundary[0].length);
        if (!data) continue;
        const event = eventSchema.parse(JSON.parse(data));
        const { type } = event;
        for (const value of [event.response_id, event.response?.id]) {
          if (value === undefined) continue;
          if (responseId && responseId !== value) throw new VideoFailure();
          responseId = id.parse(value);
        }
        if (type === "response.created") {
          if (identified || (event.response?.model && event.response.model !== model))
            throw new VideoFailure();
          identified = !!event.response?.id && event.response.model === model;
        }
        output.observe(event);
        if (onText && identified && responseId) {
          const delta = output.liveText(event);
          if (delta) await onText(delta, responseId);
        }
        if (
          !["response.completed", "response.failed", "response.incomplete", "error"].includes(type)
        )
          continue;
        const usage = usageSchema.safeParse(event.response?.usage);
        if (usage.success) report(usage.data);
        if (type !== "response.completed") {
          const status =
            type === "response.incomplete"
              ? 502
              : failureStatus(event.response?.error ?? event.error);
          throw new VideoFailure(status, status === 429 ? retryAfterMs(response.headers) : null);
        }
        const result = terminal.parse(event.response);
        if (result.model && result.model !== model) throw new VideoFailure();
        return { ...result, ...output.finish(result.output) };
      }
    }
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) throw new VideoFailure();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
