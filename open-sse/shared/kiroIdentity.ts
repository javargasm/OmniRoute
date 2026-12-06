import { getKiroAmzUserAgent, getKiroUserAgent } from "../config/providerHeaderProfiles.ts";

const KIRO_SDK_APIS = {
  runtime: "codewhispererruntime",
  streaming: "codewhispererstreaming",
} as const;

type KiroIdentityCredentials = {
  apiKey?: string;
  accessToken?: string | null;
  providerSpecificData?: Record<string, unknown>;
};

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
