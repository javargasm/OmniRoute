/**
 * Claude seat pinning (CLAUDE_SEAT_PINNING_ENABLED, default off).
 *
 * Without it, OmniRoute spreads one user's conversations over every Claude seat and
 * hops a live conversation to a sibling seat on any 429/5xx. Production logs showed
 * 72 conversations served by 2–4 seats of one Team org (41 hops < 2 min apart) and one
 * seat serving 3 API keys — a pattern that reads as account sharing upstream.
 *
 * With it, each API key (one user) is bound to one seat:
 *  - first request: least-loaded usable seat that is neither cooling nor quota-exhausted
 *    (else the one that recovers first, then fewest bound keys, then priority);
 *  - later requests: stay on that seat through healthy traffic and transient glitches
 *    (5xx, short RPM rate limits) so conversations do not ping-pong across seats;
 *  - rebind when the seat is gone, inactive, terminal (banned/expired/credits exhausted),
 *    outside the key's allowlist, OR quota-exhausted while a healthy sibling seat is
 *    available (if every sibling is also cooling/exhausted, keep the current pin).
 */
import {
  getClaudeQuotaPreflightResetAt,
  getQuotaCache,
  isQuotaExhaustedForRequest,
} from "@/domain/quotaCache";
import { getProviderConnections } from "@/lib/db/providers";
import {
  countClaudeSeatPinsByConnection,
  getClaudeSeatPin,
  setClaudeSeatPin,
} from "@/lib/db/claudeSeatPins";
import { isFeatureFlagEnabled } from "@/shared/utils/featureFlags";
import { getModelLockoutInfo } from "@omniroute/open-sse/services/accountFallback.ts";
import { isExplicitClaudeQuota429Text } from "@omniroute/open-sse/services/usage/claudeQuota.ts";
import * as log from "../utils/logger";

export const CLAUDE_SEAT_PIN_PROVIDERS = new Set(["claude"]);
const TERMINAL_STATUSES = new Set(["banned", "expired", "credits_exhausted"]);

export type SeatCandidate = {
  id: string;
  isActive?: boolean | number | null;
  testStatus?: string | null;
  priority?: number | null;
  rateLimitedUntil?: string | null;
  lastErrorType?: string | null;
  lastError?: string | null;
  providerSpecificData?: Record<string, unknown> | null;
  /** True when cached quota or a quota model lockout shows no quota for this request. */
  quotaExhausted?: boolean;
  /** ISO timestamp when cached quota exhaustion resets, when known. */
  quotaResetAt?: string | null;
};

/** Epoch ms when an ISO timestamp lies in the future, or 0 otherwise. */
function futureEpochMs(value: string | null | undefined, now: number): number {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) && parsed > now ? parsed : 0;
}

/** Epoch ms when the seat's cooldown ends, or 0 when it is not cooling. */
function cooldownEndsAt(seat: SeatCandidate, now: number): number {
  return futureEpochMs(seat.rateLimitedUntil, now);
}

function isQuotaCooldownError(seat: SeatCandidate): boolean {
  const errorType = (seat.lastErrorType || "").trim().toLowerCase();
  if (errorType === "quota_exhausted") return true;
  return typeof seat.lastError === "string" && isExplicitClaudeQuota429Text(seat.lastError);
}

/** Epoch ms when a seat's quota exhaustion ends (MAX_SAFE_INTEGER if reset unknown), or 0. */
function quotaBlockedEndsAt(seat: SeatCandidate, now: number): number {
  let endsAt = 0;
  if (seat.quotaExhausted === true) {
    endsAt = futureEpochMs(seat.quotaResetAt, now) || Number.MAX_SAFE_INTEGER;
  }
  const cooldown = cooldownEndsAt(seat, now);
  if (cooldown > 0 && isQuotaCooldownError(seat)) {
    endsAt = Math.max(endsAt, cooldown);
  }
  return endsAt;
}

/** Epoch ms until the seat is neither cooling nor quota-exhausted (0 = immediately ready). */
function seatBlockEndsAt(seat: SeatCandidate, now: number): number {
  return Math.max(cooldownEndsAt(seat, now), quotaBlockedEndsAt(seat, now));
}

/** True when a seat is blocked specifically due to quota exhaustion (not a transient error). */
export function isSeatQuotaBlocked(seat: SeatCandidate, now: number = Date.now()): boolean {
  return quotaBlockedEndsAt(seat, now) > 0;
}

/** True when an upstream failure is an explicit Claude quota exhaustion suitable for seat rebind. */
export function isClaudeQuotaExhaustionFailure(
  provider: string,
  status: number,
  errorText: string,
  failureKind?: string
): boolean {
  if (!CLAUDE_SEAT_PIN_PROVIDERS.has(provider) || status !== 429) return false;
  return failureKind === "quota_exhausted" || isExplicitClaudeQuota429Text(errorText);
}

/** A seat that can keep serving its owner (cooldowns are temporary and do not count). */
export function isSeatUsable(seat: SeatCandidate | undefined): seat is SeatCandidate {
  if (!seat) return false;
  if (seat.isActive === false || seat.isActive === 0) return false;
  const status = (seat.testStatus || "").trim().toLowerCase();
  return !TERMINAL_STATUSES.has(status);
}

function compareSeatsForSelection(
  a: SeatCandidate,
  b: SeatCandidate,
  now: number,
  load: (id: string) => number
): number {
  return (
    seatBlockEndsAt(a, now) - seatBlockEndsAt(b, now) ||
    load(a.id) - load(b.id) ||
    (a.priority ?? 999) - (b.priority ?? 999) ||
    a.id.localeCompare(b.id)
  );
}

/**
 * Pure decision: keep the current pin when its seat is usable, allowed, and not
 * quota-exhausted (transient non-quota cooldowns stay pinned). When the current pin IS
 * quota-exhausted and at least one healthy sibling seat is available, move the pin to the
 * least-loaded healthy sibling; if every sibling is also blocked, keep the current pin.
 * For a new/invalid pin, pick not-blocked first (or earliest recovery), then least-loaded,
 * then lower priority, then id.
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
  const load = (id: string) => {
    const n = input.pinCounts.get(id) ?? 0;
    // The stale pin being replaced still counts against its old seat; discount it.
    return id === input.currentPin ? n - 1 : n;
  };
  const currentSeat = input.currentPin ? usable.find((s) => s.id === input.currentPin) : undefined;
  if (currentSeat) {
    if (!isSeatQuotaBlocked(currentSeat, now)) {
      return { connectionId: currentSeat.id, rebound: false };
    }
    const healthySiblings = usable.filter(
      (s) => s.id !== currentSeat.id && seatBlockEndsAt(s, now) === 0
    );
    if (healthySiblings.length === 0) {
      return { connectionId: currentSeat.id, rebound: false };
    }
    const [bestSibling] = [...healthySiblings].sort((a, b) =>
      compareSeatsForSelection(a, b, now, load)
    );
    return { connectionId: bestSibling.id, rebound: true };
  }
  const [best] = [...usable].sort((a, b) => compareSeatsForSelection(a, b, now, load));
  return { connectionId: best.id, rebound: true };
}

export function isClaudeSeatPinningEnabled(): boolean {
  try {
    return isFeatureFlagEnabled("CLAUDE_SEAT_PINNING_ENABLED");
  } catch {
    return false;
  }
}

function enrichSeatsWithQuotaState(
  provider: string,
  seats: SeatCandidate[],
  requestedModel: string | null | undefined,
  now: number
): SeatCandidate[] {
  const model = requestedModel?.trim() || null;
  return seats.map((seat) => {
    const cachedExhausted = isQuotaExhaustedForRequest(
      seat.id,
      provider,
      model,
      seat.providerSpecificData
    );
    const modelLockout = model ? getModelLockoutInfo(provider, seat.id, model) : null;
    const modelQuotaLocked = Boolean(
      modelLockout && modelLockout.remainingMs > 0 && modelLockout.reason === "quota_exhausted"
    );
    const quotaExhausted = seat.quotaExhausted === true || cachedExhausted || modelQuotaLocked;
    const quotaResetAt = cachedExhausted
      ? (getClaudeQuotaPreflightResetAt(seat.id, model, seat.providerSpecificData) ??
        getQuotaCache(seat.id)?.nextResetAt ??
        null)
      : modelQuotaLocked && modelLockout
        ? new Date(now + modelLockout.remainingMs).toISOString()
        : (seat.quotaResetAt ?? null);
    return { ...seat, quotaExhausted, quotaResetAt };
  });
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
  requestedModel?: string | null;
}): Promise<string | null> {
  const ownerKey = input.ownerKey?.trim();
  if (!ownerKey || !CLAUDE_SEAT_PIN_PROVIDERS.has(input.provider)) return null;
  if (!isClaudeSeatPinningEnabled()) return null;

  const now = Date.now();
  const rawSeats = (await getProviderConnections({ provider: input.provider })) as SeatCandidate[];
  const seats = enrichSeatsWithQuotaState(input.provider, rawSeats, input.requestedModel, now);
  const current = getClaudeSeatPin(input.provider, ownerKey);
  const decision = chooseClaudeSeat({
    currentPin: current?.connectionId ?? null,
    seats,
    allowedConnectionIds: input.allowedConnectionIds,
    pinCounts: countClaudeSeatPinsByConnection(input.provider),
    now,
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

/**
 * Mid-request rebind when the pinned seat hits an explicit quota exhaustion 429.
 * Moves the persisted pin to the least-loaded healthy sibling seat (not cooling, not
 * quota-exhausted, not already excluded) and returns its connectionId; returns null
 * without changing the pin when no healthy sibling is available.
 */
export async function rebindClaudeSeatPinOnQuotaExhausted(input: {
  provider: string;
  ownerKey: string | null | undefined;
  failedConnectionId: string;
  allowedConnectionIds: string[] | null;
  excludedConnectionIds?: ReadonlySet<string> | null;
  requestedModel?: string | null;
}): Promise<string | null> {
  const ownerKey = input.ownerKey?.trim();
  if (!ownerKey || !CLAUDE_SEAT_PIN_PROVIDERS.has(input.provider)) return null;
  if (!isClaudeSeatPinningEnabled()) return null;

  const now = Date.now();
  const rawSeats = (await getProviderConnections({ provider: input.provider })) as SeatCandidate[];
  const seats = enrichSeatsWithQuotaState(input.provider, rawSeats, input.requestedModel, now);
  const allowed = input.allowedConnectionIds?.length ? new Set(input.allowedConnectionIds) : null;
  const excluded = input.excludedConnectionIds ?? null;
  const healthySiblings = seats.filter(
    (seat) =>
      seat.id !== input.failedConnectionId &&
      (!excluded || !excluded.has(seat.id)) &&
      isSeatUsable(seat) &&
      (!allowed || allowed.has(seat.id)) &&
      seatBlockEndsAt(seat, now) === 0
  );
  if (healthySiblings.length === 0) return null;

  const pinCounts = countClaudeSeatPinsByConnection(input.provider);
  const load = (id: string) => pinCounts.get(id) ?? 0;
  const [bestSibling] = [...healthySiblings].sort((a, b) =>
    compareSeatsForSelection(a, b, now, load)
  );
  setClaudeSeatPin(input.provider, ownerKey, bestSibling.id);
  log.info(
    "AUTH",
    `${input.provider} seat pin moved (quota exhausted) → ${bestSibling.id.slice(0, 8)}...`
  );
  return bestSibling.id;
}
