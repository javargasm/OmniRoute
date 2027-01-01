import { z } from "zod";
import { videoFileId, videoMime, videoPurpose, videoUploadLimit } from "./fileId";
import { isLiveAstraVideoKey, readAstraVideoPolicy, resolveAstraVideoGrant } from "./grants";
import { AstraWorkerError, connectWorker, endpoint } from "./worker";

export type FileCaller = { apiKey: string | null; keyId: string | null; signal: AbortSignal };
const metadata = z.strictObject({
  id: videoFileId,
  bytes: z.number().int().positive().max(videoUploadLimit),
  mime: videoMime,
  created_at: z.number().int().positive(),
  expires_at: z.number().int().positive(),
});
function publicFile({ mime, ...data }: z.infer<typeof metadata>) {
  return {
    ...data,
    object: "file",
    purpose: videoPurpose,
    filename: `video.${mime.split("/")[1]}`,
  };
}
async function owner({ apiKey, keyId }: FileCaller) {
  if (!apiKey || !keyId || !(await isLiveAstraVideoKey(apiKey, keyId)))
    throw new AstraWorkerError(403);
  if (process.env.OMNIROUTE_ASTRA_VIDEO_ENABLED !== "1") throw new AstraWorkerError(503);
  const policy = await readAstraVideoPolicy();
  if (!policy) throw new AstraWorkerError(503);
  const grant = resolveAstraVideoGrant(policy, keyId);
  if (!grant) throw new AstraWorkerError(403);
  const { workspaceId, principalId, revision } = grant;
  return { keyId, workspaceId, principalId, revision };
}

export async function videoFileOperation(
  caller: FileCaller,
  op: "stat" | "delete",
  id: string,
  socketPath = endpoint
) {
  if (!videoFileId.safeParse(id).success) throw new AstraWorkerError(404);
  const identity = await owner(caller);
  const channel = connectWorker(socketPath, caller.signal);
  try {
    const request = { op, id, ...identity };
    if (op === "stat") return publicFile(await channel.rpc(request, metadata));
    await channel.rpc(request, z.strictObject({ ok: z.literal(true) }));
    return { id, object: "file", deleted: true };
  } finally {
    channel.abort();
  }
}

// Finish only after the entire multipart envelope, including trailing fields, validated.
export async function beginVideoUpload(caller: FileCaller, mime: string, socketPath = endpoint) {
  if (!videoMime.safeParse(mime).success) throw new AstraWorkerError(415);
  const identity = await owner(caller);
  const channel = connectWorker(socketPath, caller.signal);
  try {
    await channel.rpc({ op: "upload", ...identity, mime }, z.strictObject({ ok: z.literal(true) }));
    let bytes = 0;
    return {
      async write(chunk: Buffer) {
        bytes += chunk.length;
        if (bytes > videoUploadLimit) throw new AstraWorkerError(413);
        for (let offset = 0; offset < chunk.length; offset += 65536)
          await channel.writeChunk(chunk.subarray(offset, offset + 65536));
      },
      async commit() {
        if (!bytes) throw new AstraWorkerError(400);
        if ((await owner(caller)).revision !== identity.revision) throw new AstraWorkerError(403);
        const file = await channel.rpc(null, metadata);
        if (file.mime !== mime || file.bytes !== bytes) throw new AstraWorkerError(503);
        return publicFile(file);
      },
      abort: channel.abort,
    };
  } catch (error) {
    channel.abort();
    throw error;
  }
}
