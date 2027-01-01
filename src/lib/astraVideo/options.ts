import { z } from "zod";
import type { AstraVideoJob } from "@omniroute/open-sse/services/astraVideo/loop.ts";
import { normalizeCodexServiceTier } from "@/lib/providers/requestDefaults";

const effort = z.string().trim().min(1).max(32).toLowerCase();
const options = z.object({
  reasoning: z.object({ effort: effort.optional() }).optional(),
  reasoning_effort: effort.optional(),
  service_tier: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.enum(["auto", "default", "fast", "priority", "flex", "scale", "ultrafast"]))
    .optional(),
});

// Only these selectors may accompany the server-built replay, never arbitrary reasoning fields.
export function astraVideoOptions(body: unknown): NonNullable<AstraVideoJob["options"]> | null {
  const parsed = options.safeParse(body);
  if (!parsed.success) return null;
  const { reasoning, reasoning_effort, service_tier } = parsed.data;
  const selected = reasoning?.effort ?? reasoning_effort;
  return {
    ...(selected ? { reasoning: { effort: selected } } : {}),
    ...(service_tier
      ? { service_tier: normalizeCodexServiceTier(service_tier) ?? service_tier }
      : {}),
  };
}
