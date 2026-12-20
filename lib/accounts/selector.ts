/**
 * Pure, deterministic multi-account selection engine.
 *
 * Default policy: `fill-first` leaving `reserveQuotaPercent` (default 3%) before switching.
 * - Tier A: Healthy accounts whose effective remaining quota is unknown (`null`) OR strictly
 *   above `reserveQuotaPercent`.
 *   - Within Tier A, `fill-first` honors session affinity first (maximizing prompt-cache hits),
 *     then the currently active account, then prefers draining the highest-used account first
 *     (ties broken by earliest reset time, then lowest index).
 * - Tier B: Emergency reserve band (`0 < remainingPercent <= reserveQuotaPercent`).
 *   Used ONLY when no Tier A account is available; picks the account with the MOST remaining quota.
 * - Tier C: No usable account available; returns exhaustion metadata (earliest reset & reauth count).
 */

import type { EffectiveQuota } from "../quota/tracker.js";
import type { ManagedAccount, MultiAccountConfig } from "./types.js";

export type SelectionReason =
  | "session-affinity"
  | "fill-first-active"
  | "fill-first-next"
  | "sticky-active"
  | "sticky-next"
  | "round-robin"
  | "hybrid-session"
  | "hybrid-next"
  | "reserve-band-fallback"
  | "none";

export interface SelectionContext {
  sessionBoundAccountId?: string;
  activeAccountId?: string;
  roundRobinCursor: number;
  model?: string;
  excludeIds?: ReadonlySet<string>;
  isNewSession?: boolean;
  now?: number;
}

export interface ExhaustionInfo {
  earliestResetAt: number | null;
  needsReauthCount: number;
  totalCount: number;
}

export interface SelectionResult {
  account: ManagedAccount | null;
  reason: SelectionReason;
  usedReserveBand: boolean;
  nextCursor: number;
  exhaustion?: ExhaustionInfo;
}

export type QuotaLookup = (account: ManagedAccount, now: number) => EffectiveQuota;

export function isAccountHealthyForModel(
  account: ManagedAccount,
  model: string | undefined,
  perModelRateLimits: boolean,
  now: number,
): { healthy: boolean; resetAt: number | null } {
  if (account.expired) {
    return { healthy: false, resetAt: null };
  }

  if (account.circuitOpenUntil && account.circuitOpenUntil > now) {
    return { healthy: false, resetAt: account.circuitOpenUntil };
  }

  if (account.cooldownUntil && account.cooldownUntil > now) {
    return { healthy: false, resetAt: account.cooldownUntil };
  }

  if (account.globalRateLimitReset && account.globalRateLimitReset > now) {
    return { healthy: false, resetAt: account.globalRateLimitReset };
  }

  if (model && perModelRateLimits) {
    const modelReset = account.rateLimitResets?.[model];
    if (modelReset && modelReset > now) {
      return { healthy: false, resetAt: modelReset };
    }
  }

  if (model && account.unsupportedModels) {
    const unsupportedUntil = account.unsupportedModels[model];
    if (unsupportedUntil && unsupportedUntil > now) {
      return { healthy: false, resetAt: unsupportedUntil };
    }
  }

  return { healthy: true, resetAt: null };
}

function compareFillFirstCandidates(
  a: { account: ManagedAccount; quota: EffectiveQuota },
  b: { account: ManagedAccount; quota: EffectiveQuota },
): number {
  const aUsed = a.quota.usedPercent;
  const bUsed = b.quota.usedPercent;

  // Prefer draining accounts with known partial usage first (higher used% first).
  if (aUsed !== null && bUsed !== null) {
    if (Math.abs(aUsed - bUsed) > 0.001) {
      return bUsed - aUsed;
    }
  } else if (aUsed !== null && bUsed === null) {
    return -1;
  } else if (aUsed === null && bUsed !== null) {
    return 1;
  }

  // Tie-break by earliest upcoming reset (use expiring quota before it resets).
  const aReset = a.quota.resetAt ?? Number.POSITIVE_INFINITY;
  const bReset = b.quota.resetAt ?? Number.POSITIVE_INFINITY;
  if (aReset !== bReset) {
    return aReset - bReset;
  }

  // Stable final tie-break by account index.
  return a.account.index - b.account.index;
}

export function selectAccount(
  accounts: readonly ManagedAccount[],
  quotaLookup: QuotaLookup,
  config: Pick<
    MultiAccountConfig,
    "accountSelectionStrategy" | "reserveQuotaPercent" | "perModelRateLimits"
  >,
  context: SelectionContext,
): SelectionResult {
  const now = context.now ?? Date.now();
  const reserve = Math.max(0, Math.min(50, config.reserveQuotaPercent));
  const exclude = context.excludeIds;

  if (accounts.length === 0) {
    return {
      account: null,
      reason: "none",
      usedReserveBand: false,
      nextCursor: 0,
      exhaustion: { earliestResetAt: null, needsReauthCount: 0, totalCount: 0 },
    };
  }

  const tierA: Array<{ account: ManagedAccount; quota: EffectiveQuota }> = [];
  const tierB: Array<{ account: ManagedAccount; quota: EffectiveQuota }> = [];
  let earliestResetAt: number | null = null;
  let needsReauthCount = 0;

  const trackReset = (resetAt: number | null | undefined): void => {
    if (!resetAt || resetAt <= now) return;
    if (earliestResetAt === null || resetAt < earliestResetAt) {
      earliestResetAt = resetAt;
    }
  };

  for (const account of accounts) {
    if (account.expired) {
      needsReauthCount++;
      continue;
    }
    if (exclude?.has(account.id)) {
      continue;
    }

    const health = isAccountHealthyForModel(
      account,
      context.model,
      config.perModelRateLimits,
      now,
    );
    if (!health.healthy) {
      trackReset(health.resetAt);
      continue;
    }

    const quota = quotaLookup(account, now);
    const remaining = quota.remainingPercent;

    if (remaining === null || remaining > reserve) {
      tierA.push({ account, quota });
    } else if (remaining > 0) {
      tierB.push({ account, quota });
      trackReset(quota.resetAt);
    } else {
      // remaining === 0 (exhausted by quota window)
      trackReset(quota.resetAt);
    }
  }

  const strategy = config.accountSelectionStrategy;
  const cursor =
    ((context.roundRobinCursor % accounts.length) + accounts.length) %
    accounts.length;

  const advanceCursor = (selectedAccount: ManagedAccount): number => {
    const pos = accounts.findIndex((a) => a.id === selectedAccount.id);
    return pos >= 0 ? (pos + 1) % accounts.length : cursor;
  };

  const findInTierA = (id: string | undefined) =>
    id ? tierA.find((c) => c.account.id === id) : undefined;

  if (tierA.length > 0) {
    if (strategy === "round-robin") {
      const tierASet = new Map(tierA.map((c) => [c.account.id, c]));
      for (let offset = 0; offset < accounts.length; offset++) {
        const idx = (cursor + offset) % accounts.length;
        const hit = tierASet.get(accounts[idx].id);
        if (hit) {
          return {
            account: hit.account,
            reason: "round-robin",
            usedReserveBand: false,
            nextCursor: (idx + 1) % accounts.length,
          };
        }
      }
    }

    if (strategy === "hybrid") {
      const bound = findInTierA(context.sessionBoundAccountId);
      if (bound && !context.isNewSession) {
        return {
          account: bound.account,
          reason: "hybrid-session",
          usedReserveBand: false,
          nextCursor: cursor,
        };
      }
      const tierASet = new Map(tierA.map((c) => [c.account.id, c]));
      for (let offset = 0; offset < accounts.length; offset++) {
        const idx = (cursor + offset) % accounts.length;
        const hit = tierASet.get(accounts[idx].id);
        if (hit) {
          return {
            account: hit.account,
            reason: "hybrid-next",
            usedReserveBand: false,
            nextCursor: (idx + 1) % accounts.length,
          };
        }
      }
    }

    if (strategy === "sticky") {
      const bound = findInTierA(context.sessionBoundAccountId);
      if (bound) {
        return {
          account: bound.account,
          reason: "session-affinity",
          usedReserveBand: false,
          nextCursor: cursor,
        };
      }
      const active = findInTierA(context.activeAccountId);
      if (active) {
        return {
          account: active.account,
          reason: "sticky-active",
          usedReserveBand: false,
          nextCursor: cursor,
        };
      }
      const first = [...tierA].sort((a, b) => a.account.index - b.account.index)[0];
      return {
        account: first.account,
        reason: "sticky-next",
        usedReserveBand: false,
        nextCursor: advanceCursor(first.account),
      };
    }

    // Default: `fill-first`
    const bound = findInTierA(context.sessionBoundAccountId);
    if (bound) {
      return {
        account: bound.account,
        reason: "session-affinity",
        usedReserveBand: false,
        nextCursor: cursor,
      };
    }
    const active = findInTierA(context.activeAccountId);
    if (active) {
      return {
        account: active.account,
        reason: "fill-first-active",
        usedReserveBand: false,
        nextCursor: cursor,
      };
    }
    const best = [...tierA].sort(compareFillFirstCandidates)[0];
    return {
      account: best.account,
      reason: "fill-first-next",
      usedReserveBand: false,
      nextCursor: advanceCursor(best.account),
    };
  }

  // Emergency Tier B fallback: only use reserve band (<= reserve%) when ALL Tier A accounts are unavailable.
  if (tierB.length > 0) {
    tierB.sort((a, b) => {
      const aRem = a.quota.remainingPercent ?? 0;
      const bRem = b.quota.remainingPercent ?? 0;
      if (Math.abs(aRem - bRem) > 0.001) return bRem - aRem;
      return a.account.index - b.account.index;
    });
    const bestReserve = tierB[0];
    return {
      account: bestReserve.account,
      reason: "reserve-band-fallback",
      usedReserveBand: true,
      nextCursor: advanceCursor(bestReserve.account),
    };
  }

  return {
    account: null,
    reason: "none",
    usedReserveBand: false,
    nextCursor: cursor,
    exhaustion: {
      earliestResetAt,
      needsReauthCount,
      totalCount: accounts.length,
    },
  };
}
