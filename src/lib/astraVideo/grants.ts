import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { z } from "zod";
import { isSyntheticApiKeyId } from "@/shared/constants/apiKeyIdentities";

const id = z
  .string()
  .min(1)
  .max(512) // A Unicode scalar may use two UTF-16 code units.
  .refine(
    (value) =>
      value.trim() === value &&
      !/^[\u001c-\u001f\u0085]|[\u001c-\u001f\u0085]$|[\ud800-\udfff]/u.test(value) &&
      [...value].length <= 256
  );
const keyId = id.refine((value) => !isSyntheticApiKeyId(value));
const revision = z.number().int().positive().safe();
const membership = { keyId, principalId: id, workspaceId: id };
export const astraLeaseOwnerSchema = z.strictObject({ ...membership, connectionId: id, revision });
const binding = z
  .object({
    ...membership,
    connectionIds: z
      .array(id)
      .min(1)
      .refine((ids) => new Set(ids).size === ids.length),
    visual: z.boolean(),
    audio: z.boolean(),
    active: z.boolean(),
  })
  .strict();
export const astraVideoPolicySchema = z
  .object({
    schemaVersion: z.literal(1).optional(),
    revision,
    bindings: z
      .array(binding)
      .refine((rows) => new Set(rows.map((row) => row.keyId)).size === rows.length),
  })
  .strict();
export type AstraVideoPolicy = z.infer<typeof astraVideoPolicySchema>;
export type AstraVideoGrant = z.infer<typeof binding> & { revision: number };

// Node 22+ exposes the original token: a rounded fraction must not become a revision.
export function parseAstraVideoPolicy(raw: string): AstraVideoPolicy {
  const policy: unknown = JSON.parse(raw, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value === "number" && context?.source !== String(value))
      throw new SyntaxError("Expected an integer policy token");
    return value;
  });
  return astraVideoPolicySchema.parse(policy);
}

let latest: { revision: number; raw: string } | undefined;
export async function readAstraVideoPolicy(): Promise<AstraVideoPolicy | null> {
  try {
    const file = await open(
      "/etc/omniroute/astra-video.json",
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) !== 0 || stat.size > 1024 * 1024)
        return null;
      const bytes = await file.readFile();
      if (bytes.length > 1024 * 1024) return null;
      const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      const policy = parseAstraVideoPolicy(raw);
      if (
        latest &&
        (policy.revision < latest.revision ||
          (policy.revision === latest.revision && latest.raw !== raw))
      )
        return null;
      latest = { revision: policy.revision, raw };
      return policy;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

export function resolveAstraVideoGrant(
  policy: AstraVideoPolicy | null,
  keyId: string
): AstraVideoGrant | null {
  if (!policy || !keyId || isSyntheticApiKeyId(keyId)) return null;
  const matches = policy.bindings.filter((row) => row.keyId === keyId);
  if (matches.length !== 1 || !matches[0].active || !matches[0].visual) return null;
  return { ...matches[0], revision: policy.revision };
}

export async function isLiveAstraVideoKey(
  apiKey: string,
  keyId: string,
  connectionId?: string
): Promise<boolean> {
  if (!apiKey || !keyId || isSyntheticApiKeyId(keyId)) return false;
  const { isLaunchSessionToken } = await import("@/lib/db/launchSessions");
  if (isLaunchSessionToken(apiKey)) return false;
  const { getApiKeyMetadata } = await import("@/lib/db/apiKeys");
  const key = await getApiKeyMetadata(apiKey, { bypassCache: true });
  return (
    key?.id === keyId &&
    key.isActive === true &&
    !key.isBanned &&
    (!connectionId ||
      !key.allowedConnections?.length ||
      key.allowedConnections.includes(connectionId)) &&
    !key.revokedAt &&
    (!key.expiresAt || Date.parse(key.expiresAt) > Date.now())
  );
}
