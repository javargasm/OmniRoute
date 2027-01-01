import { z } from "zod";

// Timeline coordinates and cumulative media budgets are independent.
export const MAX_VIDEO_MS = 300_000;
export const MAX_AUDIO_MS = 60_000;
export const MAX_OVERVIEW_WINDOWS = 8;
export const MAX_READS = 4;
export const MAX_WINDOWS = MAX_OVERVIEW_WINDOWS + MAX_READS - 1;

export const interval = z.strictObject({
  start_ms: z.number().int().nonnegative().lt(MAX_VIDEO_MS),
  end_ms: z.number().int().positive().max(MAX_VIDEO_MS),
});
export type VideoWindow = z.infer<typeof interval>;

/** Anchor both ends of the selected span. Keep room for dense follow-up reads. */
export function overviewWindows({ start_ms, end_ms }: VideoWindow): VideoWindow[] {
  const duration = end_ms - start_ms;
  if (duration <= 24_000) return [{ start_ms, end_ms }];
  // Preserve start / middle / end for existing clips, then add one window per 30 s.
  const count = Math.min(MAX_OVERVIEW_WINDOWS, Math.max(3, 1 + Math.ceil(duration / 30_000)));
  return Array.from({ length: count }, (_, i) => {
    const start = start_ms + Math.floor((i * (duration - 2000)) / (count - 1));
    return { start_ms: start, end_ms: start + 2000 };
  });
}
