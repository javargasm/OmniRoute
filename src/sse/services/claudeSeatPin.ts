/**
 * Claude seat pinning (CLAUDE_SEAT_PINNING_ENABLED, default off).
 *
 * Without it, OmniRoute spreads one user's conversations over every Claude seat and
 * hops a live conversation to a sibling seat on any 429/5xx. Production logs showed
 * 72 conversations served by 2–4 seats of one Team org (41 hops < 2 min apart) and one
 * seat serving 3 API keys — a pattern that reads as account sharing upstream.
 *
 * With it, each API key (one user) is bound to exactly one seat:
 *  - first request: least-loaded usable seat (fewest bound keys, then priority);
 *  - later requests: always that seat. The caller turns the binding into a forced
 *    connection, so a cooling seat waits/returns its own error instead of failing over;
 *  - rebind only when the seat is gone, inactive, terminal (banned/expired/credits
 *    exhausted) or outside the key's allowlist.
 */
import { getProviderConnections } from "@/lib/db/providers";
import {
  countClaudeSeatPinsByConnection,
  getClaudeSeatPin,
  setClaudeSeatPin,
} from "@/lib/db/claudeSeatPins";
import { isFeatureFlagEnabled } from "@/shared/utils/featureFlags";
import * as log from "../utils/logger";

export const CLAUDE_SEAT_PIN_PROVIDERS = new Set(["claude"]);
const TERMINAL_STATUSES = new Set(["banned", "expired", "credits_exhausted"]);

export type SeatCandidate = {
  id: string;
  isActive?: boolean | number | null;
  testStatus?: string | null;
  priority?: number | null;
  rateLimitedUntil?: string | null;
};

/** Epoch ms when the seat's cooldown ends, or 0 when it is not cooling. */
function cooldownEndsAt(seat: SeatCandidate, now: number): number {
  const until = seat.rateLimitedUntil ? Date.parse(seat.rateLimitedUntil) : NaN;
  return Number.isFinite(until) && until > now ? until : 0;
}

/** A seat that can keep serving its owner (cooldowns are temporary and do not count). */
export function isSeatUsable(seat: SeatCandidate | undefined): seat is SeatCandidate {
  if (!seat) return false;
  if (seat.isActive === false || seat.isActive === 0) return false;
  const status = (seat.testStatus || "").trim().toLowerCase();
  return !TERMINAL_STATUSES.has(status);
}

/**
 * Pure decision: keep the current pin when its seat is usable and allowed (even while it
 * cools down), otherwise pick a new seat: not cooling first (or the one whose cooldown
 * ends soonest), then fewest bound owners, then lower priority, then id.
 */
export function chooseClaudeSeat(input: {
  currentPin: string | null;
  seats: SeatCandidate[];
  allowedConnectionIds: string[] | null;
  pinCounts: Map<string, number>;
  now?: number;
}): { connectionId: string; rebound: boolean } | null {
  const now = input.now ?? Date.now();
  const allowed = input.allowedConnectionIds?.length ? new Set(input.allowedConnectionIds) : null;
  const usable = input.seats.filter((s) => isSeatUsable(s) && (!allowed || allowed.has(s.id)));
  if (usable.length === 0) return null;
  if (input.currentPin && usable.some((s) => s.id === input.currentPin)) {
    return { connectionId: input.currentPin, rebound: false };
  }
  const load = (id: string) => {
    const n = input.pinCounts.get(id) ?? 0;
    // The stale pin being replaced still counts against its old seat; discount it.
    return id === input.currentPin ? n - 1 : n;
  };
  const [best] = [...usable].sort(
    (a, b) =>
      cooldownEndsAt(a, now) - cooldownEndsAt(b, now) ||
      load(a.id) - load(b.id) ||
      (a.priority ?? 999) - (b.priority ?? 999) ||
      a.id.localeCompare(b.id)
  );
  return { connectionId: best.id, rebound: true };
}

export function isClaudeSeatPinningEnabled(): boolean {
  try {
    return isFeatureFlagEnabled("CLAUDE_SEAT_PINNING_ENABLED");
  } catch {
    return false;
  }
}

/**
 * Seat for this request, or null when pinning does not apply (flag off, not a pinned
 * provider, no owner key, or no usable seat — the caller then routes normally and the
 * normal "no credentials" path reports the empty pool).
 */
export async function resolveClaudeSeatPin(input: {
  provider: string;
  ownerKey: string | null | undefined;
  allowedConnectionIds: string[] | null;
}): Promise<string | null> {
  const ownerKey = input.ownerKey?.trim();
  if (!ownerKey || !CLAUDE_SEAT_PIN_PROVIDERS.has(input.provider)) return null;
  if (!isClaudeSeatPinningEnabled()) return null;

  const seats = (await getProviderConnections({ provider: input.provider })) as SeatCandidate[];
  const current = getClaudeSeatPin(input.provider, ownerKey);
  const decision = chooseClaudeSeat({
    currentPin: current?.connectionId ?? null,
    seats,
    allowedConnectionIds: input.allowedConnectionIds,
    pinCounts: countClaudeSeatPinsByConnection(input.provider),
  });
  if (!decision) return null;
  setClaudeSeatPin(input.provider, ownerKey, decision.connectionId);
  if (decision.rebound) {
    log.info(
      "AUTH",
      `${input.provider} seat pin ${current ? "moved" : "created"} → ${decision.connectionId.slice(0, 8)}...`
    );
  }
  return decision.connectionId;
}
