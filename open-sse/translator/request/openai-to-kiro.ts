/**
 * OpenAI to Kiro Request Translator
 * Converts OpenAI Chat Completions format to Kiro/AWS CodeWhisperer format
 */
import { register } from "../registry.ts";
import { FORMATS } from "../formats.ts";
import { v4 as uuidv4, v5 as uuidv5 } from "uuid";
import { clampKiroEffort, getKiroModelCapabilities } from "../../services/kiroModelCapabilities.ts";
import { capMaxOutputTokens, capThinkingBudget } from "@/lib/modelCapabilities";
import { fixedKiroProfileArn } from "../../services/kiroFixedProfile.ts";
import { isRegisteredFeatureFlagEnabled } from "../../utils/registeredFeatureFlag.ts";
import { KIRO_REPLAY_SENT_TURNS_FLAG, replayKiroSentTurns } from "./openai-to-kiro/replayStore.ts";
import {
  parseToolInput,
  normalizeKiroToolSchema,
  serializeToolResultContent,
  splitToolErrorMarker,
  toKiroToolUseId,
  KIRO_PLACEHOLDER_TOOL,
  historyHasToolBlocks,
  resolveKiroAssistantMessageId,
} from "./openai-to-kiro/messageHelpers.ts";
import {
  resolveKiroModelAlias,
  supportsKiroAdaptiveThinking,
  supportsKiroNativeReasoning,
  supportsKiroPromptThinking,
} from "./openai-to-kiro/adaptiveThinking.ts";

/**
 * Anthropic's direct-provider `[1m]` context-1m beta suffix. Kiro is AWS
 * Bedrock-backed and does not honor it, so forwarding a `kr/*` model id that
 * carries `[1m]` produces a malformed upstream model id at Bedrock.
 */
export const KIRO_UNSUPPORTED_CONTEXT_1M_SUFFIX = "[1m]";
export const KIRO_UNSUPPORTED_CONTEXT_1M_MESSAGE =
  "[kr/*] '[1m]' suffix is not supported by Kiro upstream. Kiro is AWS " +
  "Bedrock-backed and does not honor Anthropic's context-1m beta. Use a " +
  "direct-Anthropic provider for 1M-context routing.";

/**
 * Kiro is AWS Bedrock-backed, so Anthropic's direct-provider `[1m]` context
 * beta cannot be forwarded as part of a `kr/*` model id.
 */
export function hasUnsupportedKiroContextSuffix(model: unknown): boolean {
  return (
    typeof model === "string" && model.toLowerCase().includes(KIRO_UNSUPPORTED_CONTEXT_1M_SUFFIX)
  );
}

/**
 * Wrap system-prompt content in <system-reminder> tags before it is merged into
 * a Kiro user message. Kiro/CodeWhisperer has no `system` role, so without this
 * the system prompt would appear as raw user text (issue #2306).
 */
function wrapSystemReminder(text: string): string {
  return `<system-reminder>\n${text}\n</system-reminder>`;
}

/** Kiro rejects a `toolSpecification.description` longer than ~10000 chars. */
const KIRO_TOOL_DESC_MAX = 10000;

/** Kiro accepts at most four image attachments on one emitted user message. */
const KIRO_MAX_IMAGES = 4;

/** Kiro's per-image decoded-size ceiling, in bytes. */
const KIRO_MAX_IMAGE_BYTES = 3_750_000;

const KIRO_IMAGE_FORMATS = new Set(["png", "jpeg", "gif", "webp"]);

type KiroImageCandidate = { mimeType: string; data: string };
type KiroImage = { format: string; source: { bytes: string } };
type KiroReplayReasoning =
  { reasoningText: { text: string; signature: string } } | { redactedContent: string };

function asKiroRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstNonEmptyString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function redactedKiroReasoning(value: Record<string, unknown>): string | null {
  if (typeof value.redactedContent === "string") return value.redactedContent;
  if (typeof value.redacted_content === "string") return value.redacted_content;
  return null;
}

/**
 * Preserve only authentic replayable Kiro reasoning. Bedrock rejects plain
 * reasoning text without its original signature, so unsigned OpenAI-style
 * `reasoning_content` deliberately remains omitted. Opaque redacted reasoning
 * is replayed verbatim and takes precedence over any visible reasoning text.
 */
function extractKiroReplayReasoning(message: Record<string, unknown>): KiroReplayReasoning | null {
  const directReasoning = asKiroRecord(message.reasoningContent);
  const contentBlocks = Array.isArray(message.content) ? message.content : [];

  const directRedaction =
    redactedKiroReasoning(message) ??
    (directReasoning ? redactedKiroReasoning(directReasoning) : null);
  if (directRedaction !== null) return { redactedContent: directRedaction };

  for (const rawBlock of contentBlocks) {
    const block = asKiroRecord(rawBlock);
    if (!block) continue;
    const redaction = redactedKiroReasoning(block);
    if (redaction !== null) return { redactedContent: redaction };
    if (block.type === "redacted_thinking" && typeof block.data === "string") {
      return { redactedContent: block.data };
    }
  }

  const directReasoningText = directReasoning ? asKiroRecord(directReasoning.reasoningText) : null;
  const topLevelReasoningText = asKiroRecord(message.reasoningText);
  const directText = firstNonEmptyString(
    directReasoningText?.text,
    directReasoning?.text,
    typeof directReasoning?.reasoningText === "string" ? directReasoning.reasoningText : null,
    topLevelReasoningText?.text,
    typeof message.reasoningText === "string" ? message.reasoningText : null,
    typeof message.reasoningContent === "string" ? message.reasoningContent : null,
    message.reasoning_content
  );
  const directSignature = firstNonEmptyString(
    directReasoningText?.signature,
    directReasoning?.signature,
    topLevelReasoningText?.signature,
    message.signature,
    message.thinkingSignature
  );
  if (directText && directSignature) {
    return { reasoningText: { text: directText, signature: directSignature } };
  }

  let thinkingText = "";
  let thinkingSignature = "";
  for (const rawBlock of contentBlocks) {
    const block = asKiroRecord(rawBlock);
    if (!block || (block.type !== "thinking" && block.type !== "reasoning")) continue;
    const text = firstNonEmptyString(
      block.thinking,
      block.reasoningContent,
      block.reasoning_content,
      block.text
    );
    if (text) thinkingText += text;
    const signature = firstNonEmptyString(block.thinkingSignature, block.signature);
    if (signature) thinkingSignature = signature;
  }

  return thinkingText && thinkingSignature
    ? { reasoningText: { text: thinkingText, signature: thinkingSignature } }
    : null;
}

function normalizeKiroImageFormat(mimeType: string): string | null {
  const [primaryType, subtypeAndParameters] = mimeType.trim().toLowerCase().split("/", 2);
  if (primaryType !== "image") return null;

  const subtype = (subtypeAndParameters || "").split(";")[0]!.trim();
  const base = subtype.replace(/\+.*$/, "").replace(/^vnd\./, "");
  const canonical = base === "jpg" ? "jpeg" : base;
  return KIRO_IMAGE_FORMATS.has(canonical) ? canonical : null;
}

function extractKiroDataUrlImage(url: string): KiroImageCandidate | null {
  if (!url.startsWith("data:")) return null;
  const [header, data] = url.split(",", 2);
  if (!header || !data) return null;
  const [, ...parameters] = header.split(";");
  if (!parameters.some((parameter) => parameter.trim().toLowerCase() === "base64")) {
    return null;
  }

  return {
    mimeType: header.split(";", 1)[0]!.replace("data:", "").trim(),
    data,
  };
}

/**
 * Convert image candidates into Kiro's wire shape at the emitted-message
 * boundary. This keeps the limit across all input blocks merged into one Kiro
 * user turn; invalid, oversized, and fifth-plus images are silently omitted.
 * The estimate intentionally mirrors Kiro's reference client rather than
 * decoding/validating base64 here.
 */
function convertKiroImages(candidates: KiroImageCandidate[]): KiroImage[] {
  const images: KiroImage[] = [];

  for (const candidate of candidates) {
    const estimatedBytes = Math.ceil((candidate.data.length * 3) / 4);
    if (estimatedBytes > KIRO_MAX_IMAGE_BYTES || images.length >= KIRO_MAX_IMAGES) continue;

    const format = normalizeKiroImageFormat(candidate.mimeType);
    if (!format) continue;
    images.push({ format, source: { bytes: candidate.data } });
  }

  return images;
}

/** OpenAI- and Anthropic-shaped tool declarations, as clients actually send them. */
type KiroToolInput = {
  name?: string;
  description?: string;
  parameters?: unknown;
  input_schema?: unknown;
  function?: { name?: string; description?: string; parameters?: unknown };
};

/**
 * Build Kiro `toolSpecification` entries, relocating any oversized description
 * out of the schema and returning it separately.
 *
 * Kiro answers a raw upstream 400 for a description over
 * {@link KIRO_TOOL_DESC_MAX}, so the schema keeps a pointer and the full text is
 * handed back to be prepended to the current turn's content — the same
 * relocation kiro-gateway performs in
 * `converters_core.py::process_tools_with_long_descriptions`.
 *
 * The docs are *returned* rather than stashed on the message object, because the
 * tool-bearing user turn is moved into `history` on every multi-turn request
 * (see the currentMessage promotion below). Carrying them on the message lost
 * them there — the model then saw only the pointer and no documentation — and
 * also leaked an unknown `_toolDocs` field into the upstream payload, which Kiro
 * rejects.
 */
function buildKiroToolSpecs(tools: KiroToolInput[]): {
  specs: Array<Record<string, unknown>>;
  docs: string;
} {
  const docs: string[] = [];
  const specs = tools.map((t) => {
    const name = t.function?.name || t.name;
    let description = t.function?.description || t.description || "";

    if (!description.trim()) {
      description = `Tool: ${name}`;
    }

    if (description.length > KIRO_TOOL_DESC_MAX) {
      docs.push(`## Tool: ${name}\n\n${description}`);
      description = `[Full documentation in system prompt under '## Tool: ${name}']`;
    }

    return {
      toolSpecification: {
        name,
        description,
        inputSchema: {
          json: normalizeKiroToolSchema(
            t.function?.parameters || t.parameters || t.input_schema || {}
          ),
        },
      },
    };
  });

  return { specs, docs: docs.join("\n\n---\n\n") };
}

/**
 * Does this message carry Anthropic-style `tool_result` content blocks? Such a
 * user message is part of an open tool-result batch rather than new user input.
 */
function carriesToolResults(msg): boolean {
  return Array.isArray(msg?.content) && msg.content.some((c) => c.type === "tool_result");
}

/**
 * Lookahead for issue #8903: is the text-only assistant message at `index`
 * genuinely sandwiched inside a tool-result batch?
 *
 * True only when a later `tool` message (or a `tool_result` content block on a
 * user message) still belongs to the same assistant turn — i.e. it appears
 * before the conversation moves on with real user text or a new assistant
 * tool-call turn. Consecutive text-only assistant messages are skipped so a
 * `tool -> assistant -> assistant -> tool` run still counts as interleaved.
 *
 * Returning false for the ordinary `tool -> assistant(final reply)` shape is
 * what keeps that reply on the normal flush path instead of being deferred.
 */
function hasFollowingToolResult(messages, index: number): boolean {
  for (let j = index + 1; j < messages.length; j++) {
    const next = messages[j];
    if (next.role === "tool") return true;

    if (next.role === "user") {
      const blocks = Array.isArray(next.content) ? next.content : [];
      // A user message carrying only tool_result blocks is still part of the
      // batch; one with real text ends it.
      if (blocks.some((c) => c.type === "tool_result")) {
        const hasText = blocks.some((c) => (c.type === "text" || c.text) && c.text?.trim());
        if (!hasText) return true;
      }
      return false;
    }

    if (next.role === "assistant") {
      const isTextOnly =
        (!next.tool_calls || next.tool_calls.length === 0) &&
        !(Array.isArray(next.content) && next.content.some((c) => c.type === "tool_use"));
      // Skip further text-only assistant messages; a new tool-call turn ends
      // the current batch.
      if (isTextOnly) continue;
      return false;
    }

    // system or any other role ends the batch
    return false;
  }
  return false;
}

// Kiro validates that every toolResults entry answers a toolUse of the assistant turn right
// before it. An entry that does not (a truncated history, a duplicate or stray result) is moved
// into the message text so its content is kept and only the pairing is dropped.
function demoteUnpairedToolResults(userInputMessage, previousTurn) {
  const context = userInputMessage.userInputMessageContext;
  const useIds = new Set(
    (previousTurn?.assistantResponseMessage?.toolUses ?? []).map((u) => u.toolUseId)
  );
  const paired = [];
  const unpaired = [];
  for (const result of context.toolResults) {
    (useIds.has(result?.toolUseId) ? paired : unpaired).push(result);
  }
  if (unpaired.length === 0) return;

  const texts = (unpaired as OrphanToolResult[]).map(orphanToolResultText).join("\n\n");
  const originalContent = userInputMessage.content || "";
  userInputMessage.content = originalContent ? `${originalContent}\n\n${texts}` : texts;

  if (paired.length > 0) {
    context.toolResults = paired;
    return;
  }
  delete context.toolResults;
  if (Object.keys(context).length === 0) delete userInputMessage.userInputMessageContext;
}

/**
 * Convert OpenAI messages to Kiro format
 * Rules: system/tool/user -> user role, merge consecutive same roles
 */
type OrphanToolResult = {
  toolUseId?: string;
  status?: string;
  content?: Array<{ text?: string }>;
};

/**
 * Text for a tool result whose tool call is missing from the history (truncated conversation).
 * The status is lost with the toolResults field, so a failed run keeps the `[tool_error: true]`
 * line that claude-to-openai writes for it.
 */
function orphanToolResultText(tr: OrphanToolResult): string {
  const id = tr.toolUseId || "";
  const text = tr.content?.map((c) => c.text || "").join("\n") || "";
  const body = tr.status === "error" ? `[tool_error: true]\n${text}` : text;
  return id ? `[Tool Result (${id})]\n${body}` : `[Tool Result]\n${body}`;
}

function convertMessages(messages, tools, model) {
  let history = [];
  let currentMessage = null;

  let pendingUserContent = [];
  let pendingAssistantContent = [];
  let pendingToolResults = [];
  // Text-only assistant turns that arrived in the middle of an open tool-result
  // batch. They are held back so the batch stays contiguous, then emitted as
  // their own assistant turn right after the batch flushes — see
  // `interruptsOpenToolBatch` below (issue #8903).
  const KIRO_ORIGIN = process.env.KIRO_ORIGIN || "KIRO_CLI";
  let lastAssistantMsg: Record<string, unknown> | null = null;
  let deferredAssistantContent: string[] = [];
  let pendingImages: KiroImageCandidate[] = [];
  let pendingAssistantReasoning: KiroReplayReasoning | null = null;
  let pendingAssistantSource: Record<string, unknown> | null = null;
  let currentRole = null;
  let toolsAttached = false;
  let toolDocs = "";
  // The actual turn object that ends up carrying `toolDocs` (issue #13652).
  // `buildKiroPayload()` only prepends the doc block onto `currentMessage`, so
  // once this turn is demoted into `history` (any turn after the first, on a
  // resent multi-turn request) we need to know it was NOT promoted, and embed
  // the doc text directly onto it instead of letting it get re-glued onto
  // whatever the newest turn happens to be.
  let toolDocsCarrier = null;

  // Claude and Kimi K3 accept images in Kiro. The other non-Claude models
  // (deepseek, minimax, glm, qwen3-coder-next) answer 400 IMAGE_FORMAT_UNSUPPORTED,
  // so image extraction is gated on this check and never attaches images there.
  const supportsImages = typeof model === "string" && /claude|kimi-k3/.test(model.toLowerCase());

  const flushPending = () => {
    if (currentRole === "user") {
      // Kiro accepts an empty user `content` when the turn carries toolResults or
      // images (the agentic tool-loop case), so the "(empty)" placeholder is only
      // needed for a genuinely bare turn. Without this check, a trailing
      // tool-result-only turn (no follow-up user text) would get the literal
      // "(empty)" injected as if the user had typed it, which can confuse Kiro.
      // See decolua/9router#2183 for the same bug class.
      const text = pendingUserContent.join("\n\n").trim();
      const images = convertKiroImages(pendingImages);
      const hasContext = pendingToolResults.length > 0 || images.length > 0;
      const content = text || (hasContext ? "" : "(empty)");
      const userMsg: {
        userInputMessage: {
          content: string;
          modelId: string;
          images?: Array<{ format: string; source: { bytes: string } }>;
          origin: string;
          userInputMessageContext?: {
            toolResults?: Array<Record<string, unknown>>;
            tools?: Array<Record<string, unknown>>;
          };
        };
      } = {
        userInputMessage: {
          content: content,
          modelId: "",
          origin: KIRO_ORIGIN,
        },
      };

      if (pendingToolResults.length > 0) {
        userMsg.userInputMessage.userInputMessageContext = {
          toolResults: pendingToolResults,
        };
      }

      // Attach images to userInputMessage (NOT userInputMessageContext)
      if (images.length > 0) {
        userMsg.userInputMessage.images = images;
      }

      // Add tools to the first emitted user turn. We track a flag instead of
      // relying on `history.length === 0` because the first few messages may
      // be assistant turns (e.g. when role=undefined collapses to a prior
      // assistant turn), in which case the first user flush would already see
      // a non-empty history and lose the tools schema.
      if (tools && tools.length > 0 && !toolsAttached) {
        if (!userMsg.userInputMessage.userInputMessageContext) {
          userMsg.userInputMessage.userInputMessageContext = {};
        }
        const built = buildKiroToolSpecs(tools);
        userMsg.userInputMessage.userInputMessageContext.tools = built.specs;
        if (built.docs) {
          toolDocs = built.docs;
          toolDocsCarrier = userMsg;
        }
        toolsAttached = true;
      }

      history.push(userMsg);
      currentMessage = userMsg;
      pendingUserContent = [];
      pendingToolResults = [];
      pendingImages = [];

      // The tool batch is now closed, so any assistant text that was held back
      // to keep it contiguous can be emitted as its own turn (issue #8903).
      // Without this the deferred text would sit in a queue nothing drains and
      // be silently dropped from the transcript.
      if (deferredAssistantContent.length > 0) {
        const deferredContent = deferredAssistantContent.join("\n\n").trim() || "(empty)";
        history.push({
          assistantResponseMessage: {
            content: deferredContent,
            messageId: resolveKiroAssistantMessageId(
              lastAssistantMsg || { content: deferredContent },
              history.length
            ),
          },
        });
        deferredAssistantContent = [];
      }
    } else if (currentRole === "assistant") {
      const content =
        pendingAssistantContent.join("\n\n").trim() || (pendingAssistantReasoning ? "" : "(empty)");
      const assistantMsg: {
        assistantResponseMessage: {
          content: string;
          messageId: string;
          toolUses?: Array<Record<string, unknown>>;
          reasoningContent?: KiroReplayReasoning;
        };
      } = {
        assistantResponseMessage: {
          content: content,
          messageId: resolveKiroAssistantMessageId(
            pendingAssistantSource || lastAssistantMsg || { content },
            history.length
          ),
          ...(pendingAssistantReasoning ? { reasoningContent: pendingAssistantReasoning } : {}),
        },
      };
      history.push(assistantMsg);
      pendingAssistantContent = [];
      pendingAssistantReasoning = null;
      pendingAssistantSource = null;
    }
  };

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    let role = msg.role;
    const replayReasoning =
      role === "assistant" ? extractKiroReplayReasoning(msg as Record<string, unknown>) : null;
    if (role === "assistant") {
      lastAssistantMsg = msg as Record<string, unknown>;
    }

    // Normalize: system/tool -> user
    if (role === "system" || role === "tool") {
      role = "user";
    }

    // If role changes, flush pending
    //
    // Exception: a text-only assistant message must not split a batch of tool
    // results that answers a single assistant turn. `tool` is normalized to
    // `user` above, so `tool -> assistant -> tool` looks like two role changes
    // and the interleaved flush would emit the first tool result and drop the
    // rest, leaving advertised `toolUses` without matching `toolResults`.
    // Bedrock rejects that transcript with 400 "Expected toolResult blocks"
    // (issue #8903). Defer the assistant text instead so the tool batch stays
    // contiguous; the text is re-emitted as its own assistant turn as soon as
    // the batch flushes.
    //
    // The lookahead matters: without it, an ordinary trailing assistant reply
    // (`tool -> assistant`, with no further tool message) would also be
    // deferred and its text lost. Only a genuine sandwich qualifies.
    const isTextOnlyAssistant =
      msg.role === "assistant" &&
      !replayReasoning &&
      (!msg.tool_calls || msg.tool_calls.length === 0) &&
      !(Array.isArray(msg.content) && msg.content.some((c) => c.type === "tool_use"));
    const interruptsOpenToolBatch =
      isTextOnlyAssistant &&
      currentRole === "user" &&
      pendingToolResults.length > 0 &&
      hasFollowingToolResult(messages, i);

    if (interruptsOpenToolBatch) {
      const deferredText =
        typeof msg.content === "string"
          ? msg.content.trim()
          : Array.isArray(msg.content)
            ? msg.content
                .filter((c) => c.type === "text" || c.text)
                .map((c) => c.text || "")
                .join("\n")
                .trim()
            : "";
      if (deferredText) deferredAssistantContent.push(deferredText);
      continue;
    }

    // Once assistant text has been deferred, the tool batch is logically over
    // as soon as a message arrives that is not itself a tool result. Flush now
    // so the pending batch + deferred assistant turn are emitted before the new
    // user text, instead of that text merging into the tool-result turn and
    // leaving the deferred reply stranded after it (issue #8903).
    if (
      deferredAssistantContent.length > 0 &&
      currentRole === "user" &&
      msg.role !== "tool" &&
      !carriesToolResults(msg)
    ) {
      flushPending();
      currentRole = null;
    }

    // Reasoning replay is bound to one assistant messageId. Keep adjacent
    // assistant turns separate whenever either carries it instead of merging
    // their text/tool calls and severing that linkage.
    if (currentRole === "assistant" && (pendingAssistantReasoning || replayReasoning)) {
      flushPending();
      currentRole = null;
    }

    if (role !== currentRole && currentRole !== null) {
      flushPending();
    }
    currentRole = role;
    if (role === "user") {
      // Extract content
      let content = "";
      if (typeof msg.content === "string") {
        content = msg.content;
      } else if (Array.isArray(msg.content)) {
        const textParts = msg.content
          .filter((c) => c.type === "text" || c.text)
          .map((c) => c.text || "");
        content = textParts.join("\n");

        // Extract images (OpenAI image_url and Anthropic image formats).
        // Skip entirely for models that do not support images — see supportsImages.
        const imagesBefore = pendingImages.length;
        for (const block of msg.content) {
          if (supportsImages && block.type === "image_url") {
            const url: string = block.image_url?.url || "";
            const image = extractKiroDataUrlImage(url);
            if (image) pendingImages.push(image);
          } else if (supportsImages && block.type === "image" && block.source?.type === "base64") {
            const data = typeof block.source.data === "string" ? block.source.data : "";
            const mimeType =
              typeof block.source.media_type === "string" ? block.source.media_type : "image/jpeg";
            if (data) pendingImages.push({ mimeType, data });
          } else if (supportsImages && block.type === "image" && typeof block.image === "string") {
            // AI SDK-style image part: { type: "image", image: "data:...;base64,..." } (#1330)
            const image = extractKiroDataUrlImage(block.image);
            if (image) pendingImages.push(image);
          }
        }

        // Kiro takes only inline bytes, and only for Claude models. Say so in the text, so the
        // model does not answer as if no image was sent.
        const imageBlocks = msg.content.filter(
          (c) => c.type === "image_url" || c.type === "image"
        ).length;
        const omittedImages = imageBlocks - (pendingImages.length - imagesBefore);
        if (omittedImages > 0) {
          const note = `[${omittedImages} ${omittedImages === 1 ? "image" : "images"} omitted: Kiro accepts only inline image data, and only for Claude models]`;
          content = content ? `${content}\n${note}` : note;
        }

        // Check for tool_result blocks
        const toolResultBlocks = msg.content.filter((c) => c.type === "tool_result");
        if (toolResultBlocks.length > 0) {
          toolResultBlocks.forEach((block) => {
            const text = serializeToolResultContent(block.content);
            pendingToolResults.push({
              toolUseId: toKiroToolUseId(block.tool_use_id),
              status: block.is_error ? "error" : "success",
              content: [{ text: text }],
            });
          });
        }
      }

      // Handle tool role (from normalized)
      if (msg.role === "tool") {
        // Reuse the shared serializer so non-string content (arrays, structured/JSON
        // blocks, images) is never collapsed to an empty string. CodeWhisperer rejects a
        // toolResult whose content is [{ text: "" }] with 400 "Improperly formed request"
        // — the same failure mode that hit the Anthropic tool_result path (issue #2446).
        const toolResult = splitToolErrorMarker(msg.content);
        const toolContent = serializeToolResultContent(toolResult.content);
        pendingToolResults.push({
          toolUseId: toKiroToolUseId(msg.tool_call_id),
          status: toolResult.isError ? "error" : "success",
          content: [{ text: toolContent }],
        });
      } else if (content) {
        // #2306: Kiro/CodeWhisperer has no `system` role, so system messages are
        // normalized to `user`. Wrap their content in <system-reminder> tags so
        // the model can tell the system prompt apart from real user input instead
        // of treating the full Claude Code prompt as something the user typed.
        pendingUserContent.push(msg.role === "system" ? wrapSystemReminder(content) : content);
      }
    } else if (role === "assistant") {
      // Extract text content and tool uses
      let textContent = "";
      let toolUses = [];

      // Consecutive ordinary assistant messages are merged, retaining the
      // historic last-message ID behavior. A reasoning-bearing turn is flushed
      // before this branch, so its source cannot be replaced by the next turn.
      if (!pendingAssistantSource || !pendingAssistantReasoning) {
        pendingAssistantSource = msg as Record<string, unknown>;
      }
      if (replayReasoning) pendingAssistantReasoning = replayReasoning;

      if (Array.isArray(msg.content)) {
        const textBlocks = msg.content.filter((c) => c.type === "text");
        textContent = textBlocks
          .map((b) => b.text)
          .join("\n")
          .trim();

        const toolUseBlocks = msg.content.filter((c) => c.type === "tool_use");
        toolUses = toolUseBlocks;
      } else if (typeof msg.content === "string") {
        textContent = msg.content.trim();
      }

      if (msg.tool_calls && msg.tool_calls.length > 0) {
        toolUses = msg.tool_calls;
      }

      if (textContent) {
        pendingAssistantContent.push(textContent);
      }

      // Store tool uses in last assistant message
      if (toolUses.length > 0) {
        if (pendingAssistantContent.length === 0) {
          // pendingAssistantContent.push("Call tools");
        }

        // Flush to create assistant message with toolUses
        flushPending();

        const lastMsg = history[history.length - 1];
        if (lastMsg?.assistantResponseMessage) {
          const NAMESPACE_KIRO_TOOLUSE = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
          lastMsg.assistantResponseMessage.toolUses = toolUses.map((tc, idx) => {
            if (tc.function) {
              const stableId =
                tc.id || uuidv5(`${tc.function.name}:${idx}`, NAMESPACE_KIRO_TOOLUSE);
              return {
                toolUseId: toKiroToolUseId(stableId),
                name: tc.function.name,
                input: parseToolInput(tc.function.arguments),
              };
            } else {
              const stableId = tc.id || uuidv5(`${tc.name}:${idx}`, NAMESPACE_KIRO_TOOLUSE);
              return {
                toolUseId: toKiroToolUseId(stableId),
                name: tc.name,
                input: parseToolInput(tc.input),
              };
            }
          });
        }

        currentRole = null;
      }
    }
  }

  // Flush remaining
  if (currentRole !== null) {
    flushPending();
  }

  // Kiro requires currentMessage to be a user turn. If the request ends with a
  // user turn, move that final turn into currentMessage. If it ends with an
  // assistant/tool turn, synthesize a neutral filler ("...") instead of the
  // literal "Continue", which Kiro can read as a real instruction (#5231).
  if (history.length > 0 && history[history.length - 1].userInputMessage) {
    currentMessage = history.pop();
  } else {
    currentMessage = {
      userInputMessage: {
        content: "...",
        modelId: model,
      },
    };
  }

  // Promote the tools schema to currentMessage. Tools may have been attached
  // to any user turn in history (e.g. when the first message was assistant or
  // had an undefined role, the first user flush lands further down). Scan the
  // whole history so we never lose the schema.
  if (!currentMessage?.userInputMessage?.userInputMessageContext?.tools) {
    const carrier = history.find((item) => item?.userInputMessage?.userInputMessageContext?.tools);
    if (carrier?.userInputMessage?.userInputMessageContext?.tools) {
      if (!currentMessage.userInputMessage.userInputMessageContext) {
        currentMessage.userInputMessage.userInputMessageContext = {};
      }
      currentMessage.userInputMessage.userInputMessageContext.tools =
        carrier.userInputMessage.userInputMessageContext.tools;
    }
  }

  // Fallback: if the schema was never attached to any user turn (e.g. the
  // input contained no user messages and currentMessage is a synthesized
  // neutral-filler turn), attach the provided tools directly to currentMessage so
  // Kiro still sees the schema it needs to validate assistant.toolUses in
  // history.
  if (
    !toolsAttached &&
    tools &&
    tools.length > 0 &&
    !currentMessage?.userInputMessage?.userInputMessageContext?.tools
  ) {
    if (!currentMessage.userInputMessage.userInputMessageContext) {
      currentMessage.userInputMessage.userInputMessageContext = {};
    }
    const built = buildKiroToolSpecs(tools);
    currentMessage.userInputMessage.userInputMessageContext.tools = built.specs;
    if (built.docs) {
      toolDocs = built.docs;
      toolDocsCarrier = currentMessage;
    }
    toolsAttached = true;
  }

  // If no tools were attached to currentMessage, but history contains tool calls/results,
  // Bedrock will reject the request with TOOL_CONFIG_MISSING. Attach a placeholder tool.
  if (!toolsAttached && historyHasToolBlocks(history) && currentMessage?.userInputMessage) {
    if (!currentMessage.userInputMessage.userInputMessageContext) {
      currentMessage.userInputMessage.userInputMessageContext = {};
    }
    if (!currentMessage.userInputMessage.userInputMessageContext.tools) {
      currentMessage.userInputMessage.userInputMessageContext.tools = [KIRO_PLACEHOLDER_TOOL];
      toolsAttached = true;
    }
  }

  // The relocated doc text is only safe to leave in `toolDocs` (which
  // `buildKiroPayload()` unconditionally prepends onto `currentMessage`) when
  // the turn that originally carried it IS `currentMessage` — true for a
  // single-turn conversation and the "no user turn" fallback above. On any
  // later turn of a resent multi-turn request, the tool-bearing turn has been
  // demoted into `history` instead, so re-prepending `toolDocs` here would
  // glue the *already delivered* doc block onto the newest turn every time
  // (issue #13652). Embed it directly onto the carrier turn's own content —
  // still in `history` at this point — and clear `toolDocs` so
  // `buildKiroPayload()` does not also inject it.
  if (toolDocs && toolDocsCarrier && toolDocsCarrier !== currentMessage) {
    const carrierMessage = toolDocsCarrier.userInputMessage;
    const existingContent = carrierMessage.content || "";
    carrierMessage.content = `# Tool Documentation\n\n${toolDocs}\n\n---\n\n${existingContent}`;
    toolDocs = "";
  }

  // Clean up history for Kiro API compatibility
  history.forEach((item) => {
    // Kiro accepts images only on currentMessage; replaying them in history
    // returns IMAGE_FORMAT_UNSUPPORTED even when the bytes match the format.
    if (item.userInputMessage?.images) {
      delete item.userInputMessage.images;
    }

    if (item.userInputMessage?.userInputMessageContext?.tools) {
      delete item.userInputMessage.userInputMessageContext.tools;
    }

    if (
      item.userInputMessage?.userInputMessageContext &&
      Object.keys(item.userInputMessage.userInputMessageContext).length === 0
    ) {
      delete item.userInputMessage.userInputMessageContext;
    }

    if (item.userInputMessage && !item.userInputMessage.modelId) {
      item.userInputMessage.modelId = model;
    }

    // Kiro API requires `origin` on every userInputMessage
    if (item.userInputMessage && !item.userInputMessage.origin) {
      item.userInputMessage.origin = KIRO_ORIGIN;
    }
  });

  // Kiro expects history to alternate between user and assistant turns. After
  // normalizing `system`/`tool` roles into `userInputMessage`, the history can
  // contain adjacent user turns, which Kiro can reject. Merge consecutive
  // `userInputMessage` entries by concatenating their content and preserving
  // any attached `userInputMessageContext` (e.g. accumulated toolResults).
  //
  // Why this is not redundant with the `flushPending` grouping in the main
  // loop: the assistant branch resets `currentRole = null` after emitting
  // `toolUses`. Any following `tool` role (normalized to user) and a
  // subsequent `user` role therefore each open their own flush, producing
  // two adjacent `userInputMessage` entries in history. This pass collapses
  // those.
  const mergedHistory: typeof history = [];
  for (const item of history) {
    const previous = mergedHistory[mergedHistory.length - 1];
    if (item.userInputMessage && previous?.userInputMessage) {
      const previousContent = previous.userInputMessage.content || "";
      const currentContent = item.userInputMessage.content || "";
      previous.userInputMessage.content = previousContent
        ? `${previousContent}\n\n${currentContent}`
        : currentContent;

      if (item.userInputMessage.userInputMessageContext) {
        const previousContext = previous.userInputMessage.userInputMessageContext || {};
        const nextContext = item.userInputMessage.userInputMessageContext;
        const mergedContext: Record<string, unknown> = { ...previousContext };

        for (const [key, value] of Object.entries(nextContext)) {
          const existing = (previousContext as Record<string, unknown>)[key];
          if (Array.isArray(existing) && Array.isArray(value)) {
            mergedContext[key] = [...existing, ...value];
          } else {
            mergedContext[key] = value;
          }
        }

        previous.userInputMessage.userInputMessageContext = mergedContext;
      }
    } else if (
      item.assistantResponseMessage &&
      previous?.assistantResponseMessage &&
      !item.assistantResponseMessage.reasoningContent &&
      !previous.assistantResponseMessage.reasoningContent
    ) {
      // Kiro API also rejects consecutive assistant messages. Merge them.
      const previousContent = previous.assistantResponseMessage.content || "";
      const currentContent = item.assistantResponseMessage.content || "";
      previous.assistantResponseMessage.content = previousContent
        ? `${previousContent}\n\n${currentContent}`
        : currentContent;

      if (item.assistantResponseMessage.toolUses) {
        const existingToolUses = previous.assistantResponseMessage.toolUses || [];
        previous.assistantResponseMessage.toolUses = [
          ...existingToolUses,
          ...item.assistantResponseMessage.toolUses,
        ];
      }
    } else {
      mergedHistory.push(item);
    }
  }

  // Ensure first message is user. Kiro API requires conversations to start
  // with a user message (fixes "Improperly formed request" for assistant-first).
  if (mergedHistory.length > 0 && mergedHistory[0].assistantResponseMessage) {
    const syntheticUserTurn = {
      userInputMessage: {
        content: "(empty)",
        modelId: model,
        origin: KIRO_ORIGIN,
      },
    };
    // Mark as synthetic (non-enumerable so it doesn't leak to upstream JSON)
    // so conversationId derivation can skip it — otherwise every
    // assistant-first conversation collapses onto the same uuidv5(empty)
    // namespace and leaks AWS Builder ID context across unrelated sessions.
    Object.defineProperty(syntheticUserTurn, "__synthetic", {
      value: true,
      enumerable: false,
      configurable: true,
    });
    mergedHistory.unshift(syntheticUserTurn);
  }

  // Ensure assistant exists before toolResults. Kiro API validates that every
  // toolResults array has a preceding assistantResponseMessage with toolUses.
  // When the assistant message is missing (truncated conversation), we strip
  // the orphaned toolResults and convert them to text to preserve context.
  for (let i = 0; i < mergedHistory.length; i++) {
    const item = mergedHistory[i];
    if (!item.userInputMessage?.userInputMessageContext?.toolResults) continue;

    demoteUnpairedToolResults(item.userInputMessage, mergedHistory[i - 1]);
  }

  // Also check currentMessage for orphaned toolResults (not in history)
  if (currentMessage?.userInputMessage?.userInputMessageContext?.toolResults) {
    demoteUnpairedToolResults(
      currentMessage.userInputMessage,
      mergedHistory[mergedHistory.length - 1]
    );
  }

  // Strip orphaned toolUses: an assistantResponseMessage that advertises a
  // toolUse with no matching toolResult anywhere in history (or the current
  // message) produces an invalid Kiro/Bedrock transcript -- Bedrock rejects it
  // with "Expected toolResult blocks at messages.N.content for the following
  // Ids: ...". This mirrors the orphaned-toolResult cleanup above, but for the
  // opposite direction (a tool_use that never got answered, e.g. because the
  // client lost one of two parallel tool results). The same defense
  // (fixToolPairs, open-sse/services/contextManager.ts) already applies on the
  // Claude and post-#7822 Antigravity paths; KiroExecutor.execute() never
  // calls BaseExecutor.execute(), so it never got this guard.
  const answeredToolUseIds = new Set<string>();
  for (const item of mergedHistory) {
    const toolResults = item.userInputMessage?.userInputMessageContext?.toolResults as
      Array<{ toolUseId?: string }> | undefined;
    if (Array.isArray(toolResults)) {
      for (const result of toolResults) {
        if (result?.toolUseId) answeredToolUseIds.add(result.toolUseId);
      }
    }
  }
  const currentToolResultsForOrphanCheck = currentMessage?.userInputMessage?.userInputMessageContext
    ?.toolResults as Array<{ toolUseId?: string }> | undefined;
  if (Array.isArray(currentToolResultsForOrphanCheck)) {
    for (const result of currentToolResultsForOrphanCheck) {
      if (result?.toolUseId) answeredToolUseIds.add(result.toolUseId);
    }
  }
  for (const item of mergedHistory) {
    const toolUses = item.assistantResponseMessage?.toolUses as
      Array<{ toolUseId?: string }> | undefined;
    if (!Array.isArray(toolUses)) continue;
    const filtered = toolUses.filter(
      (use) => use?.toolUseId && answeredToolUseIds.has(use.toolUseId)
    );
    if (filtered.length !== toolUses.length) {
      if (filtered.length > 0) {
        item.assistantResponseMessage!.toolUses = filtered;
      } else {
        delete item.assistantResponseMessage!.toolUses;
      }
    }
  }

  // Ensure alternating roles by inserting synthetic assistant messages
  // between consecutive user turns that couldn't be merged.
  const alternatingHistory: typeof mergedHistory = [];
  for (const item of mergedHistory) {
    const last = alternatingHistory[alternatingHistory.length - 1];
    if (item.userInputMessage && last?.userInputMessage) {
      const syntheticAssistantTurn = {
        assistantResponseMessage: { content: "(empty)" },
      };
      Object.defineProperty(syntheticAssistantTurn, "__synthetic", {
        value: true,
        enumerable: false,
        configurable: true,
      });
      alternatingHistory.push(syntheticAssistantTurn);
    }
    alternatingHistory.push(item);
  }

  return { history: alternatingHistory, currentMessage, toolsAttached, toolDocs };
}

/** Kiro's accepted reasoning-effort levels (`output_config.effort`). */
const KIRO_EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"];

/**
 * Resolve the Kiro effort level for a request, or "" when no reasoning was asked
 * for. Effort sources, in priority order:
 *   1. OpenAI-style `reasoning_effort`
 *   2. Anthropic adaptive-thinking `output_config.effort` (the canonical field)
 *   3. Anthropic `thinking` block — `{type:"enabled", budget_tokens}` mapped to a
 *      level via {@link effortFromBudget}; `{type:"adaptive"}` (no explicit
 *      effort) defaults to `high`, matching Anthropic's documented default
 *      (omitting `effort` ≡ `high`).
 * OpenAI's `minimal` collapses to `low` (Kiro has no `minimal`).
 */
function resolveKiroEffort(body: Record<string, unknown>): string {
  const options =
    body.options && typeof body.options === "object"
      ? (body.options as Record<string, unknown>)
      : undefined;

  const rawEffort =
    (typeof body.reasoning_effort === "string" ? body.reasoning_effort : "") ||
    (typeof body.reasoningEffort === "string" ? body.reasoningEffort : "") ||
    (typeof options?.reasoningEffort === "string" ? (options.reasoningEffort as string) : "") ||
    (typeof options?.reasoning_effort === "string" ? (options.reasoning_effort as string) : "");

  let effort = rawEffort ? rawEffort.toLowerCase().trim() : "";

  if (!effort) {
    const outputConfig = body.output_config as Record<string, unknown> | undefined;
    if (
      outputConfig &&
      typeof outputConfig === "object" &&
      typeof outputConfig.effort === "string"
    ) {
      effort = outputConfig.effort.toLowerCase().trim();
    }
  }

  if (!effort) {
    const thinking = body.thinking as Record<string, unknown> | undefined;
    if (thinking && typeof thinking === "object") {
      if (thinking.type === "enabled") {
        effort = effortFromBudget(Number(thinking.budget_tokens) || 0);
      } else if (thinking.type === "adaptive") {
        effort = "high";
      }
    }
  }

  if (!effort && body.reasoning === true) {
    effort = "high";
  }

  if (effort === "minimal") effort = "low";
  if (effort === "ultra") effort = "max";
  return KIRO_EFFORT_LEVELS.includes(effort) ? effort : "";
}

/** Map an Anthropic `thinking.budget_tokens` to a coarse Kiro effort level. */
function effortFromBudget(budget: number): string {
  if (budget >= 32000) return "high";
  if (budget >= 16000) return "medium";
  if (budget > 0) return "low";
  return "";
}

/**
 * Soft `<max_thinking_length>` budget for the Kiro prompt directive, per effort
 * level. Anthropic publishes no effort→token mapping (effort is "a behavioral
 * signal, not a strict token budget"), so this is a heuristic tuned against the
 * live CodeWhisperer stream, where a larger budget measurably deepens reasoning
 * up to the model cap. It is a hint the model may honor, not a hard cap (the hard
 * enable signal is `<thinking_mode>`); the caller clamps it to the model's cap.
 */
function thinkingLengthForEffort(effort: string): number {
  switch (effort) {
    case "max":
      return 120000;
    case "xhigh":
      return 64000;
    case "high":
      return 32000;
    case "medium":
      return 16000;
    default:
      return 8000; // low
  }
}

/**
 * Build Kiro payload from OpenAI format
 */
export function buildKiroPayload(model, body, stream, credentials) {
  // Reject the Anthropic-only `[1m]` context beta before it reaches Bedrock —
  // Kiro cannot honor it and a forwarded `kr/*[1m]` id is malformed upstream.
  if (hasUnsupportedKiroContextSuffix(model)) {
    throw new Error(KIRO_UNSUPPORTED_CONTEXT_1M_MESSAGE);
  }
  // Normalize model name: Claude Code sends dashes (claude-sonnet-4-6),
  // Kiro API expects dots (claude-sonnet-4.6). Convert trailing version segment.
  // The minor group is bounded to 1-2 digits so date-suffixed ids (e.g.
  // claude-opus-4-20250514) are never mistaken for a dash-separated minor
  // version and corrupted into claude-opus-4.20250514 (upstream 9router #2270).
  // The supported `-thinking` selector is a local alias: strip it before the request leaves
  // OmniRoute so Kiro only receives a real upstream model ID. Non-functional agentic and
  // auto-kiro aliases are rejected above instead of silently degrading to another model.
  const {
    upstream: normalizedModel,
    thinking: modelRequestsThinking,
    effort: modelRequestedEffort,
  } = resolveKiroModelAlias(model);
  // chatCore passes the resolved base model to the translator but retains the original
  // public model alias in `body.model`; preserve an effort encoded in that alias.
  const bodyModelAlias =
    typeof body?.model === "string" ? resolveKiroModelAlias(body.model) : undefined;
  const bodyRequestedEffort =
    bodyModelAlias?.upstream === normalizedModel ? bodyModelAlias.effort : undefined;
  const messages = body.messages || [];
  let tools = body.tools || [];
  const maxTokens = body.max_tokens ?? body.max_completion_tokens ?? 32000;
  const temperature = body.temperature;
  const topP = body.top_p;

  // Kiro rejects history that references toolUses/toolResults without a tools
  // schema in userInputMessageContext. When callers omit body.tools but the
  // message history still contains assistant.tool_calls / role=tool turns,
  // synthesize a minimal tool schema from the tool names present in history
  // so Kiro accepts the request instead of returning `Improperly formed
  // request`. This preserves tool-call history and is a no-op when body.tools
  // is already populated.
  // The synthesized names are recorded because the client never declared them
  // (#18675): the executor must not read a synthesized `tool_call` as a client tool.
  let synthesizedToolNames: string[] = [];
  if (tools.length === 0) {
    const seen = new Set<string>();
    const synthesized: Array<Record<string, unknown>> = [];
    const pushName = (name: unknown) => {
      if (typeof name === "string" && name && !seen.has(name)) {
        seen.add(name);
        synthesized.push({
          type: "function",
          function: {
            name,
            description: `Tool: ${name}`,
            parameters: { type: "object", properties: {}, required: [] },
          },
        });
      }
    };
    for (const msg of messages) {
      if (msg?.role !== "assistant") continue;
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          pushName(tc?.function?.name || tc?.name);
        }
      }
      // Anthropic-style assistant blocks: content:[{type:"tool_use", name, ...}]
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === "tool_use") {
            pushName(block.name);
          }
        }
      }
    }
    if (synthesized.length > 0) {
      tools = synthesized;
      synthesizedToolNames = [...seen];
    }
  }

  const { history, currentMessage, toolDocs } = convertMessages(messages, tools, normalizedModel);

  // A stored profileArn wins. Builder ID and GitHub/Google logins have none of their own, and
  // every Kiro host answers them 400 "profileArn is required for this request." without one
  // (live 2026-11-16), so they send the Kiro IDE's fixed profile, as the IDE does.
  const profileArn =
    credentials?.providerSpecificData?.profileArn ||
    fixedKiroProfileArn(credentials?.providerSpecificData) ||
    "";

  let finalContent = currentMessage?.userInputMessage?.content || "";
  // Seed for the conversationId below: the user text BEFORE the clock line is prepended, so a
  // single-message request (no history yet) gets the same id on every call and on turn 2.
  const conversationSeedContent = finalContent;
  const timestamp = new Date().toISOString();
  const clockLine = `[Context: Current time is ${timestamp}]\n\n`;
  finalContent = `${clockLine}${finalContent}`;

  // Prepend documentation for tools whose description was relocated out of
  // `toolSpecification` (see buildKiroToolSpecs). Driven by convertMessages'
  // return value, not the message object, so the docs survive the tool-bearing
  // turn being moved into `history` on a multi-turn request.
  const docsPrefix = toolDocs ? `# Tool Documentation\n\n${toolDocs}\n\n---\n\n` : "";
  finalContent = `${docsPrefix}${finalContent}`;

  const payload: {
    conversationState: {
      chatTriggerType: string;
      conversationId: string;
      agentTaskType?: string;
      currentMessage: {
        userInputMessage: {
          content: string;
          modelId: string;
          origin: string;
          images?: Array<{ format: string; source: { bytes: string } }>;
          userInputMessageContext?: Record<string, unknown>;
        };
      };
      history: unknown[];
    };
    profileArn?: string;
    _kiroSynthesizedToolNames?: Map<string, true>;
    inferenceConfig?: {
      maxTokens?: number;
      temperature?: number;
      topP?: number;
    };
    additionalModelRequestFields?: {
      reasoning?: { effort: string };
      output_config?: { effort: string };
      max_tokens?: number;
    };
  } = {
    conversationState: {
      chatTriggerType: "MANUAL",
      conversationId: uuidv4(), // We must override this with deterministic ID
      agentTaskType: "vibe",
      currentMessage: {
        userInputMessage: {
          content: finalContent,
          modelId: normalizedModel,
          origin: process.env.KIRO_ORIGIN || "KIRO_CLI",
          ...(currentMessage?.userInputMessage?.images?.length && {
            images: currentMessage.userInputMessage.images,
          }),
          ...(currentMessage?.userInputMessage?.userInputMessageContext && {
            userInputMessageContext: currentMessage.userInputMessage.userInputMessageContext,
          }),
        },
      },
      history: history,
    },
  };

  // Deterministic session caching for Kiro.
  // Skip synthetic placeholder turns ("(empty)" injected for assistant-first
  // conversations or alternating-role gaps) — otherwise unrelated assistant-
  // first chats would all hash to the same uuidv5(empty) and reuse the same
  // upstream Kiro/AWS conversation context, leaking prior state across
  // sessions. See conversionMessages() above for the `__synthetic` marker.
  const NAMESPACE_KIRO = "34f7193f-561d-4050-bc84-9547d953d6bf";

  // Priority 1: Extract first user message from pre-compression body (passed by chatCore before
  // compressContext runs). This keeps conversationId stable even when compression alters content.
  // Priority 2: Deterministic hash from first user message in translated history (fallback).
  const preCompressionBody = credentials?._preCompressionBody as
    Record<string, unknown> | null | undefined;
  const preCompressionMessages = Array.isArray(preCompressionBody?.messages)
    ? preCompressionBody.messages
    : null;
  const preCompressionFirstUser = preCompressionMessages?.find(
    (m: Record<string, unknown>) => m.role === "user"
  );
  const seedFromPreCompression = preCompressionFirstUser
    ? typeof preCompressionFirstUser.content === "string"
      ? preCompressionFirstUser.content
      : Array.isArray(preCompressionFirstUser.content)
        ? (preCompressionFirstUser.content as Array<{ type: string; text?: string }>)
            .filter((b) => b.type === "text")
            .map((b) => b.text || "")
            .join(" ")
        : ""
    : "";
  const firstRealUserTurn = history.find((h) => h?.userInputMessage?.content && !h.__synthetic);
  const firstContent =
    seedFromPreCompression ||
    firstRealUserTurn?.userInputMessage?.content ||
    conversationSeedContent;

  // A client-supplied session identity (x-session-id, x-kiro-session-id, anthropic-session-id,
  // metadata.session_id, ...) is the most stable seed: it survives edits to the first message
  // and never falls back to `finalContent`, which embeds the current timestamp.
  const sessionKey =
    typeof credentials?._sessionKey === "string" ? credentials._sessionKey.trim() : "";
  payload.conversationState.conversationId = sessionKey
    ? uuidv5(`session:${sessionKey.substring(0, 256)}`, NAMESPACE_KIRO)
    : uuidv5((firstContent || "").substring(0, 4000), NAMESPACE_KIRO);

  if (profileArn) {
    payload.profileArn = profileArn;
  }
  // In-memory channel (Map, like `_toolNameMap`): survives post-translation compression and
  // is dropped by the Kiro executor's transformRequest allowlist before the wire send.
  if (synthesizedToolNames.length > 0) {
    payload._kiroSynthesizedToolNames = new Map(synthesizedToolNames.map((n) => [n, true]));
  }

  if (maxTokens || temperature !== undefined || topP !== undefined) {
    payload.inferenceConfig = {};
    if (maxTokens) payload.inferenceConfig.maxTokens = maxTokens;
    if (temperature !== undefined) payload.inferenceConfig.temperature = temperature;
    if (topP !== undefined) payload.inferenceConfig.topP = topP;
  }

  // Thinking mode for Claude models on Kiro (ported from javargasm/pi-kiro).
  // Two coordinated signals steer reasoning on the CodeWhisperer surface:
  //   1. a `<thinking_mode>enabled</thinking_mode><max_thinking_length>N</...>`
  //      directive prepended to the user message — makes Claude emit reasoning
  //      INLINE, split back into `reasoning_content` by the executor (kiroThinking.ts);
  //   2. top-level `additionalModelRequestFields` (output_config.effort +
  //      thinking:{type:"adaptive"} + a clamped max_tokens), forwarded to AWS by
  //      the Kiro executor's transformRequest allowlist — the graded effort lever,
  //      gated on Kiro's adaptive-thinking allowlist (#6576), not supportsReasoning().
  // GPT-5.6 models use the native `reasoning:{effort}` field instead. They must
  // not receive the Claude `output_config`/`thinking` envelope: Kiro rejects it
  // as an unknown field for the GPT-5.6 family.
  const requestedEffort =
    resolveKiroEffort(body) ||
    modelRequestedEffort ||
    bodyRequestedEffort ||
    (modelRequestsThinking ? "high" : "");
  // The live catalog schema, when discovered, overrides the static allowlists:
  // it names the effort field and the accepted enum for this account's model.
  const catalogCaps = getKiroModelCapabilities(normalizedModel);
  const usesNativeReasoning = catalogCaps?.effortField
    ? catalogCaps.effortField === "reasoning"
    : !catalogCaps && supportsKiroNativeReasoning(normalizedModel);
  const usesAdaptiveThinking = catalogCaps?.effortField
    ? catalogCaps.effortField === "output_config"
    : !catalogCaps && supportsKiroAdaptiveThinking(normalizedModel);
  const usesPromptThinking =
    !usesNativeReasoning && !usesAdaptiveThinking && supportsKiroPromptThinking(normalizedModel);
  const kiroEffort =
    (usesNativeReasoning || usesAdaptiveThinking || usesPromptThinking) && requestedEffort
      ? (usesPromptThinking
          ? requestedEffort
          : clampKiroEffort(normalizedModel, requestedEffort)) || ""
      : "";
  let directiveLine = "";
  if (kiroEffort) {
    if (usesNativeReasoning) {
      payload.additionalModelRequestFields = { reasoning: { effort: kiroEffort } };
      if (kiroEffort !== "none") {
        const thinkingLength = capThinkingBudget(
          normalizedModel,
          thinkingLengthForEffort(kiroEffort)
        );
        const directive =
          `<thinking_mode>enabled</thinking_mode>` +
          `<max_thinking_length>${thinkingLength}</max_thinking_length>`;
        directiveLine = `${directive}\n\n`;
        payload.conversationState.currentMessage.userInputMessage.content = `${directiveLine}${payload.conversationState.currentMessage.userInputMessage.content}`;
      }
    } else if (usesAdaptiveThinking) {
      const fields: {
        output_config?: { effort: string };
        max_tokens?: number;
      } = {
        output_config: { effort: kiroEffort },
      };

      // `<thinking_mode>` / `<max_thinking_length>` are Kiro/CodeWhisperer prompt
      // conventions (NOT Anthropic API params); the length is a soft hint (the hard
      // enable signal is `<thinking_mode>`), clamped to the model's thinking cap.
      const thinkingLength = capThinkingBudget(
        normalizedModel,
        thinkingLengthForEffort(kiroEffort)
      );
      const directive =
        `<thinking_mode>enabled</thinking_mode>` +
        `<max_thinking_length>${thinkingLength}</max_thinking_length>`;
      directiveLine = `${directive}\n\n`;
      payload.conversationState.currentMessage.userInputMessage.content = `${directiveLine}${payload.conversationState.currentMessage.userInputMessage.content}`;

      // Forward max_tokens only when the client set one, clamped to the model's
      // output window (floor 1024) — matches pi-kiro and avoids an over-budget reject.
      if (maxTokens > 0 && catalogCaps?.supportsMaxTokens !== false) {
        const capped = capMaxOutputTokens(normalizedModel, maxTokens) ?? maxTokens;
        fields.max_tokens = Math.max(Math.floor(capped), 1024);
      }
      payload.additionalModelRequestFields = fields;
    } else if (usesPromptThinking) {
      // Prompt-only thinking for models like claude-sonnet-4.5 that reject
      // additionalModelRequestFields with a 400 (issue #6576), but support
      // reasoning via prompt directive + inline tag parsing (opencode-kiro parity).
      const thinkingLength = capThinkingBudget(
        normalizedModel,
        thinkingLengthForEffort(kiroEffort)
      );
      const directive =
        `<thinking_mode>enabled</thinking_mode>` +
        `<max_thinking_length>${thinkingLength}</max_thinking_length>`;
      directiveLine = `${directive}\n\n`;
      payload.conversationState.currentMessage.userInputMessage.content = `${directiveLine}${payload.conversationState.currentMessage.userInputMessage.content}`;
      // Note: additionalModelRequestFields deliberately omitted for prompt-thinking models.
    }

    // Adaptive-only Claude models (Opus 4.7/4.8, Sonnet 5, Fable 5) reject a
    // non-default temperature / top_p with a 400 while thinking is active, so
    // strip both. Drop inferenceConfig entirely if nothing else remains.
    if (payload.inferenceConfig) {
      delete payload.inferenceConfig.temperature;
      delete payload.inferenceConfig.topP;
      if (Object.keys(payload.inferenceConfig).length === 0) {
        delete payload.inferenceConfig;
      }
    }
  }

  // Opt-in: the client never resends the injected lines, so give each earlier turn the bytes it
  // was sent with the first time (see openai-to-kiro/replayStore.ts). Off: nothing changes.
  // Keyed on the first user text as the client sent it: the conversationId above hashes the
  // history form of that turn, which carries the tool-docs block from turn 2 on.
  if (isRegisteredFeatureFlagEnabled(KIRO_REPLAY_SENT_TURNS_FLAG)) {
    const firstUser = messages.find((m: Record<string, unknown>) => m?.role === "user");
    const seed = seedFromPreCompression || JSON.stringify(firstUser?.content ?? null);
    const scope = typeof credentials?._connectionId === "string" ? credentials._connectionId : "";
    replayKiroSentTurns(
      `${scope}:${normalizedModel}:${uuidv5(seed.substring(0, 4000), NAMESPACE_KIRO)}`,
      history,
      {
        form: `${docsPrefix}${conversationSeedContent}`,
        toolResults: currentMessage?.userInputMessage?.userInputMessageContext?.toolResults,
        docsLen: docsPrefix.length,
        directive: directiveLine,
        clock: clockLine,
      }
    );
  }

  return payload;
}

register(FORMATS.OPENAI, FORMATS.KIRO, buildKiroPayload, null);
