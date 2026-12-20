/**
 * Quota & usage telemetry tracker.
 *
 * Parses Codex (`x-codex-*`), standard OpenAI (`x-ratelimit-*`), and forward-compatible
 * (`x-chatgpt-quota-*`) headers, tracks rolling 5h/7d token usage & prompt-cache hit ratios,
 * calibrates opaque token-sharing ceilings on exhaustion, and persists snapshots atomically.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { FIVE_HOURS_MS, SEVEN_DAYS_MS } from "../constants.js";
import { writeJsonSecure } from "../secure-file.js";
import type { TokenUsageSample } from "../types.js";

export type WindowSource = "header" | "api" | "calibrated";

export interface QuotaWindow {
  usedPercent: number;
  remainingPercent: number;
  windowMinutes: number;
  resetAt: number;
  source: WindowSource;
}

export interface RateLimitCounter {
  limit: number;
  remaining: number;
  remainingPercent: number;
  resetAt: number;
}

export interface UsageEvent {
  ts: number;
  input: number;
  cached: number;
  output: number;
  reasoning: number;
}

export interface RollingUsageSummary {
  requests5h: number;
  inputTokens5h: number;
  cachedTokens5h: number;
  outputTokens5h: number;
  reasoningTokens5h: number;
  weightedTokens5h: number;
  requests7d: number;
  inputTokens7d: number;
  cachedTokens7d: number;
  outputTokens7d: number;
  reasoningTokens7d: number;
  weightedTokens7d: number;
  cacheHitRatio5h: number | null;
  cacheHitRatio7d: number | null;
}

export interface QuotaSnapshot {
  accountKey: string;
  email?: string;
  plan?: string;
  backendPlan?: string;
  updatedAt: number;
  primary: QuotaWindow | null;
  secondary: QuotaWindow | null;
  rateLimitTokens: RateLimitCounter | null;
  rateLimitRequests: RateLimitCounter | null;
  credits: { hasCredits: boolean; unlimited: boolean; balance: string } | null;
  events: UsageEvent[];
  calibrated5hLimit?: number;
  lastExhaustedAt?: number;
  usageProbeBlockedUntil?: number;
  usageProbeLastAttemptAt?: number;
}

export interface EffectiveQuota {
  remainingPercent: number | null;
  usedPercent: number | null;
  isEstimated: boolean;
  limitingWindow: "primary" | "secondary" | "tokens" | "requests" | "calibrated" | null;
  resetAt: number | null;
  isStale: boolean;
  usage: RollingUsageSummary;
}

type HeaderBag = Headers | Record<string, string | string[] | undefined>;

const STALENESS_TTL_MS = 15 * 60_000;
const RETENTION_MS = SEVEN_DAYS_MS;
const MAX_EVENTS = 1_500;
const CALIBRATION_MIN_WEIGHTED = 50_000;
const PROBE_MIN_INTERVAL_MS = 60_000;
const PROBE_CIRCUIT_BREAKER_MS = 6 * 60 * 60_000;
const PROBE_TIMEOUT_MS = 8_000;
const SAVE_DEBOUNCE_MS = 250;
const WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const DURATION_UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export function getDefaultQuotaCachePath(): string {
  const dir = process.env.OPENCODE_OPENAI_CACHE_DIR || join(homedir(), ".config", "opencode", "cache");
  return join(dir, "chatgpt-quota-snapshots.json");
}

export function computeWeightedTokens(s: { input: number; cached: number; output: number }): number {
  return Math.round(Math.max(0, s.input - s.cached) + s.cached * 0.1 + s.output * 4);
}

export function parseOpenAIDurationMs(raw: string | undefined): number | null {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);

  let total = 0;
  let matched = false;
  for (const m of trimmed.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s|d)/g)) {
    matched = true;
    total += Number(m[1]) * DURATION_UNITS[m[2]];
  }
  return matched && Number.isFinite(total) ? Math.round(total) : null;
}

export function parseRetryAfterMs(raw: string | undefined, now = Date.now()): number | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const dateMs = Date.parse(trimmed);
  return Number.isNaN(dateMs) ? parseOpenAIDurationMs(trimmed) : Math.max(0, dateMs - now);
}

const clampPct = (v: number): number => Math.max(0, Math.min(100, Math.round(v * 100) / 100));
const toMs = (v: number | null): number =>
  v === null || !Number.isFinite(v) || v <= 0 ? 0 : Math.round(v < 1_000_000_000_000 ? v * 1000 : v);
const isActive = (resetAt: number, now: number): boolean => resetAt <= 0 || resetAt > now;

const header = (bag: HeaderBag, name: string): string | undefined => {
  if (bag instanceof Headers) return bag.get(name) ?? undefined;
  const val = bag[name] ?? bag[name.toLowerCase()];
  return Array.isArray(val) ? val[0] : val;
};

const num = (val: string | undefined): number | null => {
  if (!val?.trim()) return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
};

const bool = (val: string | undefined): boolean | null =>
  val?.trim() ? val === "true" || val === "1" : null;

function parseCodexWindow(
  headers: HeaderBag,
  prefix: "primary" | "secondary",
  existing: QuotaWindow | null,
  defaultMinutes: number,
): QuotaWindow | null {
  const used = num(header(headers, `x-codex-${prefix}-used-percent`));
  const win = num(header(headers, `x-codex-${prefix}-window-minutes`));
  const reset = toMs(num(header(headers, `x-codex-${prefix}-reset-at`)));
  if (used === null && win === null && reset <= 0) return null;
  const usedPercent = clampPct(used ?? existing?.usedPercent ?? 0);
  return {
    usedPercent,
    remainingPercent: clampPct(100 - usedPercent),
    windowMinutes: Math.max(0, win ?? existing?.windowMinutes ?? defaultMinutes),
    resetAt: reset || existing?.resetAt || 0,
    source: "header",
  };
}

function parseRateLimitCounter(
  headers: HeaderBag,
  kind: "tokens" | "requests",
  now: number,
  existing: RateLimitCounter | null,
): RateLimitCounter | null {
  const limit = num(header(headers, `x-ratelimit-limit-${kind}`));
  const remaining = num(header(headers, `x-ratelimit-remaining-${kind}`));
  if (limit === null || limit <= 0 || remaining === null) return null;
  const resetMs = parseOpenAIDurationMs(header(headers, `x-ratelimit-reset-${kind}`));
  return {
    limit,
    remaining: Math.max(0, remaining),
    remainingPercent: clampPct((remaining / limit) * 100),
    resetAt: resetMs !== null ? now + resetMs : existing?.resetAt ?? 0,
  };
}

function emptySummary(): RollingUsageSummary {
  return {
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
  };
}

function summarizeEvents(events: UsageEvent[], now: number): RollingUsageSummary {
  const cutoff5h = now - FIVE_HOURS_MS;
  const cutoff7d = now - RETENTION_MS;
  const s = emptySummary();
  for (const e of events) {
    if (e.ts < cutoff7d) continue;
    const w = computeWeightedTokens(e);
    s.requests7d++;
    s.inputTokens7d += e.input;
    s.cachedTokens7d += e.cached;
    s.outputTokens7d += e.output;
    s.reasoningTokens7d += e.reasoning;
    s.weightedTokens7d += w;
    if (e.ts >= cutoff5h) {
      s.requests5h++;
      s.inputTokens5h += e.input;
      s.cachedTokens5h += e.cached;
      s.outputTokens5h += e.output;
      s.reasoningTokens5h += e.reasoning;
      s.weightedTokens5h += w;
    }
  }
  s.cacheHitRatio5h = s.inputTokens5h > 0 ? Math.min(1, s.cachedTokens5h / s.inputTokens5h) : null;
  s.cacheHitRatio7d = s.inputTokens7d > 0 ? Math.min(1, s.cachedTokens7d / s.inputTokens7d) : null;
  return s;
}

function readSnapshotEntries(path: string): Array<[string, QuotaSnapshot]> {
  if (!existsSync(path)) return [];
  const raw = JSON.parse(readFileSync(path, "utf-8"));
  if (Array.isArray(raw)) return raw;
  return raw?.snapshots && typeof raw.snapshots === "object"
    ? Object.entries(raw.snapshots as Record<string, QuotaSnapshot>)
    : [];
}

export class QuotaTracker {
  private snapshots = new Map<string, QuotaSnapshot>();
  private initialized = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;

  constructor(private readonly filePath?: string) {}

  private resolvePath(): string {
    return this.filePath ?? getDefaultQuotaCachePath();
  }

  ensureLoaded(): void {
    if (this.initialized) return;
    this.initialized = true;
    try {
      const now = Date.now();
      for (const [key, snap] of readSnapshotEntries(this.resolvePath())) {
        if (!snap || typeof snap !== "object" || now - (snap.updatedAt || 0) > RETENTION_MS) continue;
        this.snapshots.set(key, {
          ...snap,
          accountKey: snap.accountKey || key,
          events: Array.isArray(snap.events) ? snap.events.filter((e) => now - e.ts <= RETENTION_MS) : [],
        });
      }
    } catch {
      // Ignore corrupt cache file.
    }
  }

  private getOrCreate(accountKey: string, meta?: { email?: string; plan?: string }): QuotaSnapshot {
    this.ensureLoaded();
    let snap = this.snapshots.get(accountKey);
    if (!snap) {
      snap = {
        accountKey,
        email: meta?.email,
        plan: meta?.plan,
        updatedAt: Date.now(),
        primary: null,
        secondary: null,
        rateLimitTokens: null,
        rateLimitRequests: null,
        credits: null,
        events: [],
      };
      this.snapshots.set(accountKey, snap);
    } else {
      if (meta?.email) snap.email = meta.email;
      if (meta?.plan) snap.plan = meta.plan;
    }
    return snap;
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushSync();
    }, SAVE_DEBOUNCE_MS);
    this.saveTimer.unref?.();
  }

  flushSync(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.dirty) return;
    this.dirty = false;

    const target = this.resolvePath();
    try {
      const now = Date.now();
      const merged = new Map<string, QuotaSnapshot>();
      try {
        for (const [k, v] of readSnapshotEntries(target)) {
          if (v && now - (v.updatedAt || 0) <= RETENTION_MS) merged.set(k, v);
        }
      } catch {
        // Ignore unreadable disk cache.
      }
      for (const [key, mem] of this.snapshots) {
        if (now - mem.updatedAt > RETENTION_MS) continue;
        const disk = merged.get(key);
        if (!disk || mem.updatedAt >= disk.updatedAt) merged.set(key, mem);
      }
      this.snapshots = merged;
      writeJsonSecure(target, { version: 2, updatedAt: now, snapshots: Object.fromEntries(merged) });
    } catch {
      // Best-effort cache write.
    }
  }

  async flush(): Promise<void> {
    this.flushSync();
  }

  updateFromHeaders(
    accountKey: string,
    headers: HeaderBag,
    meta?: { email?: string; plan?: string },
    now = Date.now(),
  ): boolean {
    const snap = this.getOrCreate(accountKey, meta);
    let updated = false;

    const primary = parseCodexWindow(headers, "primary", snap.primary, 300);
    if (primary) {
      snap.primary = primary;
      updated = true;
    }
    const secondary = parseCodexWindow(headers, "secondary", snap.secondary, 10_080);
    if (secondary) {
      snap.secondary = secondary;
      updated = true;
    }

    const cgUsed = num(header(headers, "x-chatgpt-quota-used-percent"));
    const cgRem = num(header(headers, "x-chatgpt-quota-remaining-percent"));
    if (cgUsed !== null || cgRem !== null) {
      const usedPercent = clampPct(cgUsed ?? 100 - (cgRem ?? 100));
      snap.primary = {
        usedPercent,
        remainingPercent: clampPct(100 - usedPercent),
        windowMinutes: snap.primary?.windowMinutes ?? 300,
        resetAt: toMs(num(header(headers, "x-chatgpt-quota-reset-at"))) || snap.primary?.resetAt || 0,
        source: "header",
      };
      updated = true;
    }

    const tok = parseRateLimitCounter(headers, "tokens", now, snap.rateLimitTokens);
    if (tok) {
      snap.rateLimitTokens = tok;
      updated = true;
    }
    const req = parseRateLimitCounter(headers, "requests", now, snap.rateLimitRequests);
    if (req) {
      snap.rateLimitRequests = req;
      updated = true;
    }

    const hasCredits = bool(header(headers, "x-codex-credits-has-credits"));
    const unlimited = bool(header(headers, "x-codex-credits-unlimited"));
    const balance = header(headers, "x-codex-credits-balance");
    if (hasCredits !== null || unlimited !== null || balance !== undefined) {
      snap.credits = {
        hasCredits: hasCredits ?? snap.credits?.hasCredits ?? false,
        unlimited: unlimited ?? snap.credits?.unlimited ?? false,
        balance: balance ?? snap.credits?.balance ?? "0",
      };
      updated = true;
    }

    if (updated) {
      snap.updatedAt = now;
      this.scheduleSave();
    }
    return updated;
  }

  recordTokenUsage(
    accountKey: string,
    sample: TokenUsageSample,
    meta?: { email?: string; plan?: string },
    now = Date.now(),
  ): void {
    const snap = this.getOrCreate(accountKey, meta);
    snap.events.push({
      ts: now,
      input: Math.max(0, Math.round(sample.inputTokens)),
      cached: Math.max(0, Math.round(sample.cachedTokens)),
      output: Math.max(0, Math.round(sample.outputTokens)),
      reasoning: Math.max(0, Math.round(sample.reasoningTokens)),
    });
    if (snap.events.length > MAX_EVENTS) snap.events = snap.events.slice(-MAX_EVENTS);
    const cutoff = now - RETENTION_MS;
    if (snap.events[0]?.ts < cutoff) snap.events = snap.events.filter((e) => e.ts >= cutoff);
    snap.updatedAt = now;
    this.scheduleSave();
  }

  recordQuotaExhaustion(
    accountKey: string,
    options: { resetAt?: number; retryAfterMs?: number; now?: number; calibrate?: boolean } = {},
  ): void {
    const now = options.now ?? Date.now();
    const snap = this.getOrCreate(accountKey);
    const resetAt =
      options.resetAt && options.resetAt > now
        ? options.resetAt
        : now + (options.retryAfterMs && options.retryAfterMs > 0 ? options.retryAfterMs : 15 * 60_000);

    const { weightedTokens5h } = summarizeEvents(snap.events, now);
    if (options.calibrate !== false && weightedTokens5h >= CALIBRATION_MIN_WEIGHTED) {
      snap.calibrated5hLimit = snap.calibrated5hLimit
        ? Math.round(snap.calibrated5hLimit * 0.4 + weightedTokens5h * 0.6)
        : weightedTokens5h;
    }
    snap.primary = {
      usedPercent: 100,
      remainingPercent: 0,
      windowMinutes: snap.primary?.windowMinutes ?? 300,
      resetAt,
      source: snap.primary?.source ?? "api",
    };
    snap.lastExhaustedAt = now;
    snap.updatedAt = now;
    this.scheduleSave();
  }

  clearCooldown(accountKey: string, now = Date.now()): void {
    const snap = this.snapshots.get(accountKey);
    if (!snap) return;
    if (snap.primary?.remainingPercent === 0) snap.primary = null;
    if (snap.secondary?.remainingPercent === 0) snap.secondary = null;
    snap.calibrated5hLimit = undefined;
    snap.rateLimitTokens = null;
    snap.rateLimitRequests = null;
    snap.updatedAt = now;
    this.scheduleSave();
  }

  getSnapshot(accountKey: string): QuotaSnapshot | undefined {
    this.ensureLoaded();
    return this.snapshots.get(accountKey);
  }

  getEffectiveQuota(accountKey: string, now = Date.now()): EffectiveQuota {
    this.ensureLoaded();
    const snap = this.snapshots.get(accountKey);
    if (!snap) {
      return {
        remainingPercent: null,
        usedPercent: null,
        isEstimated: false,
        limitingWindow: null,
        resetAt: null,
        isStale: false,
        usage: emptySummary(),
      };
    }

    const usage = summarizeEvents(snap.events, now);
    const candidates: Array<{
      remainingPercent: number;
      resetAt: number | null;
      window: EffectiveQuota["limitingWindow"];
      estimated: boolean;
    }> = [];

    const pushWin = (w: QuotaWindow | null, window: "primary" | "secondary") => {
      if (w && isActive(w.resetAt, now) && (w.resetAt > 0 || now - snap.updatedAt <= STALENESS_TTL_MS)) {
        candidates.push({
          remainingPercent: clampPct(w.remainingPercent),
          resetAt: w.resetAt > 0 ? w.resetAt : null,
          window,
          estimated: w.source === "calibrated",
        });
      }
    };
    const pushCounter = (c: RateLimitCounter | null, window: "tokens" | "requests") => {
      if (c && isActive(c.resetAt, now) && (c.resetAt > 0 || now - snap.updatedAt <= STALENESS_TTL_MS)) {
        candidates.push({
          remainingPercent: clampPct(c.remainingPercent),
          resetAt: c.resetAt > 0 ? c.resetAt : null,
          window,
          estimated: false,
        });
      }
    };

    pushWin(snap.primary, "primary");
    pushWin(snap.secondary, "secondary");
    pushCounter(snap.rateLimitTokens, "tokens");
    pushCounter(snap.rateLimitRequests, "requests");

    if (!candidates.some((c) => !c.estimated) && snap.calibrated5hLimit && snap.calibrated5hLimit > 0) {
      const estUsed = Math.min(100, (usage.weightedTokens5h / snap.calibrated5hLimit) * 100);
      candidates.push({
        remainingPercent: clampPct(100 - estUsed),
        resetAt: null,
        window: "calibrated",
        estimated: true,
      });
    }

    const isStale = now - snap.updatedAt > STALENESS_TTL_MS;
    if (candidates.length === 0) {
      return { remainingPercent: null, usedPercent: null, isEstimated: false, limitingWindow: null, resetAt: null, isStale, usage };
    }

    candidates.sort((a, b) => a.remainingPercent - b.remainingPercent);
    const tightest = candidates[0];
    return {
      remainingPercent: tightest.remainingPercent,
      usedPercent: clampPct(100 - tightest.remainingPercent),
      isEstimated: tightest.estimated,
      limitingWindow: tightest.window,
      resetAt: tightest.resetAt,
      isStale,
      usage,
    };
  }

  getAggregateCacheStats(now = Date.now()) {
    this.ensureLoaded();
    let requests7d = 0;
    let inputTokens7d = 0;
    let cachedTokens7d = 0;
    let outputTokens7d = 0;
    for (const snap of this.snapshots.values()) {
      const s = summarizeEvents(snap.events, now);
      requests7d += s.requests7d;
      inputTokens7d += s.inputTokens7d;
      cachedTokens7d += s.cachedTokens7d;
      outputTokens7d += s.outputTokens7d;
    }
    return {
      requests7d,
      inputTokens7d,
      cachedTokens7d,
      outputTokens7d,
      cacheHitRatio7d: inputTokens7d > 0 ? Math.min(1, cachedTokens7d / inputTokens7d) : null,
    };
  }

  async fetchLegacyUsageIfSupported(
    accountKey: string,
    authMode: "chatgpt-token-sharing" | "codex-legacy",
    accessToken: string,
    accountId?: string,
    now = Date.now(),
  ): Promise<boolean> {
    if (authMode !== "codex-legacy" || !accessToken || !accountId) return false;
    const snap = this.getOrCreate(accountKey);
    if (snap.usageProbeBlockedUntil && now < snap.usageProbeBlockedUntil) return false;
    if (snap.usageProbeLastAttemptAt && now - snap.usageProbeLastAttemptAt < PROBE_MIN_INTERVAL_MS) return false;

    snap.usageProbeLastAttemptAt = now;
    try {
      const res = await fetch(WHAM_USAGE_URL, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "chatgpt-account-id": accountId,
          Accept: "application/json",
          Origin: "https://chatgpt.com",
        },
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });

      if (res.status === 401 || res.status === 403 || res.status === 404) {
        snap.usageProbeBlockedUntil = now + PROBE_CIRCUIT_BREAKER_MS;
        snap.updatedAt = now;
        this.scheduleSave();
        return false;
      }
      if (!res.ok) return false;

      const json = (await res.json()) as {
        plan_type?: string;
        rate_limit?: {
          primary_window?: { used_percent: number; limit_window_seconds: number; reset_at: number };
          secondary_window?: { used_percent: number; limit_window_seconds: number; reset_at: number };
        };
        credits?: { has_credits: boolean; unlimited: boolean; balance: string };
      };
      if (json.plan_type) snap.backendPlan = json.plan_type;
      const mapWin = (w: { used_percent: number; limit_window_seconds: number; reset_at: number }): QuotaWindow => {
        const usedPercent = clampPct(w.used_percent);
        return {
          usedPercent,
          remainingPercent: clampPct(100 - usedPercent),
          windowMinutes: Math.max(0, Math.round(w.limit_window_seconds / 60)),
          resetAt: toMs(w.reset_at),
          source: "api",
        };
      };
      if (json.rate_limit?.primary_window) snap.primary = mapWin(json.rate_limit.primary_window);
      if (json.rate_limit?.secondary_window) snap.secondary = mapWin(json.rate_limit.secondary_window);
      if (json.credits) {
        snap.credits = {
          hasCredits: json.credits.has_credits,
          unlimited: json.credits.unlimited,
          balance: json.credits.balance,
        };
      }
      snap.updatedAt = now;
      this.scheduleSave();
      return true;
    } catch {
      return false;
    }
  }

  dispose(): void {
    this.flushSync();
  }
}

export const quotaTracker = new QuotaTracker();
