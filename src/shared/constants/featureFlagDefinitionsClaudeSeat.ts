import type { FeatureFlagDefinition } from "./featureFlagTypes";

/** Kept in its own module so the definitions registry stays under the file-size cap. */
export const CLAUDE_SEAT_PINNING_FLAG: FeatureFlagDefinition = {
  key: "CLAUDE_SEAT_PINNING_ENABLED",
  label: "Claude: Seat Pinning",
  description:
    "Claude OAuth: bind every API key to one Claude connection (seat) and keep it there. The first request of a key picks a seat that is not cooling down (else the one that recovers first), least-loaded first; every later request of that key, in every conversation, goes to the same seat, and a failing or cooling seat is never swapped for a sibling mid-conversation — the request waits for, or returns, that seat's own error. The binding moves only when the seat is disabled, removed, banned or expired, or leaves the key's allowlist. Off by default: Claude connections keep the normal routing strategy and account fallback.",
  descriptionI18nKey: "featureFlagClaudeSeatPinningEnabledDescription",
  category: "runtime",
  defaultValue: "false",
  type: "boolean",
  requiresRestart: false,
  warningLevel: "caution",
};
