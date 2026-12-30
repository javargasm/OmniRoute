import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { ProviderCredentials } from "../../executors/base.ts";
import { isAstraRequest } from "../../executors/codex/astraPolicy.ts";
import { codexAccountId, isCodexPatCredentials } from "../codexAccountHeaders.ts";
import { codexCredentialBindingMismatch } from "../usage/codexCredentialBinding.ts";
import { alignedAudioParts, type AudioWindow } from "./audio.ts";
import { readTurn, VideoFailure, type Usage } from "./turn.ts";
import {
  interval,
  MAX_READS,
  MAX_AUDIO_MS,
  MAX_VIDEO_MS,
  overviewWindows,
  type VideoWindow as Window,
} from "./windows.ts";

const fps = ["1", "2", "4", "8"] as const;
const sides = ["256", "512", "768"] as const;
const view = interval.extend({ fps: z.enum(fps), short_side: z.enum(sides) });
type Span = [number, number];
const tool = {
  type: "function",
  name: "video_view",
  strict: true,
  description: "Sample the attached clip in a half-open millisecond interval.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: Object.keys(view.shape),
    properties: {
      start_ms: { type: "integer", minimum: 0 },
      end_ms: { type: "integer", minimum: 1 },
      fps: { type: "string", enum: fps },
      short_side: { type: "string", enum: sides },
    },
  },
};
const clipSchema = z.object({
  duration_ms: z.number().int().positive().max(MAX_VIDEO_MS),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.number().positive().max(60),
  has_audio: z.boolean(),
});
export type VideoSource = Uint8Array | { file_id: string };
export interface AstraVideoJob {
  prompt: string;
  audioAllowed?: boolean;
  onText?: (delta: string, signal: AbortSignal, authorize: () => Promise<void>) => Promise<void>;
  options?: { reasoning?: { effort: string }; service_tier?: string };
  interval?: Window;
  signal: AbortSignal;
  source: VideoSource;
  authorize(connectionId: string, accountId: string): Promise<void>;
  lease: {
    signal: AbortSignal;
    checkpoint(): Promise<void>;
    probe(source: VideoSource): Promise<z.infer<typeof clipSchema>>;
    read(
      windows: readonly Window[],
      rate: (typeof fps)[number],
      shortSide: (typeof sides)[number]
    ): Promise<{ frames: { pts_ms: number; image_url: string }[]; audio?: AudioWindow[] }>;
  };
}
export type AstraVideoTransport = (
  input: {
    model: string;
    body: Record<string, unknown>;
    credentials: ProviderCredentials;
    signal?: AbortSignal;
    clientHeaders?: Record<string, string>;
  },
  dispatch: {
    session: string;
    authorize(): Promise<void>;
    debit(headers: Headers, bytes: Uint8Array): void;
  }
) => Promise<Response>;

interface Context {
  transport: AstraVideoTransport;
  job: AstraVideoJob;
  model: string;
  credentials: ProviderCredentials;
  connectionId: string;
  current: () => boolean;
  settle: (sendId: string, usage: Usage | null, startTime: number, tier?: string) => void;
}
type MediaPart =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string }
  | { type: "input_audio"; audio_url: string };

async function sampleWindows(
  lease: AstraVideoJob["lease"],
  windows: Window[],
  request: z.infer<typeof view>,
  hasAudio: boolean,
  remainingFrames: number
) {
  const step = 1000 / Number(request.fps);
  const expected = windows.reduce((sum, w) => sum + Math.ceil((w.end_ms - w.start_ms) / step), 0);
  if (
    expected > Math.min(32, remainingFrames) ||
    (hasAudio && windows.some((w) => w.end_ms - w.start_ms < 13))
  )
    throw new VideoFailure(422);
  const { frames, audio } = await lease.read(windows, request.fps, request.short_side);
  if (
    frames.length !== expected ||
    (hasAudio ? audio?.length !== windows.length : audio !== undefined)
  )
    throw new VideoFailure(422);
  const output: MediaPart[] = [];
  const timestamps: number[] = [];
  for (const [i, w] of windows.entries()) {
    for (let start = w.start_ms; start < w.end_ms; start += step) {
      const { pts_ms: pts, image_url } = frames[timestamps.length];
      if (
        !Number.isFinite(pts) ||
        pts < start ||
        pts >= Math.min(start + step, w.end_ms) ||
        !image_url.startsWith("data:image/png;base64,iVBORw0KGgo")
      )
        throw new VideoFailure(422);
      timestamps.push(pts);
      output.push(
        { type: "input_text", text: `PTS ${pts} ms` },
        { type: "input_image", image_url }
      );
    }
    if (hasAudio) output.push(...alignedAudioParts(w, audio?.[i]));
  }
  return { output, timestamps };
}

function gaps(span: Window, windows: Span[]) {
  const result: Span[] = [];
  let cursor = span.start_ms;
  for (const [start, end] of [...windows].sort(([a], [b]) => a - b)) {
    if (start > cursor) result.push([cursor, start]);
    cursor = Math.max(cursor, end);
  }
  if (cursor < span.end_ms) result.push([cursor, span.end_ms]);
  return result;
}
export function astraVideoAccountId(credentials: ProviderCredentials): string | null {
  if (
    !credentials.accessToken ||
    credentials.apiKey ||
    isCodexPatCredentials(credentials) ||
    codexCredentialBindingMismatch(credentials.accessToken, credentials.providerSpecificData)
  )
    return null;
  return codexAccountId(credentials.providerSpecificData);
}
export function videoErrorStatus(error: unknown, fallback = 502) {
  const status = (error as { status?: number })?.status;
  return status && [400, 401, 403, 404, 413, 415, 422, 429, 502, 503, 504].includes(status)
    ? status
    : fallback;
}
export async function runAstraVideo({
  job,
  transport,
  model,
  credentials,
  connectionId,
  current,
  settle,
}: Context) {
  const deadline = AbortSignal.timeout(90000);
  const signal = AbortSignal.any([deadline, job.signal, job.lease.signal]);
  const session = randomUUID();
  const { accessToken, astraCatalog } = credentials;
  const account = astraVideoAccountId(credentials);
  if (
    !isAstraRequest(model) ||
    !astraCatalog?.revalidate ||
    !connectionId ||
    !accessToken ||
    typeof account !== "string" ||
    !account.trim() ||
    credentials.apiKey
  )
    throw new VideoFailure(403);
  const check = () => {
    signal.throwIfAborted();
    if (
      !current() ||
      credentials.connectionId !== connectionId ||
      credentials.accessToken !== accessToken ||
      astraVideoAccountId(credentials) !== account
    )
      throw new VideoFailure(403);
  };
  const authorize = async () => {
    check();
    await job.lease.checkpoint();
    await job.authorize(connectionId, account);
    check();
  };
  const history: unknown[] = [];
  const calls = new Set<string>(),
    reads = new Set<string>(),
    responses = new Set<string>();
  const usage = { input_tokens: 0, output_tokens: 0 };
  const pts_ms: number[] = [],
    windows_ms: Span[] = [];
  let remainingBytes = 32 * 1024 * 1024;
  try {
    await authorize();
    if (
      job.source instanceof Uint8Array &&
      (!job.source.byteLength || job.source.byteLength > 16 * 1024 * 1024)
    )
      throw new VideoFailure(413);
    const clip = clipSchema.parse(await job.lease.probe(job.source));
    if (clip.has_audio && !job.audioAllowed) throw new VideoFailure(403);
    if (clip.has_audio && !astraCatalog.supportsAudio) throw new VideoFailure(422);
    let remainingAudioMs = MAX_AUDIO_MS;
    const parsed = interval.safeParse(
      job.interval === undefined ? { start_ms: 0, end_ms: clip.duration_ms } : job.interval
    );
    if (
      !parsed.success ||
      parsed.data.start_ms >= parsed.data.end_ms ||
      parsed.data.end_ms > clip.duration_ms
    )
      throw new VideoFailure(400);
    const span = parsed.data;
    const overview = overviewWindows(span);
    const initial = { ...span, fps: "1", short_side: "256" };
    history.push({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: job.prompt }],
    });
    for (let index = 0; index <= MAX_READS; index++) {
      await authorize();
      const choice = index === 0 ? { type: "function", name: "video_view" } : "auto";
      const soundtrack = clip.has_audio
        ? `Each window includes mono audio starting at its labeled timestamp. Match speech to frame timestamps. ${remainingAudioMs} audio ms remaining.`
        : "No audio.";
      const plan =
        index === 0
          ? `First call video_view exactly ${JSON.stringify(initial)}. This required overview samples only ${JSON.stringify(overview.map((w) => [w.start_ms, w.end_ms]))} ms.`
          : `Sampled windows in ms: ${JSON.stringify(windows_ms)}. Unobserved gaps: ${JSON.stringify(gaps(span, windows_ms))}.`;
      const instructions = `Clip ${JSON.stringify(clip)}. ${plan} Refine only inside [${span.start_ms},${span.end_ms}) ms using absolute timestamps. For follow-up calls only, request a short window for missing evidence; duration in seconds times fps must be at most ${Math.min(32, 64 - pts_ms.length)}. Report only sampled evidence, never continuous inspection. Remaining: ${MAX_READS - index} reads, ${64 - pts_ms.length} frames (max 32/read), ${remainingBytes} replay bytes, ${MAX_READS + 1 - index} sends. ${soundtrack}`;
      const body = {
        ...structuredClone(job.options),
        _nativeCodexPassthrough: true,
        model,
        stream: true,
        store: false,
        include: ["reasoning.encrypted_content"],
        parallel_tool_calls: false,
        tool_choice: structuredClone(choice),
        tools: [structuredClone(tool)],
        instructions,
        input: structuredClone(history),
        prompt_cache_key: session,
      };
      let sent = false;
      const started = Date.now();
      const accounting: { usage: Usage | null; tier?: string } = { usage: null };
      const turn = await (async () => {
        try {
          const response = await transport(
            { model, body, credentials, signal },
            {
              session,
              authorize,
              debit(headers, bytes) {
                if (
                  sent ||
                  headers.get("chatgpt-account-id") !== account ||
                  headers.get("authorization") !== `Bearer ${accessToken}`
                )
                  throw new VideoFailure(403);
                if (bytes.byteLength > remainingBytes) throw new VideoFailure(413);
                const wire = JSON.parse(new TextDecoder().decode(bytes));
                if (
                  wire.model !== astraCatalog.id ||
                  wire.prompt_cache_key !== session ||
                  wire.store !== false ||
                  wire.parallel_tool_calls !== false ||
                  wire.stream !== true ||
                  wire.instructions !== instructions ||
                  !isDeepStrictEqual(wire.include, ["reasoning.encrypted_content"]) ||
                  !isDeepStrictEqual(wire.tool_choice, choice) ||
                  !isDeepStrictEqual(wire.tools, [tool]) ||
                  !isDeepStrictEqual(wire.input, history)
                )
                  throw new VideoFailure();
                check();
                accounting.tier =
                  typeof wire.service_tier === "string" ? wire.service_tier : undefined;
                remainingBytes -= bytes.byteLength;
                sent = true;
              },
            }
          );
          const onText = job.onText;
          return await readTurn(
            response,
            astraCatalog.id,
            signal,
            (value) => {
              accounting.usage = value;
            },
            sent && index > 0 && pts_ms.length && onText
              ? async (delta, responseId) => {
                  if (responses.has(responseId)) throw new VideoFailure();
                  await onText(delta, signal, authorize);
                }
              : undefined
          );
        } finally {
          if (sent) settle(`${session}:${index}`, accounting.usage, started, accounting.tier);
        }
      })();
      await authorize();
      if (!sent || responses.has(turn.id)) throw new VideoFailure();
      responses.add(turn.id);
      if (accounting.usage) {
        usage.input_tokens += accounting.usage.input_tokens;
        usage.output_tokens += accounting.usage.output_tokens;
      }
      const actions = turn.output.filter((part) => part.type !== "reasoning");
      const action = actions[0];
      if (actions.length !== 1) throw new VideoFailure();
      if (action.type === "message") {
        const text = action.content.map((part) => part.text).join("");
        if (index === 0 || !text.trim() || !pts_ms.length) throw new VideoFailure(422);
        await authorize();
        return {
          text,
          deltas: turn.deltas.length ? turn.deltas : [text],
          usage,
          omniroute_video: {
            windows_ms,
            pts_ms,
            gaps_ms: gaps(span, windows_ms),
            ...(clip.has_audio ? { audio_windows_ms: windows_ms } : {}),
          },
        };
      }
      if (index === MAX_READS) throw new VideoFailure(422);
      const request = view.parse(JSON.parse(action.arguments));
      const key = JSON.stringify(request);
      if (
        calls.has(action.call_id) ||
        reads.has(key) ||
        request.start_ms < span.start_ms ||
        request.end_ms > span.end_ms ||
        request.start_ms >= request.end_ms ||
        (!index && !isDeepStrictEqual(request, initial))
      )
        throw new VideoFailure();
      calls.add(action.call_id);
      reads.add(key);
      const windows =
        index === 0 ? overview : [{ start_ms: request.start_ms, end_ms: request.end_ms }];
      const audioMs = clip.has_audio
        ? windows.reduce((sum, w) => sum + w.end_ms - w.start_ms, 0)
        : 0;
      if (audioMs > remainingAudioMs) throw new VideoFailure(422);
      remainingAudioMs -= audioMs;
      await authorize();
      const { output, timestamps } = await sampleWindows(
        job.lease,
        windows,
        request,
        clip.has_audio,
        64 - pts_ms.length
      );
      pts_ms.push(...timestamps);
      for (const w of windows) windows_ms.push([w.start_ms, w.end_ms]);
      history.push(...turn.output, {
        type: "function_call_output",
        call_id: action.call_id,
        output,
      });
    }
    throw new VideoFailure(422);
  } catch (error) {
    if (deadline.aborted) throw new VideoFailure(504);
    if (job.lease.signal.aborted)
      throw new VideoFailure(videoErrorStatus(job.lease.signal.reason, 503));
    throw error;
  } finally {
    history.length = 0;
  }
}
