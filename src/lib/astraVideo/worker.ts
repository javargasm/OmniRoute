import { once } from "node:events";
import { createConnection } from "node:net";
import { z } from "zod";
import {
  MAX_VIDEO_MS,
  MAX_OVERVIEW_WINDOWS,
} from "@omniroute/open-sse/services/astraVideo/windows.ts";
import { audioWindow } from "@omniroute/open-sse/services/astraVideo/audio.ts";
import type { VideoSource } from "@omniroute/open-sse/services/astraVideo/loop.ts";
import { videoFileReference } from "./fileId";
import { astraLeaseOwnerSchema } from "./grants";

export const endpoint = "/run/astra-video/worker.sock";
const limit = 32 * 1024 * 1024;
const ok = z.object({ ok: z.literal(true) }).strict();
const failed = z.object({ status: z.number().int().min(400).max(599) }).strict();
const metadata = z
  .object({
    duration_ms: z.number().int().positive().max(MAX_VIDEO_MS),
    width: z.number().int().positive().max(1920),
    height: z.number().int().positive().max(1920),
    fps: z.number().positive().max(60),
    has_audio: z.boolean(),
  })
  .strict();
const samples = z
  .object({
    audio: z.array(audioWindow).min(1).max(MAX_OVERVIEW_WINDOWS).optional(),
    frames: z
      .array(
        z
          .object({
            pts_ms: z.number().nonnegative().lt(MAX_VIDEO_MS),
            image_url: z.string().startsWith("data:image/png;base64,"),
          })
          .strict()
      )
      .min(1)
      .max(32),
  })
  .strict();

export class AstraWorkerError extends Error {
  readonly status: number;
  constructor(status: number) {
    super("Astra video worker request failed");
    this.status = status;
  }
}

export interface AstraLease {
  readonly signal: AbortSignal;
  checkpoint(): Promise<void>;
  probe(bytes: VideoSource): Promise<z.infer<typeof metadata>>;
  read(
    windows: readonly { start_ms: number; end_ms: number }[],
    fps: "1" | "2" | "4" | "8",
    shortSide: "256" | "512" | "768"
  ): Promise<z.infer<typeof samples>>;
  close(): Promise<void>;
}

type Owner = z.infer<typeof astraLeaseOwnerSchema> & { signal?: AbortSignal };

// One ordered RPC at a time; EOF invalidates this generation even during inference.
export async function acquireAstraLease(owner: Owner, socketPath = endpoint): Promise<AstraLease> {
  const { signal, ...identity } = owner;
  if (signal?.aborted) throw new AstraWorkerError(503);
  const parsedOwner = astraLeaseOwnerSchema.safeParse(identity);
  if (!parsedOwner.success) throw new AstraWorkerError(400);
  const { rpc, controller, abort, busy } = connectWorker(socketPath, signal);
  await rpc({ op: "lease", ...parsedOwner.data }, ok);
  return {
    signal: controller.signal,
    async checkpoint() {
      await rpc({ op: "check" }, ok);
    },
    async probe(bytes) {
      if (!(bytes instanceof Uint8Array)) {
        const ref = videoFileReference.safeParse(bytes);
        if (!ref.success) throw new AstraWorkerError(400);
        return rpc({ op: "probe_file", id: ref.data.file_id }, metadata);
      }
      if (!bytes.byteLength || bytes.byteLength > 16 * 1024 * 1024)
        throw new AstraWorkerError(bytes.byteLength ? 413 : 400);
      return rpc({ op: "probe", size: bytes.byteLength }, metadata, bytes);
    },
    read: (windows, fps, shortSide) =>
      rpc({ op: "read", windows, fps, short_side: shortSide }, samples),
    async close() {
      if (!controller.signal.aborted && !busy()) {
        try {
          await rpc({ op: "close" }, ok);
        } finally {
          abort();
        }
      } else abort();
    },
  };
}

// A null command commits an upload with the zero-length binary terminator.
export function connectWorker(socketPath: string, signal?: AbortSignal) {
  if (signal?.aborted) throw new AstraWorkerError(499);
  const socket = createConnection({ path: socketPath });
  const controller = new AbortController();
  let pending: { resolve: (data: unknown) => void; reject: (err: Error) => void } | undefined;
  let parts: Buffer[] = [];
  let size = 0;
  const deadline = setTimeout(() => stop(504), 90000);
  function abort() {
    stop(signal?.reason instanceof AstraWorkerError ? signal.reason.status : 503);
  }
  function stop(status: number) {
    if (controller.signal.aborted) return;
    clearTimeout(deadline);
    signal?.removeEventListener("abort", abort);
    const err = new AstraWorkerError(status);
    controller.abort(err);
    pending?.reject(err);
    pending = undefined;
    parts = [];
    socket.destroy();
  }
  signal?.addEventListener("abort", abort, { once: true });
  socket.on("error", abort).on("close", abort).on("end", abort);
  socket.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > limit) return stop(413);
    parts.push(chunk);
    const newline = chunk.indexOf(10);
    if (newline < 0) return;
    if (newline !== chunk.length - 1) return stop(503);
    try {
      const reply: unknown = JSON.parse(Buffer.concat(parts, size).toString("utf8"));
      parts = [];
      size = 0;
      const error = failed.safeParse(reply);
      if (error.success) return stop(error.data.status);
      if (!pending) return stop(503);
      pending.resolve(reply);
      pending = undefined;
    } catch {
      stop(503);
    }
  });
  async function rpc<T>(
    request: object | null,
    schema: z.ZodType<T>,
    bytes?: Uint8Array
  ): Promise<T> {
    controller.signal.throwIfAborted();
    if (pending) throw new AstraWorkerError(429);
    const reply = await new Promise<unknown>((resolve, reject) => {
      pending = { resolve, reject };
      socket.write(request === null ? Buffer.alloc(4) : JSON.stringify(request) + "\n");
      if (bytes) socket.write(bytes);
    });
    const parsed = schema.safeParse(reply);
    if (!parsed.success) {
      stop(503);
      throw new AstraWorkerError(503);
    }
    return parsed.data;
  }
  async function writeChunk(chunk: Buffer) {
    controller.signal.throwIfAborted();
    const prefix = Buffer.allocUnsafe(4);
    prefix.writeUInt32BE(chunk.length);
    socket.write(prefix);
    if (!socket.write(chunk)) {
      try {
        await once(socket, "drain", { signal: controller.signal });
      } catch {
        controller.signal.throwIfAborted();
        throw new AstraWorkerError(503);
      }
    }
  }
  return { rpc, controller, abort, busy: () => !!pending, writeChunk };
}
