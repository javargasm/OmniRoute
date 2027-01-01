import { buildErrorBody } from "@omniroute/open-sse/utils/error";
import { CORS_HEADERS } from "@/shared/utils/cors";
import { videoFileOperation, type FileCaller } from "@/lib/astraVideo/files";
import { AstraWorkerError } from "@/lib/astraVideo/worker";

export const videoHeaders = { ...CORS_HEADERS, "Cache-Control": "private, no-store" };
export function uploadFailure(error: unknown) {
  const messages: Record<number, string> = {
    400: "Invalid multipart upload",
    403: "Video upload not permitted",
    404: "File not found",
    413: "File exceeds upload limit",
    415: "Expected an MP4 or WebM file",
    429: "Video file capacity exceeded",
    499: "Upload cancelled",
    503: "Video storage unavailable",
    504: "Upload timed out",
  };
  const status =
    error instanceof AstraWorkerError && Object.hasOwn(messages, error.status) ? error.status : 500;
  return Response.json(buildErrorBody(status, messages[status] ?? "Upload failed"), {
    status,
    headers: videoHeaders,
  });
}
export async function videoItem(request: Request, caller: Omit<FileCaller, "signal">, id: string) {
  try {
    const item = await videoFileOperation(
      { ...caller, signal: request.signal },
      request.method === "DELETE" ? "delete" : "stat",
      id
    );
    return Response.json(item, { headers: videoHeaders });
  } catch (error) {
    return uploadFailure(error);
  }
}
