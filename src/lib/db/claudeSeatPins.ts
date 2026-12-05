/**
 * db/claudeSeatPins.ts — durable API key → Claude connection ("seat") binding.
 *
 * One OmniRoute API key stands for one human user. Anthropic Team/Max seats are
 * per-person, so every request of one key must reach the same seat, and one seat must
 * not serve a conversation that started on another (CLAUDE_SEAT_PINNING_ENABLED).
 *
 * Storage: `key_value`, namespace `claude_seat_pin`, key `<provider>:<sha256(owner)>`,
 * value `{ connectionId, createdAt, lastUsedAt }`. No TTL: the binding lasts until the
 * seat stops being usable (see src/sse/services/claudeSeatPin.ts).
 */

import { createHash } from "node:crypto";

import { getDbInstance } from "./core";

const NAMESPACE = "claude_seat_pin";

export type ClaudeSeatPinRecord = {
  connectionId: string;
  createdAt: string;
  lastUsedAt: string;
};

function pinKey(provider: string, ownerKey: string): string {
  const hash = createHash("sha256").update(`${provider}\u0000${ownerKey}`).digest("hex");
  return `${provider}:${hash}`;
}

function parse(value: unknown): ClaudeSeatPinRecord | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value) as Partial<ClaudeSeatPinRecord>;
    if (typeof parsed.connectionId !== "string" || !parsed.connectionId.trim()) return null;
    const createdAt = typeof parsed.createdAt === "string" ? parsed.createdAt : "";
    return {
      connectionId: parsed.connectionId,
      createdAt,
      lastUsedAt: typeof parsed.lastUsedAt === "string" ? parsed.lastUsedAt : createdAt,
    };
  } catch {
    return null;
  }
}

export function getClaudeSeatPin(provider: string, ownerKey: string): ClaudeSeatPinRecord | null {
  if (!provider || !ownerKey) return null;
  const row = getDbInstance()
    .prepare("SELECT value FROM key_value WHERE namespace = ? AND key = ?")
    .get(NAMESPACE, pinKey(provider, ownerKey)) as { value?: unknown } | undefined;
  return parse(row?.value);
}

export function setClaudeSeatPin(
  provider: string,
  ownerKey: string,
  connectionId: string,
  now: number = Date.now()
): void {
  if (!provider || !ownerKey || !connectionId) return;
  const existing = getClaudeSeatPin(provider, ownerKey);
  const timestamp = new Date(now).toISOString();
  const record: ClaudeSeatPinRecord = {
    connectionId,
    createdAt:
      existing?.connectionId === connectionId && existing.createdAt
        ? existing.createdAt
        : timestamp,
    lastUsedAt: timestamp,
  };
  getDbInstance()
    .prepare("INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)")
    .run(NAMESPACE, pinKey(provider, ownerKey), JSON.stringify(record));
}

/** Number of owners bound to each connection of `provider` (least-loaded seat selection). */
export function countClaudeSeatPinsByConnection(provider: string): Map<string, number> {
  const rows = getDbInstance()
    .prepare("SELECT value FROM key_value WHERE namespace = ? AND key LIKE ?")
    .all(NAMESPACE, `${provider}:%`) as Array<{ value?: unknown }>;
  const counts = new Map<string, number>();
  for (const row of rows) {
    const record = parse(row.value);
    if (record) counts.set(record.connectionId, (counts.get(record.connectionId) ?? 0) + 1);
  }
  return counts;
}

export function deleteClaudeSeatPin(provider: string, ownerKey: string): void {
  if (!provider || !ownerKey) return;
  getDbInstance()
    .prepare("DELETE FROM key_value WHERE namespace = ? AND key = ?")
    .run(NAMESPACE, pinKey(provider, ownerKey));
}
