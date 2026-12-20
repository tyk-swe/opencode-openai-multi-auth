import type { AccountManager, ManagedAccount } from "../accounts/index.js";
import { isAccountHealthyForModel } from "../accounts/selector.js";
import { formatStateBadge, formatTokens } from "../format.js";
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
  requests7d: number;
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

function formatClock(resetAt: number, now: number): string {
  const d = new Date(resetAt);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (resetAt - now <= 24 * 60 * 60 * 1000) return hhmm;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${hhmm} ${d.getDate()} ${months[d.getMonth()]}`;
}

function renderBar(remainingPercent: number | null, width = 18): string {
  if (remainingPercent === null) return "·".repeat(width);
  const filled = Math.round((Math.max(0, Math.min(100, remainingPercent)) / 100) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

function buildView(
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
  const state: AccountStatusView["state"] = account.expired
    ? "reauth"
    : !health.healthy || quota.remainingPercent === 0
      ? "cooldown"
      : quota.remainingPercent !== null && quota.remainingPercent <= reservePercent
        ? "reserve"
        : account.id === activeId
          ? "active"
          : "ready";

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
    resetAt: health.resetAt ?? quota.resetAt,
    requests5h: quota.usage.requests5h,
    requests7d: quota.usage.requests7d,
    inputTokens5h: quota.usage.inputTokens5h,
    cachedTokens5h: quota.usage.cachedTokens5h,
    outputTokens5h: quota.usage.outputTokens5h,
    cacheHitRatio5h: quota.usage.cacheHitRatio5h,
    activeSessions: sessionBindings.countByAccount(account.id, now),
  };
}

export function buildPoolStatusSnapshot(
  accountManager: AccountManager,
  quotaTracker: QuotaTracker,
  sessionBindings: SessionBindingStore,
  now = Date.now(),
): PoolStatusSnapshot {
  const cfg = accountManager.getConfig();
  const activeId = accountManager.getActiveAccount()?.id;
  const accounts = accountManager
    .getAllAccounts()
    .map((acc) => buildView(acc, activeId, cfg.reserveQuotaPercent, cfg.perModelRateLimits, quotaTracker, sessionBindings, now));

  const readyCount = accounts.filter((a) => a.state === "active" || a.state === "ready").length;
  const reserveCount = accounts.filter((a) => a.state === "reserve").length;
  const cooldownCount = accounts.filter((a) => a.state === "cooldown").length;
  const reauthCount = accounts.filter((a) => a.state === "reauth").length;
  const agg = quotaTracker.getAggregateCacheStats(now);

  const lines = [
    "ChatGPT Multi-Account Pool",
    `Strategy: ${cfg.accountSelectionStrategy} · ${cfg.reserveQuotaPercent}% reserve`,
  ];

  if (accounts.length === 0) {
    lines.push("", "No ChatGPT accounts connected yet.", "Run `/connect` → OpenAI → Sign in with ChatGPT to add accounts.");
  } else {
    const summary = [`${readyCount}/${accounts.length} ready`, `${agg.requests7d} request${agg.requests7d === 1 ? "" : "s"} (7d)`];
    if (reserveCount > 0) summary.push(`${reserveCount} reserve`);
    if (cooldownCount > 0) summary.push(`${cooldownCount} cooling down`);
    if (reauthCount > 0) summary.push(`${reauthCount} reauth`);
    if (agg.cacheHitRatio7d !== null) summary.push(`${Math.round(agg.cacheHitRatio7d * 100)}% cache hit (7d)`);
    lines.push(`Pool: ${summary.join(" · ")}`, "");

    for (const v of accounts) {
      const auth = v.authMode === "chatgpt-token-sharing" ? "Sign in with ChatGPT" : "Codex Legacy";
      const src = v.source === "opencode-native" ? "OpenCode" : "Plugin";
      lines.push(`${v.index + 1}. ${formatStateBadge(v.state, { reservePercent: cfg.reserveQuotaPercent, resetAt: v.resetAt, now })}  ${v.label}`);
      lines.push(`   ${auth} · ${src}${v.plan ? ` · ${v.plan}` : ""}`);

      if (v.remainingPercent !== null) {
        const reset = v.resetAt && v.resetAt > now ? ` · resets ${formatClock(v.resetAt, now)}` : "";
        lines.push(`   Quota  ${renderBar(v.remainingPercent)} ${v.remainingPercent.toFixed(0)}% left${v.isEstimated ? " ~est" : ""}${reset}`);
      } else {
        lines.push(`   Quota  ${renderBar(null)} unknown (tracks on response/limit)`);
      }

      const usage = [`${v.requests5h} req${v.requests5h === 1 ? "" : "s"} (5h) · ${v.requests7d} (7d)`];
      if (v.cacheHitRatio5h !== null) {
        usage.push(`${Math.round(v.cacheHitRatio5h * 100)}% cache hit (${formatTokens(v.cachedTokens5h)}/${formatTokens(v.inputTokens5h)} in)`);
      } else if (v.inputTokens5h > 0) {
        usage.push(`${formatTokens(v.inputTokens5h)} in`);
      }
      if (v.outputTokens5h > 0) usage.push(`${formatTokens(v.outputTokens5h)} out`);
      if (v.activeSessions > 0) usage.push(`${v.activeSessions} session${v.activeSessions === 1 ? "" : "s"}`);
      lines.push(`   Usage  ${usage.join(" · ")}`, "");
    }
    lines.push("Switch or add an account in /connect → OpenAI.");
  }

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
