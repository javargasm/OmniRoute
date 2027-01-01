import { z } from "zod";

import { interval } from "@omniroute/open-sse/services/astraVideo/windows.ts";

const intervalSchema = interval.refine((v) => v.end_ms > v.start_ms);
export type VideoInterval = z.infer<typeof intervalSchema>;

export const videoCoverageSchema = z
  .object({
    video_coverage: z.enum(["overview", "interval", "exhaustive"]).optional(),
    video_interval: intervalSchema.optional(),
  })
  .refine(({ video_coverage, video_interval }) => {
    if (video_coverage === "interval") return video_interval !== undefined;
    if (video_coverage === "overview") return video_interval === undefined;
    return true;
  });
