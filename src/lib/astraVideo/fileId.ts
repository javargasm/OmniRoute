import { z } from "zod";

export const videoFileId = z.string().regex(/^file-av-[0-9a-f]{32}$/);
export const videoFileReference = z.strictObject({ file_id: videoFileId });
export type VideoFileReference = z.infer<typeof videoFileReference>;
export const videoMime = z.enum(["video/mp4", "video/webm"]);
export const videoUploadLimit = 128 * 1024 * 1024;
export const videoPurpose = "astra_video";
