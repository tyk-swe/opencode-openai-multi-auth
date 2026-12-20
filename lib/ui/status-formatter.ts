/**
 * Clean, scannable Unicode status renderer for `/chatgpt-status` (and `/codex-status`).
 * Designed to fit neatly in 80-column terminals with zero clutter.
 */

import type {
  AccountManager,
  ManagedAccount,
} from "../accounts/index.js";
import { isAccountHealthyForModel } from "../accounts/selector.js";
import type { EffectiveQuota, QuotaTracker } from "../quota/tracker.js";
import type { SessionBindingStore } from "../session-bindings.js";

export interface AccountStatusView {
  index: number;
  id: string;
  label: string;
  email?: string;
  source: "opencode-native" | "plugin-store";
  authMode: "chatgpt-token-sharing" | "codex-legacy";
  plan?: string;
  state: "active" | "ready" | "reserve" | "cooldown" | "reauth";
  remainingPercent: number | null;
  usedPercent: number | null;
  isEstimated: boolean;
  limitingWindow: EffectiveQuota["limitingWindow"];
  resetAt: number | null;
  requests5h: number;
  inputTokens5h: number;
  cachedTokens5h: number;
  outputTokens5h: number;
  cacheHitRatio5h: number | null;
  activeSessions: number;
}

export interface PoolStatusSnapshot {
  strategy: string;
  reserveQuotaPercent: number;
  totalAccounts: number;
  readyCount: number;
  reserveCount: number;
  cooldownCount: number;
  reauthCount: number;
  aggregateCacheHitRatio7d: number | null;
  aggregateRequests7d: number;
  accounts: AccountStatusView[];
  formatted: string;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatEta(resetAt: number, now: number): string {
  const diff = resetAt - now;
  if (diff <= 0) return "now";
  const mins = Math.max(1, Math.ceil(diff / 60_000));
  if (mins >= 24 * 60) {
    const days = Math.floor(mins / (24 * 60));
    const hrs = Math.floor((mins % (24 * 60)) / 60);
    return hrs > 0 ? `${days}d ${hrs}h` : `${days}d`;
  }
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
  }
  return `${mins}m`;
}

function formatClock(resetAt: number, now: number): string {
  const date = new Date(resetAt);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  if (resetAt - now > 24 * 60 * 60 * 1000) {
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${hh}:${mm} ${date.getDate()} ${months[date.getMonth()]}`;
  }
  return `${hh}:${mm}`;
}

function renderBar(remainingPercent: number | null, width = 18): string {
  if (remainingPercent === null) {
    return "·".repeat(width);
  }
  const clamped = Math.max(0, Math.min(100, remainingPercent));
  const filled = Math.round((clamped / 100) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

function buildAccountView(
  account: ManagedAccount,
  activeId: string | undefined,
  reservePercent: number,
  perModelRateLimits: boolean,
  quotaTracker: QuotaTracker,
  sessionBindings: SessionBindingStore,
  now: number,
): AccountStatusView {
  const quota = quotaTracker.getEffectiveQuota(account.id, now);
  const health = isAccountHealthyForModel(account, undefined, perModelRateLimits, now);
  const effectiveResetAt = health.resetAt ?? quota.resetAt;

  let state: AccountStatusView["state"];
  if (account.expired) {
    state = "reauth";
  } else if (!health.healthy || quota.remainingPercent === 0) {
    state = "cooldown";
  } else if (
    quota.remainingPercent !== null &&
    quota.remainingPercent <= reservePercent
  ) {
    state = "reserve";
  } else if (account.id === activeId) {
    state = "active";
  } else {
    state = "ready";
  }

  return {
    index: account.index,
    id: account.id,
    label: account.email || account.label || `Account ${account.index + 1}`,
    email: account.email,
    source: account.source,
    authMode: account.authMode,
    plan: account.planType,
    state,
    remainingPercent: quota.remainingPercent,
    usedPercent: quota.usedPercent,
    isEstimated: quota.isEstimated,
    limitingWindow: quota.limitingWindow,
    resetAt: effectiveResetAt,
    requests5h: quota.usage.requests5h,
    inputTokens5h: quota.usage.inputTokens5h,
    cachedTokens5h: quota.usage.cachedTokens5h,
    outputTokens5h: quota.usage.outputTokens5h,
    cacheHitRatio5h: quota.usage.cacheHitRatio5h,
    activeSessions: sessionBindings.countByAccount(account.id, now),
  };
}

function stateBadge(view: AccountStatusView, reservePercent: number, now: number): string {
  switch (view.state) {
    case "active":
      return "● ACTIVE";
    case "ready":
      return "○ READY";
    case "reserve":
      return `◐ RESERVE (≤${reservePercent}%)`;
    case "cooldown":
      return view.resetAt && view.resetAt > now
        ? `◌ COOLDOWN (resets in ${formatEta(view.resetAt, now)})`
        : "◌ COOLDOWN";
    case "reauth":
      return "✕ REAUTH NEEDED";
  }
}

export function buildPoolStatusSnapshot(
  accountManager: AccountManager,
  quotaTracker: QuotaTracker,
  sessionBindings: SessionBindingStore,
  now = Date.now(),
): PoolStatusSnapshot {
  const cfg = accountManager.getConfig();
  const active = accountManager.getActiveAccount();
  const all = accountManager.getAllAccounts();

  const accounts = all.map((acc) =>
    buildAccountView(
      acc,
      active?.id,
      cfg.reserveQuotaPercent,
      cfg.perModelRateLimits,
      quotaTracker,
      sessionBindings,
      now,
    ),
  );

  let readyCount = 0;
  let reserveCount = 0;
  let cooldownCount = 0;
  let reauthCount = 0;

  for (const view of accounts) {
    if (view.state === "active" || view.state === "ready") readyCount++;
    else if (view.state === "reserve") reserveCount++;
    else if (view.state === "cooldown") cooldownCount++;
    else if (view.state === "reauth") reauthCount++;
  }

  const agg = quotaTracker.getAggregateCacheStats(now);

  const lines: string[] = [];
  lines.push("ChatGPT Multi-Account Pool");
  lines.push(
    `Strategy: ${cfg.accountSelectionStrategy} · ${cfg.reserveQuotaPercent}% reserve`,
  );

  if (accounts.length === 0) {
    lines.push("");
    lines.push("No ChatGPT accounts connected yet.");
    lines.push("Run `/connect` → OpenAI → Sign in with ChatGPT to add accounts.");
    return {
      strategy: cfg.accountSelectionStrategy,
      reserveQuotaPercent: cfg.reserveQuotaPercent,
      totalAccounts: 0,
      readyCount: 0,
      reserveCount: 0,
      cooldownCount: 0,
      reauthCount: 0,
      aggregateCacheHitRatio7d: agg.cacheHitRatio7d,
      aggregateRequests7d: agg.requests7d,
      accounts: [],
      formatted: lines.join("\n"),
    };
  }

  const summaryParts = [`${readyCount}/${accounts.length} ready`];
  if (reserveCount > 0) summaryParts.push(`${reserveCount} reserve`);
  if (cooldownCount > 0) summaryParts.push(`${cooldownCount} cooling down`);
  if (reauthCount > 0) summaryParts.push(`${reauthCount} reauth`);
  if (agg.cacheHitRatio7d !== null) {
    summaryParts.push(`${Math.round(agg.cacheHitRatio7d * 100)}% cache hit (7d)`);
  }
  lines.push(`Pool: ${summaryParts.join(" · ")}`);
  lines.push("");

  for (const view of accounts) {
    const authLabel =
      view.authMode === "chatgpt-token-sharing"
        ? "Sign in with ChatGPT"
        : "Codex Legacy";
    const sourceLabel = view.source === "opencode-native" ? "OpenCode" : "Plugin";
    const planPart = view.plan ? ` · ${view.plan}` : "";
    lines.push(
      `${view.index + 1}. ${stateBadge(view, cfg.reserveQuotaPercent, now)}  ${view.label}`,
    );
    lines.push(`   ${authLabel} · ${sourceLabel}${planPart}`);

    if (view.remainingPercent !== null) {
      const est = view.isEstimated ? " ~est" : "";
      const resetText =
        view.resetAt && view.resetAt > now
          ? ` · resets ${formatClock(view.resetAt, now)}`
          : "";
      lines.push(
        `   Quota  ${renderBar(view.remainingPercent)} ${view.remainingPercent.toFixed(0)}% left${est}${resetText}`,
      );
    } else {
      lines.push(`   Quota  ${renderBar(null)} unknown (tracks on response/limit)`);
    }

    const usageParts = [`${view.requests5h} reqs (5h)`];
    if (view.cacheHitRatio5h !== null) {
      usageParts.push(
        `${Math.round(view.cacheHitRatio5h * 100)}% cache hit (${formatTokens(view.cachedTokens5h)}/${formatTokens(view.inputTokens5h)} in)`,
      );
    } else if (view.inputTokens5h > 0) {
      usageParts.push(`${formatTokens(view.inputTokens5h)} in`);
    }
    if (view.outputTokens5h > 0) {
      usageParts.push(`${formatTokens(view.outputTokens5h)} out`);
    }
    if (view.activeSessions > 0) {
      usageParts.push(
        `${view.activeSessions} session${view.activeSessions === 1 ? "" : "s"}`,
      );
    }
    lines.push(`   Usage  ${usageParts.join(" · ")}`);
    lines.push("");
  }

  lines.push("Commands: /connect · /chatgpt-switch · /chatgpt-strategy");

  return {
    strategy: cfg.accountSelectionStrategy,
    reserveQuotaPercent: cfg.reserveQuotaPercent,
    totalAccounts: accounts.length,
    readyCount,
    reserveCount,
    cooldownCount,
    reauthCount,
    aggregateCacheHitRatio7d: agg.cacheHitRatio7d,
    aggregateRequests7d: agg.requests7d,
    accounts,
    formatted: lines.join("\n"),
  };
}
