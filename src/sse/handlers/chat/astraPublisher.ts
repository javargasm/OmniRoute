import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { z } from "zod";
import type { AstraPublication } from "@/lib/astraVideo/publication";
import {
  dispatchWithRequiredApiKeyAuthorization,
  withRequiredApiKeyKeepalive,
} from "@/shared/utils/requiredApiKeyTransport";
import {
  OPENAI_CHAT_ERROR_FRAME,
  OPENAI_RESPONSES_ERROR_FRAME,
} from "@omniroute/open-sse/utils/earlyStreamKeepalive";
import { MAX_VIDEO_MS, MAX_WINDOWS } from "@omniroute/open-sse/services/astraVideo/windows.ts";
import { buildErrorBody } from "@omniroute/open-sse/utils/error.ts";
import { createStreamDeadlineSignal } from "@omniroute/open-sse/utils/streamDeadlineSignal";

const metrics = channel("omniroute.astra.video.publication");
const ms = z.number().min(0).max(MAX_VIDEO_MS);
const interval = z.tuple([ms, ms]).refine(([start, end]) => start < end);
const tokens = z.number().int().nonnegative();
const answerSchema = z
  .object({
    text: z.string().min(1),
    deltas: z.array(z.string()),
    usage: z.object({ input_tokens: tokens, output_tokens: tokens }).strict(),
    omniroute_video: z
      .object({
        windows_ms: z.array(interval).min(1).max(MAX_WINDOWS),
        audio_windows_ms: z.array(interval).min(1).max(MAX_WINDOWS).optional(),
        pts_ms: z.array(ms).min(1).max(64),
        gaps_ms: z.array(interval).max(MAX_WINDOWS + 1),
      })
      .strict(),
  })
  .strict()
  .refine(
    ({ text, deltas, omniroute_video: { windows_ms, pts_ms, audio_windows_ms } }) =>
      text.trim().length > 0 &&
      (!audio_windows_ms ||
        (audio_windows_ms.length === windows_ms.length &&
          audio_windows_ms.every(
            ([start, end], i) => start === windows_ms[i][0] && end === windows_ms[i][1]
          ))) &&
      (!deltas.length || deltas.join("") === text) &&
      windows_ms.every(([start, end]) => pts_ms.some((pts) => start <= pts && pts < end)) &&
      pts_ms.every((pts) => windows_ms.some(([start, end]) => start <= pts && pts < end))
  );

type Answer = z.infer<typeof answerSchema>;
type Publication = {
  publication: AstraPublication;
  dialect: "chat" | "responses";
  model: string;
  stream: boolean;
  signal: AbortSignal;
  correlationId?: string;
  run: (signal: AbortSignal) => Promise<Response>;
};

function publicAnswer(answer: Answer, chat: boolean, base: object, itemId: string) {
  const { text, usage, omniroute_video } = answer;
  const total_tokens = usage.input_tokens + usage.output_tokens;
  if (chat)
    return {
      ...base,
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: usage.input_tokens,
        completion_tokens: usage.output_tokens,
        total_tokens,
      },
      omniroute_video,
    };
  return {
    ...base,
    status: "completed",
    output: [
      {
        id: itemId,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", annotations: [], text }],
      },
    ],
    usage: { ...usage, total_tokens },
    omniroute_video,
  };
}

function identity(chat: boolean, model: string) {
  const created = Math.floor(Date.now() / 1000);
  return chat
    ? { id: `chatcmpl-${randomUUID()}`, model, created }
    : {
        id: `resp_${randomUUID()}`,
        object: "response",
        model,
        created_at: created,
        error: null,
        store: false,
      };
}

const encoder = new TextEncoder();
function frame(data: object | string) {
  return `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
}

/** A single encoder owns the public identity, sequence and terminal in both live and snapshot paths. */
function videoStream(options: Publication, headers: Headers, abort: AbortController) {
  const chat = options.dialect === "chat";
  const base = identity(chat, options.model);
  const item_id = `msg_${randomUUID()}`;
  const position = { output_index: 0, item_id, content_index: 0 };
  let sequence = 0;
  const event = (type: string, fields: object) =>
    frame({ type: `response.${type}`, sequence_number: sequence++, ...fields });
  const chunk = (delta: object, finish_reason: string | null = null) =>
    frame({
      ...base,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason }],
    });
  function start() {
    if (chat) return chunk({ role: "assistant" });
    const response = { ...base, status: "in_progress", output: [] };
    return (
      event("created", { response }) +
      event("in_progress", { response }) +
      event("output_item.added", {
        output_index: 0,
        item: {
          id: item_id,
          type: "message",
          role: "assistant",
          status: "in_progress",
          content: [],
        },
      }) +
      event("content_part.added", {
        ...position,
        part: { type: "output_text", annotations: [], text: "" },
      })
    );
  }
  const delta = (text: string) =>
    chat ? chunk({ content: text }) : event("output_text.delta", { ...position, delta: text });
  function finish(answer: Answer) {
    const completed = publicAnswer(answer, chat, base, item_id);
    if (chat)
      return (
        chunk({}, "stop") +
        frame({
          ...base,
          object: "chat.completion.chunk",
          choices: [],
          usage: completed.usage,
          omniroute_video: answer.omniroute_video,
        }) +
        frame("[DONE]")
      );
    const item = completed.output![0];
    return (
      event("output_text.done", { ...position, text: answer.text }) +
      event("content_part.done", { ...position, part: item.content[0] }) +
      event("output_item.done", { output_index: 0, item }) +
      event("completed", { response: completed })
    );
  }
  const ready = Promise.withResolvers<Response>();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let resume: (() => void) | undefined;
  let emitted = "";
  function open() {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
      pull() {
        resume?.();
      },
      cancel(reason) {
        // A cancelled reader has no destination for a terminal error frame.
        controller = undefined;
        abort.abort(reason);
        resume?.();
      },
    });
    headers.set("Content-Type", "text/event-stream; charset=utf-8");
    headers.set("X-Accel-Buffering", "no");
    ready.resolve(new Response(body, { headers }));
  }
  async function push(text: string, signal: AbortSignal, authorize: () => Promise<void>) {
    signal.throwIfAborted();
    if (controller?.desiredSize === 0) {
      const demand = Promise.withResolvers<void>();
      resume = demand.resolve;
      signal.addEventListener("abort", resume, { once: true });
      try {
        await demand.promise;
      } finally {
        signal.removeEventListener("abort", resume);
        resume = undefined;
      }
      signal.throwIfAborted();
    }
    // Check the lease *after* a slow reader frees space, just before publishing.
    await authorize();
    signal.throwIfAborted();
    if (!controller) open();
    controller!.enqueue(encoder.encode((emitted ? "" : start()) + delta(text)));
    emitted += text;
  }
  function complete(answer: Answer) {
    if (emitted && emitted !== answer.text) throw new Error("Mismatched video response");
    if (!controller) open();
    const buffered = emitted
      ? ""
      : start() + (answer.deltas.length ? answer.deltas : [answer.text]).map(delta).join("");
    controller!.enqueue(encoder.encode(buffered + finish(answer)));
    controller!.close();
    controller = undefined;
  }
  function fail(status: number) {
    if (!controller) return;
    if (controller.desiredSize === null) return;
    const { error } = buildErrorBody(status, errors[status]);
    controller.enqueue(
      encoder.encode(
        chat
          ? frame({ error })
          : event("failed", { response: { ...base, status: "failed", error } })
      )
    );
    controller.close();
    controller = undefined;
  }
  return { push, complete, fail, response: ready.promise };
}

const errors: Record<number, string> = {
  400: "Invalid video request",
  401: "Authentication required",
  403: "Video request denied",
  404: "Video file not found",
  413: "Video request too large",
  415: "Unsupported video codec",
  422: "Unsupported audio or insufficient video coverage",
  429: "Video capacity exceeded",
  499: "Request cancelled",
  502: "Invalid video response",
  503: "Video processing unavailable",
  504: "Video deadline exceeded",
};

/** Never relay provider events. The terminal envelope remains authoritative for usage and success. */
export async function publishAstraVideo(options: Publication): Promise<Response> {
  const started = performance.now();
  const { signal, deadlineController } = createStreamDeadlineSignal(options.signal);
  const extraHeaders: Record<string, string> = { "Cache-Control": "no-store, no-transform" };
  if (options.correlationId) extraHeaders["X-Correlation-Id"] = options.correlationId;
  const headers = new Headers(extraHeaders);
  const stream = options.stream ? videoStream(options, headers, deadlineController) : undefined;
  if (stream) options.publication.onText = stream.push;
  function report(status: number, answer?: Answer) {
    metrics.publish({
      status,
      dialect: options.dialect,
      stream: options.stream,
      elapsedMs: Math.round(performance.now() - started),
      frames: answer?.omniroute_video.pts_ms.length,
      windows: answer?.omniroute_video.windows_ms.length,
      usage: answer?.usage,
    });
  }
  function fail(status: number) {
    if (!Object.hasOwn(errors, status)) status = 502;
    report(status);
    stream?.fail(status);
    return Response.json(buildErrorBody(status, errors[status]), { status, headers });
  }
  async function dispatch() {
    const { publication } = options;
    const cancel = () => {
      // The finally block observes any disposal failure.
      void publication.close()?.catch(() => undefined);
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      try {
        if (signal.aborted) return fail(499);
        const response = await options.run(signal);
        if (
          signal.aborted ||
          response.status !== 200 ||
          !response.headers.get("content-type")?.startsWith("application/json")
        ) {
          void response.body?.cancel().catch(() => undefined);
          const retry = response.headers.get("retry-after");
          if (retry && /^\d{1,8}$/.test(retry)) headers.set("Retry-After", retry);
          return fail(signal.aborted ? 499 : response.status);
        }
        if (!response.body) return fail(502);
        const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), {
          signal,
        });
        const answer = answerSchema.safeParse(await new Response(body).json());
        if (signal.aborted) return fail(499);
        if (!answer.success) return fail(502);
        try {
          if (!(await publication.authorize())) return fail(signal.aborted ? 499 : 503);
        } catch (error) {
          const status = (error as { status?: number } | null)?.status;
          return fail(signal.aborted ? 499 : status === 403 || status === 504 ? status : 503);
        }
        if (signal.aborted) return fail(499);
        if (stream) {
          stream.complete(answer.data);
          report(200, answer.data);
          return stream.response;
        }
        const chat = options.dialect === "chat";
        const output = Response.json(
          publicAnswer(answer.data, chat, identity(chat, options.model), `msg_${randomUUID()}`),
          { headers }
        );
        report(200, answer.data);
        return output;
      } finally {
        signal.removeEventListener("abort", cancel);
        await publication.close();
      }
    } catch {
      return fail(signal.aborted ? 499 : 502);
    }
  }
  if (!stream) return dispatchWithRequiredApiKeyAuthorization(dispatch, signal, deadlineController);
  // Default startup and periodic frames are SSE comments. Never install application keepalives.
  return withRequiredApiKeyKeepalive(() => Promise.race([dispatch(), stream.response]), {
    signal,
    deadlineController,
    extraHeaders,
    thresholdMs: 1_000,
    abortOnCancel: true,
    errorFrame: options.dialect === "chat" ? OPENAI_CHAT_ERROR_FRAME : OPENAI_RESPONSES_ERROR_FRAME,
  });
}
