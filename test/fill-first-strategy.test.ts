import { describe, it, expect } from "vitest";
import { selectAccount } from "../lib/accounts/selector.js";
import type { ManagedAccount } from "../lib/accounts/types.js";
import type { EffectiveQuota } from "../lib/quota/tracker.js";

function makeAccount(id: string, index: number, overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id,
    index,
    source: "opencode-native",
    authMode: "chatgpt-token-sharing",
    email: `${id}@example.com`,
    addedAt: 0,
    parts: { refreshToken: "" },
    rateLimitResets: {},
    consecutiveFailures: 0,
    ...overrides,
  };
}

function makeQuota(remainingPercent: number | null, resetAt: number | null = null): EffectiveQuota {
  return {
    remainingPercent,
    usedPercent: remainingPercent === null ? null : Math.max(0, 100 - remainingPercent),
    isEstimated: false,
    limitingWindow: remainingPercent === null ? null : "primary",
    resetAt,
    isStale: false,
    usage: {
      requests5h: 0,
      inputTokens5h: 0,
      cachedTokens5h: 0,
      outputTokens5h: 0,
      reasoningTokens5h: 0,
      weightedTokens5h: 0,
      requests7d: 0,
      inputTokens7d: 0,
      cachedTokens7d: 0,
      outputTokens7d: 0,
      reasoningTokens7d: 0,
      weightedTokens7d: 0,
      cacheHitRatio5h: null,
      cacheHitRatio7d: null,
    },
  };
}

describe("Fill-First Account Selector (default 3% reserve)", () => {
  const baseConfig = {
    accountSelectionStrategy: "fill-first" as const,
    reserveQuotaPercent: 3,
    perModelRateLimits: true,
  };

  it("stays on Account 1 at 50%, 96%, and 96.9% used (>3% left), switches at 97% used (3% left)", () => {
    const accounts = [makeAccount("a1", 0), makeAccount("a2", 1)];

    for (const remaining of [50, 4, 3.1]) {
      const res = selectAccount(
        accounts,
        (a) => makeQuota(a.id === "a1" ? remaining : 100),
        baseConfig,
        { activeAccountId: "a1", sessionBoundAccountId: "a1", roundRobinCursor: 0, now: 1000 },
      );
      expect(res.account?.id).toBe("a1");
      expect(res.usedReserveBand).toBe(false);
    }

    const switched = selectAccount(
      accounts,
      (a) => makeQuota(a.id === "a1" ? 3 : 100),
      baseConfig,
      { activeAccountId: "a1", sessionBoundAccountId: "a1", roundRobinCursor: 0, now: 1000 },
    );
    expect(switched.account?.id).toBe("a2");
    expect(switched.usedReserveBand).toBe(false);
  });

  it("preserves session affinity for prompt-cache hits while bound account > 3% left", () => {
    const accounts = [makeAccount("a1", 0), makeAccount("a2", 1)];
    const res = selectAccount(
      accounts,
      (a) => makeQuota(a.id === "a1" ? 20 : 80),
      baseConfig,
      { activeAccountId: "a2", sessionBoundAccountId: "a1", roundRobinCursor: 0, now: 1000 },
    );
    expect(res.account?.id).toBe("a1");
    expect(res.reason).toBe("session-affinity");
  });

  it("drains partially used account before touching a fresh account", () => {
    const accounts = [makeAccount("fresh", 0), makeAccount("partial", 1), makeAccount("other", 2)];
    const res = selectAccount(
      accounts,
      (a) =>
        a.id === "fresh"
          ? makeQuota(100)
          : a.id === "partial"
            ? makeQuota(35)
            : makeQuota(70),
      baseConfig,
      { roundRobinCursor: 0, now: 1000 },
    );
    expect(res.account?.id).toBe("partial");
    expect(res.reason).toBe("fill-first-next");
  });

  it("uses emergency reserve band (<=3%) ONLY when all accounts are in reserve or exhausted", () => {
    const accounts = [makeAccount("a1", 0), makeAccount("a2", 1), makeAccount("a3", 2)];
    const res = selectAccount(
      accounts,
      (a) =>
        a.id === "a1"
          ? makeQuota(0, 5000)
          : a.id === "a2"
            ? makeQuota(1.5, 6000)
            : makeQuota(2.8, 7000),
      baseConfig,
      { roundRobinCursor: 0, now: 1000 },
    );
    expect(res.account?.id).toBe("a3");
    expect(res.usedReserveBand).toBe(true);
    expect(res.reason).toBe("reserve-band-fallback");
  });

  it("recovers automatically once rateLimit reset time passes", () => {
    const accounts = [
      makeAccount("a1", 0, { globalRateLimitReset: 2000 }),
      makeAccount("a2", 1, { expired: true }),
    ];

    const blocked = selectAccount(
      accounts,
      () => makeQuota(50),
      baseConfig,
      { roundRobinCursor: 0, now: 1500 },
    );
    expect(blocked.account).toBeNull();
    expect(blocked.exhaustion?.earliestResetAt).toBe(2000);
    expect(blocked.exhaustion?.needsReauthCount).toBe(1);

    const recovered = selectAccount(
      accounts,
      () => makeQuota(50),
      baseConfig,
      { roundRobinCursor: 0, now: 2500 },
    );
    expect(recovered.account?.id).toBe("a1");
  });

  it("supports round-robin and hybrid strategies while respecting reserve %", () => {
    const accounts = [makeAccount("a1", 0), makeAccount("a2", 1), makeAccount("a3", 2)];
    const rr1 = selectAccount(
      accounts,
      (a) => makeQuota(a.id === "a2" ? 2 : 80),
      { ...baseConfig, accountSelectionStrategy: "round-robin" },
      { roundRobinCursor: 0, now: 1000 },
    );
    expect(rr1.account?.id).toBe("a1");
    expect(rr1.nextCursor).toBe(1);

    // Cursor 1 skips a2 because remaining === 2% <= 3% reserve.
    const rr2 = selectAccount(
      accounts,
      (a) => makeQuota(a.id === "a2" ? 2 : 80),
      { ...baseConfig, accountSelectionStrategy: "round-robin" },
      { roundRobinCursor: rr1.nextCursor, now: 1000 },
    );
    expect(rr2.account?.id).toBe("a3");
    expect(rr2.nextCursor).toBe(0);

    // Hybrid stays on session-bound account for existing session, rotates for new session.
    const hybridExisting = selectAccount(
      accounts,
      () => makeQuota(80),
      { ...baseConfig, accountSelectionStrategy: "hybrid" },
      { sessionBoundAccountId: "a1", isNewSession: false, roundRobinCursor: 2, now: 1000 },
    );
    expect(hybridExisting.account?.id).toBe("a1");
    expect(hybridExisting.reason).toBe("hybrid-session");

    const hybridNew = selectAccount(
      accounts,
      () => makeQuota(80),
      { ...baseConfig, accountSelectionStrategy: "hybrid" },
      { sessionBoundAccountId: "a1", isNewSession: true, roundRobinCursor: 2, now: 1000 },
    );
    expect(hybridNew.account?.id).toBe("a3");
    expect(hybridNew.reason).toBe("hybrid-next");
  });
});
