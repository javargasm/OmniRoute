import type { FeatureFlagDefinition } from "../featureFlagTypes";

export default {
  key: "CLAUDE_SEAT_PINNING_ENABLED",
  label: "Claude: Seat Pinning",
  description:
    "Claude OAuth: bind every API key to one Claude connection (seat) and keep it there. The first request of a key picks a seat that is neither cooling down nor quota-exhausted (else the one that recovers first), least-loaded first; every later request of that key, in every conversation, stays on the same seat through healthy traffic and transient errors (5xx or brief RPM rate limits) without hopping mid-conversation. The binding moves when the seat is disabled, removed, banned or expired, leaves the key's allowlist, or exhausts its quota while another healthy seat has quota. Off by default: Claude connections keep the normal routing strategy and account fallback.",
  descriptionI18nKey: "featureFlagClaudeSeatPinningEnabledDescription",
  category: "runtime",
  defaultValue: "false",
  type: "boolean",
  requiresRestart: false,
  warningLevel: "caution",
} satisfies FeatureFlagDefinition;
