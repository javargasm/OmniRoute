import { randomUUID } from "node:crypto";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeStream } from "node:stream/web";
import busboy from "busboy";
import { z } from "zod";
import { beginVideoUpload, type FileCaller } from "@/lib/astraVideo/files";
import { videoPurpose, videoUploadLimit } from "@/lib/astraVideo/fileId";
import { AstraWorkerError } from "@/lib/astraVideo/worker";

const genericLimit = 512 * 1024 * 1024;
const overhead = 64 * 1024;
const fieldsSchema = z.object({
  purpose: z.string().trim().min(1).max(128),
  "expires_after[anchor]": z.string().optional(),
  "expires_after[seconds]": z.string().optional(),
});

async function openSpool() {
  const path = join(tmpdir(), `omniroute-upload-${randomUUID()}`);
  const handle = await open(path, "wx+", 0o600);
  try {
    await unlink(path);
    return handle;
  } catch (error) {
    await handle.close();
    await unlink(path);
    throw error;
  }
}

export async function readFileMultipart(request: Request, caller: FileCaller) {
  const contentType = request.headers.get("content-type") ?? "";
  if (!request.body || !/^multipart\/form-data\s*;/i.test(contentType))
    throw new AstraWorkerError(400);
  const size = Number(request.headers.get("content-length") ?? 0);
  if (!Number.isSafeInteger(size) || size < 0) throw new AstraWorkerError(400);
  if (size > genericLimit + overhead) throw new AstraWorkerError(413);
  const fields: Record<string, string> = Object.create(null);
  const chunks: Buffer[] = [];
  let spool: FileHandle | undefined;
  let fileInfo: busboy.FileInfo | undefined;
  let transfer: Promise<void> | undefined;
  let upload: Awaited<ReturnType<typeof beginVideoUpload>> | undefined;
  let limit = genericLimit,
    received = 0,
    bytes = 0;
  const signal = AbortSignal.any([caller.signal, AbortSignal.timeout(90000)]);
  let parser: busboy.Busboy;
  try {
    parser = busboy({
      headers: { "content-type": contentType },
      limits: { files: 1, fields: 8, fieldSize: 1024, fileSize: genericLimit + 1 },
    });
  } catch {
    throw new AstraWorkerError(400);
  }
  // Undici queues the final FormData close in a microtask. Reject immediately,
  // but defer destroying the pipeline until that close has settled.
  let invalid = false;
  const reject = () => {
    if (invalid) return;
    invalid = true;
    setImmediate(() => parser.destroy(new AstraWorkerError(400)));
  };
  parser.on("fieldsLimit", reject);
  parser.on("filesLimit", reject);
  parser.on("field", (name, value, info) => {
    if (info.valueTruncated || Object.hasOwn(fields, name)) return reject();
    fields[name] = name === "purpose" ? value.trim() : value;
  });
  parser.on("file", (name, file, info) => {
    file.once("error", (error) => parser.destroy(error));
    if (invalid || name !== "file" || fileInfo || !info.filename) {
      file.resume();
      return reject();
    }
    fileInfo = info;
    const purpose = fields.purpose;
    if (purpose === videoPurpose) limit = videoUploadLimit;
    transfer = (async () => {
      if (size > limit + overhead || received > limit + overhead) throw new AstraWorkerError(413);
      if (purpose === videoPurpose)
        upload = await beginVideoUpload({ ...caller, signal }, info.mimeType);
      else if (purpose === undefined) spool = await openSpool();
      for await (const chunk of file) {
        signal.throwIfAborted();
        if (invalid) throw new AstraWorkerError(400);
        bytes += chunk.length;
        if (bytes > limit) throw new AstraWorkerError(413);
        if (upload) await upload.write(chunk);
        else if (spool) await spool.writeFile(chunk, { signal });
        else chunks.push(chunk);
      }
      if (file.truncated) throw new AstraWorkerError(413);
    })();
    void transfer.catch((error) => parser.destroy(error));
  });
  const budget = new Transform({
    transform(chunk, _encoding, done) {
      received += chunk.length;
      done(received > limit + overhead ? new AstraWorkerError(413) : null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(request.body as NodeStream<Uint8Array>), budget, parser, {
      signal,
    });
    await transfer;
    signal.throwIfAborted();
    const parsed = fieldsSchema.safeParse(fields);
    if (invalid || !parsed.success || !fileInfo) throw new AstraWorkerError(400);
    const video = parsed.data.purpose === videoPurpose;
    if (video) {
      if (Object.keys(fields).length !== 1) throw new AstraWorkerError(400);
      if (bytes > videoUploadLimit || Math.max(size, received) > videoUploadLimit + overhead)
        throw new AstraWorkerError(413);
      upload ??= await beginVideoUpload({ ...caller, signal }, fileInfo.mimeType);
    }
    // Only the generic Files store requires a contiguous buffer.
    const content = video
      ? undefined
      : spool
        ? Buffer.allocUnsafe(bytes)
        : Buffer.concat(chunks, bytes);
    if (spool) {
      for (let pos = 0; pos < bytes;) {
        signal.throwIfAborted();
        // The worker socket may still own the previous block after write returns.
        const length = Math.min(65536, bytes - pos);
        const block = content ? content.subarray(pos, pos + length) : Buffer.allocUnsafe(length);
        const { bytesRead } = await spool.read(block, 0, length, pos);
        if (!bytesRead) throw new AstraWorkerError(503);
        if (upload) await upload.write(block.subarray(0, bytesRead));
        pos += bytesRead;
      }
      signal.throwIfAborted();
    }
    if (upload) return { video: await upload.commit() } as const;
    return {
      file: {
        filename: fileInfo.filename,
        mimeType: fileInfo.mimeType,
        content,
        bytes,
      },
      fields: parsed.data,
    } as const;
  } catch (error) {
    if (signal.aborted) throw new AstraWorkerError(caller.signal.aborted ? 499 : 504);
    if (error instanceof AstraWorkerError) throw error;
    throw new AstraWorkerError(400);
  } finally {
    await Promise.allSettled(transfer ? [transfer] : []);
    try {
      upload?.abort();
    } finally {
      await spool?.close();
    }
  }
}
