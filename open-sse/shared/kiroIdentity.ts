import { getKiroAmzUserAgent, getKiroUserAgent } from "../config/providerHeaderProfiles.ts";

/** Kiro IDE release pin kept for Kiro version-gate override/hint utilities (#19607). */
export const KIRO_IDE_VERSION_PIN = "1.7.25";

/** Message Kiro answers to a client below its version floor. */
export const KIRO_VERSION_GATE_TEXT = "This version of Kiro is no longer supported";

const KIRO_SDK_APIS = {
  runtime: "codewhispererruntime",
  streaming: "codewhispererstreaming",
} as const;

const DOTTED_TRIPLE = /^\d+\.\d+\.\d+$/;
const KIRO_IDE_TAG = /KiroIDE-(\d+\.\d+\.\d+)/;

type KiroIdentityCredentials = {
  apiKey?: string;
  accessToken?: string;
  providerSpecificData?: Record<string, unknown>;
};

function compareTriples(left: string, right: string): number {
  const l = left.split(".").map(Number);
  const r = right.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (l[i] !== r[i]) return l[i] - r[i];
  }
  return 0;
}

/**
 * The Kiro IDE version override when `KIRO_IDE_VERSION` is set to a dotted triple newer
 * than the pin. Read on every call, so a restart is enough.
 */
export function getKiroIdeVersion(): string {
  const raw = process.env.KIRO_IDE_VERSION?.trim();
  if (raw && DOTTED_TRIPLE.test(raw) && compareTriples(raw, KIRO_IDE_VERSION_PIN) > 0) {
    return raw;
  }
  return KIRO_IDE_VERSION_PIN;
}

/**
 * Kiro wire identity for every Kiro endpoint. This deployment pins the Kiro CLI identity
 * (management/runtime.kiro.dev, origin=KIRO_CLI), so inference, catalog, quota, profile
 * discovery and key validation all advertise the same client instead of mixing it with
 * the Kiro IDE identity. The identity is per installation, not per credential.
 */
export function buildKiroIdentityHeaders(
  _credentials: KiroIdentityCredentials,
  client: keyof typeof KIRO_SDK_APIS = "runtime"
): Record<string, string> {
  const api = KIRO_SDK_APIS[client];
  return {
    "User-Agent": getKiroUserAgent(api),
    "X-Amz-User-Agent": getKiroAmzUserAgent(api),
  };
}

/** The `KiroIDE-<x.y.z>` version a User-Agent carries, if any. */
export function kiroUserAgentIdeVersion(userAgent: unknown): string | null {
  return String(userAgent ?? "").match(KIRO_IDE_TAG)?.[1] ?? null;
}

/**
 * A `<PROVIDER>_USER_AGENT` override for Kiro, or null when it must not be used. Honored only
 * when it carries a `KiroIDE-<version>` newer than the pin.
 */
export function resolveKiroUserAgentOverride(envValue: string | undefined): string | null {
  const ua = envValue?.trim();
  if (!ua) return null;
  const version = kiroUserAgentIdeVersion(ua);
  if (!version || compareTriples(version, KIRO_IDE_VERSION_PIN) <= 0) return null;
  return ua;
}

/** Log line for a version-gate rejection: what was sent and how to recover. */
export function kiroVersionGateHint(userAgent: unknown): string {
  const sent = kiroUserAgentIdeVersion(userAgent);
  return (
    `Kiro rejected the client identity ${sent ? `KiroIDE-${sent}` : "(no KiroIDE version)"} ` +
    `("${KIRO_VERSION_GATE_TEXT}"). Set KIRO_IDE_VERSION to the current Kiro IDE ` +
    "release (https://kiro.dev/changelog/ide) and restart, or upgrade OmniRoute."
  );
}
