import {
  getMaxEffortWhenThinkingDisabled,
  isAdaptiveThinkingOnly,
  rejectsThinkingDisabled,
} from "@/shared/constants/modelSpecs.ts";
export { isAdaptiveThinkingOnly, rejectsThinkingDisabled };

type JsonRecord = Record<string, unknown>;
const DIRECT_ANTHROPIC_API_PROVIDERS = new Set(["anthropic", "claude"]);

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

/**
 * `{ output_config }` with the effort that stands for a manual budget, or nothing when the body
 * already names an effort. Stops at "high": a number must not turn into xhigh or max, which some
 * models reject.
 */
function effortFromBudget(
  record: JsonRecord,
  thinking: JsonRecord,
  model: string,
  clientBudget?: number
): JsonRecord {
  const budget = clientBudget ?? Number(thinking.budget_tokens);
  if (thinking.type !== "enabled" || !(budget > 0) || !/claude/i.test(model)) return {};
  const outputConfig = asRecord(record.output_config);
  const named =
    outputConfig?.effort ?? record.reasoning_effort ?? asRecord(record.reasoning)?.effort;
  if (named) return {};
  const effort = budget <= 1024 ? "low" : budget <= 10240 ? "medium" : "high";
  return { output_config: { ...outputConfig, effort } };
}

/**
 * Collapse manual extended thinking to adaptive for Claude models that no longer accept it.
 *
 * Claude Opus 4.7 and later (Opus 4.7/4.8/5, Fable 5) removed manual extended thinking: the
 * Messages API returns HTTP 400 for `thinking.type:"enabled"` and for ANY
 * `thinking.budget_tokens`. Reasoning is steered exclusively by `output_config.effort`
 * (Anthropic's current model migration guidance). OmniRoute can still produce a manual
 * thinking block on these models from several paths — a Claude-native passthrough client
 * sending the legacy shape, the OpenAI→Claude translator's reasoning_effort buckets, or a
 * per-model thinking default — so this is the final, provider-agnostic guard keyed on the
 * target model.
 *
 * Returns a NEW object only when it changes the body:
 *   - `thinking.type:"enabled"` → `"adaptive"` (the only supported enabled mode);
 *   - `thinking.budget_tokens` / `thinking.max_tokens` → dropped (rejected extras).
 * `thinking.type:"adaptive"` is left as-is (just stripped of any stray budget), and
 * `thinking.type:"disabled"` is left untouched — that's handled separately by
 * `normalizeThinkingForModel` for models that reject `disabled` (#3554), and by
 * `normalizeClaudeDisabledThinkingEffort` for direct Anthropic API constraints.
 *
 * A manual budget on a Claude model is the client's only level signal: unless the body already
 * names an effort, it becomes `output_config.effort` (`deriveEffort: false` turns this off).
 * `clientBudget` is the number to read when the one in the body was shrunk on the way here.
 *
 * No-op (returns the same reference) when the model is not adaptive-only, when there is no
 * thinking object, or when the thinking object already carries no manual-budget signal —
 * so adaptive defaults and effort hints reach the model unchanged.
 */
export function normalizeClaudeAdaptiveThinking<T extends Record<string, unknown>>(
  body: T,
  model: string | null | undefined,
  deriveEffort = true,
  clientBudget?: number
): T {
  if (!isAdaptiveThinkingOnly(model)) return body;
  const record = asRecord(body);
  if (!record) return body;

  const thinking = asRecord(record.thinking);
  if (!thinking) return body;

  const isManualType = thinking.type === "enabled";
  const hasBudget = thinking.budget_tokens !== undefined || thinking.max_tokens !== undefined;
  if (!isManualType && !hasBudget) return body;

  const nextThinking: JsonRecord = { ...thinking };
  if (nextThinking.type === "enabled") nextThinking.type = "adaptive";
  delete nextThinking.budget_tokens;
  delete nextThinking.max_tokens;

  const derived = deriveEffort && effortFromBudget(record, thinking, String(model), clientBudget);
  return { ...body, ...derived, thinking: nextThinking };
}

/**
 * Enforce the direct Anthropic Messages API restriction for disabled thinking.
 *
 * Claude Opus 5 and Haiku 5.5 accept `thinking.type:"disabled"` only through `high` effort.
 * This contract is verified for OmniRoute's two direct Anthropic API providers:
 * `anthropic` (API key) and `claude` (OAuth). GitHub Copilot and Claude Web use
 * separate upstream contracts and must not inherit this normalization.
 */
export function normalizeClaudeDisabledThinkingEffort<T extends Record<string, unknown>>(
  body: T,
  model: string | null | undefined,
  provider: string | null | undefined
): T {
  if (!provider || !DIRECT_ANTHROPIC_API_PROVIDERS.has(provider)) return body;

  const disabledEffortCap = getMaxEffortWhenThinkingDisabled(model);
  if (disabledEffortCap !== "high") return body;

  const record = asRecord(body);
  const thinking = asRecord(record?.thinking);
  const outputConfig = asRecord(record?.output_config);
  const effort = typeof outputConfig?.effort === "string" ? outputConfig.effort.toLowerCase() : "";
  if (thinking?.type !== "disabled" || !outputConfig || (effort !== "xhigh" && effort !== "max")) {
    return body;
  }

  return {
    ...body,
    output_config: { ...outputConfig, effort: disabledEffortCap },
  };
}

// Re-export model-spec predicates so executors can consume them without adding
// direct `open-sse/executors → src/` edges (check:boundary:ratchet).
export {
  isAdaptiveThinkingOnly as isClaudeAdaptiveOnlyModel,
  getMaxEffortWhenThinkingDisabled as getClaudeDisabledThinkingEffortCap,
};

/**
 * Reconcile Claude OAuth `thinking` and `output_config.effort` right before
 * `finalizeClaudeThinkingOptions` mutates the wire body in place:
 *   1. When thinking is turned off (`effThinking === "off"` or `thinking.type === "disabled"`),
 *      clamp `xhigh`/`max` down to `"high"` on models that cap disabled-thinking effort.
 *   2. When `output_config.effort` is `"xhigh"` or `"max"`, thinking was NOT turned off
 *      (`effThinking !== "off"` and `!toolChoiceForced`), and `tb.thinking` was omitted,
 *      attach `{ type: "adaptive" }` so Anthropic does not return HTTP 400
 *      ("output_config.effort 'xhigh' is not supported when thinking is disabled").
 */
export function reconcileClaudeOAuthThinkingAndEffort(
  tb: Record<string, unknown>,
  model: string | null | undefined,
  opts: {
    effThinking: string | undefined;
    toolChoiceForced: boolean;
    isLegacyHaiku: boolean;
  }
): void {
  const oc = asRecord(tb.output_config);
  const currentEffort = typeof oc?.effort === "string" ? oc.effort.toLowerCase() : "";
  if (!oc || (currentEffort !== "xhigh" && currentEffort !== "max")) return;

  const thinkingObj = asRecord(tb.thinking);
  if (opts.effThinking === "off" || thinkingObj?.type === "disabled") {
    const disabledEffortCap = getMaxEffortWhenThinkingDisabled(model);
    if (disabledEffortCap) {
      oc.effort = disabledEffortCap;
    }
    return;
  }

  if (!opts.toolChoiceForced && !opts.isLegacyHaiku && tb.thinking === undefined) {
    tb.thinking = { type: "adaptive" };
  }
}
