/**
 * Quota & Usage Telemetry Tracker.
 *
 * Supports:
 * - Codex `x-codex-*` rate-limit headers (primary/secondary windows & credits)
 * - Standard OpenAI `x-ratelimit-*-tokens` & `x-ratelimit-*-requests` headers
 *   (including duration strings such as `1m30s`, `250ms`, `5h12m`)
 * - Forward-compatible `x-chatgpt-quota-*` headers
 * - Passive rolling 5h & 7d local token accounting + prompt-cache hit ratio
 * - Adaptive 5h ceiling calibration when opaque token-sharing accounts hit
 *   `subscription_sharing_usage_limit_exceeded`
 * - Circuit-broken legacy usage probing (never spams blocked 401/403/404 endpoints)
 * - Debounced atomic multi-process-merging persistence
 */

import { promises as fs, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
  credits: {
    hasCredits: boolean;
    unlimited: boolean;
    balance: string;
  } | null;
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

const STALENESS_TTL_MS = 15 * 60 * 1000;
const SNAPSHOT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_EVENTS_PER_ACCOUNT = 1_500;
const CALIBRATION_MIN_WEIGHTED_TOKENS = 50_000;
const PROBE_MIN_INTERVAL_MS = 60_000;
const PROBE_CIRCUIT_BREAKER_MS = 6 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 8_000;
const DEFAULT_SAVE_DEBOUNCE_MS = 250;

const WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const SNAPSHOTS_FILE = "chatgpt-quota-snapshots.json";

export function getDefaultQuotaCachePath(): string {
  const dir =
    process.env.OPENCODE_OPENAI_CACHE_DIR ||
    join(homedir(), ".config", "opencode", "cache");
  return join(dir, SNAPSHOTS_FILE);
}

/**
 * Compute weighted token cost emphasizing uncached input & output tokens while
 * discounting cached input tokens (mirrors typical subscription quota billing).
 */
export function computeWeightedTokens(sample: {
  input: number;
  cached: number;
  output: number;
}): number {
  const uncachedInput = Math.max(0, sample.input - sample.cached);
  return Math.round(uncachedInput + sample.cached * 0.1 + sample.output * 4);
}

/**
 * Parse OpenAI duration strings such as `"1m30s"`, `"250ms"`, `"5h12m"`, `"6s"`, `"12.5s"`.
 * Returns milliseconds or `null` if unparseable.
 */
export function parseOpenAIDurationMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;

  // Pure numeric value (seconds).
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.round(secs * 1000) : null;
  }

  let totalMs = 0;
  let matched = false;
  const regex = /(\d+(?:\.\d+)?)(ms|h|m|s|d)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(trimmed)) !== null) {
    matched = true;
    const val = Number(m[1]);
    if (!Number.isFinite(val)) continue;
    switch (m[2]) {
      case "ms":
        totalMs += val;
        break;
      case "s":
        totalMs += val * 1000;
        break;
      case "m":
        totalMs += val * 60_000;
        break;
      case "h":
        totalMs += val * 3_600_000;
        break;
      case "d":
        totalMs += val * 86_400_000;
        break;
    }
  }

  return matched ? Math.round(totalMs) : null;
}

/**
 * Parse a `Retry-After` header (either seconds or HTTP date) into milliseconds from `now`.
 */
export function parseRetryAfterMs(
  raw: string | undefined,
  now = Date.now(),
): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.round(secs * 1000) : null;
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - now);
  }

  return parseOpenAIDurationMs(trimmed);
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 100) / 100));
}

function toMsTimestamp(value: number | null): number {
  if (value === null || !Number.isFinite(value) || value <= 0) return 0;
  return value < 2_000_000_000 ? Math.round(value * 1000) : Math.round(value);
}

function emptyUsageSummary(): RollingUsageSummary {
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
  const cutoff7d = now - SEVEN_DAYS_MS;
  const s = emptyUsageSummary();

  for (const e of events) {
    if (e.ts < cutoff7d) continue;
    const weighted = computeWeightedTokens(e);
    s.requests7d++;
    s.inputTokens7d += e.input;
    s.cachedTokens7d += e.cached;
    s.outputTokens7d += e.output;
    s.reasoningTokens7d += e.reasoning;
    s.weightedTokens7d += weighted;

    if (e.ts >= cutoff5h) {
      s.requests5h++;
      s.inputTokens5h += e.input;
      s.cachedTokens5h += e.cached;
      s.outputTokens5h += e.output;
      s.reasoningTokens5h += e.reasoning;
      s.weightedTokens5h += weighted;
    }
  }

  s.cacheHitRatio5h =
    s.inputTokens5h > 0
      ? Math.min(1, s.cachedTokens5h / s.inputTokens5h)
      : null;
  s.cacheHitRatio7d =
    s.inputTokens7d > 0
      ? Math.min(1, s.cachedTokens7d / s.inputTokens7d)
      : null;

  return s;
}

function getHeaderValue(
  headers: Headers | Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const lower = name.toLowerCase();
  const val = headers[name] ?? headers[lower];
  if (Array.isArray(val)) return val[0];
  return val;
}

function parseNumber(val: string | undefined): number | null {
  if (val === undefined || val.trim() === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function parseBool(val: string | undefined): boolean | null {
  if (val === undefined || val.trim() === "") return null;
  return val === "true" || val === "1";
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
    const target = this.resolvePath();
    if (!existsSync(target)) return;

    try {
      const raw = JSON.parse(readFileSync(target, "utf-8"));
      const entries: Array<[string, QuotaSnapshot]> = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object" && raw.snapshots && typeof raw.snapshots === "object"
          ? Object.entries(raw.snapshots as Record<string, QuotaSnapshot>)
          : [];

      const now = Date.now();
      for (const [key, snap] of entries) {
        if (!snap || typeof snap !== "object") continue;
        if (now - (snap.updatedAt || 0) > SNAPSHOT_RETENTION_MS) continue;
        this.snapshots.set(key, {
          ...snap,
          accountKey: snap.accountKey || key,
          events: Array.isArray(snap.events)
            ? snap.events.filter((e) => now - e.ts <= SNAPSHOT_RETENTION_MS)
            : [],
        });
      }
    } catch {
      // Ignore corrupt cache file; start clean.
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
    }, DEFAULT_SAVE_DEBOUNCE_MS);
    this.saveTimer.unref?.();
  }

  /** Synchronously flush pending snapshot updates, merging fresher entries from disk. */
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

      if (existsSync(target)) {
        try {
          const diskRaw = JSON.parse(readFileSync(target, "utf-8"));
          const entries: Array<[string, QuotaSnapshot]> = Array.isArray(diskRaw)
            ? diskRaw
            : diskRaw?.snapshots && typeof diskRaw.snapshots === "object"
              ? Object.entries(diskRaw.snapshots as Record<string, QuotaSnapshot>)
              : [];
          for (const [k, v] of entries) {
            if (v && now - (v.updatedAt || 0) <= SNAPSHOT_RETENTION_MS) {
              merged.set(k, v);
            }
          }
        } catch {
          // Ignore unreadable disk cache.
        }
      }

      for (const [key, mem] of this.snapshots) {
        if (now - mem.updatedAt > SNAPSHOT_RETENTION_MS) continue;
        const disk = merged.get(key);
        if (!disk || mem.updatedAt >= disk.updatedAt) {
          merged.set(key, mem);
        }
      }

      this.snapshots = merged;
      writeJsonSecure(target, {
        version: 2,
        updatedAt: now,
        snapshots: Object.fromEntries(merged.entries()),
      });
    } catch {
      // Best-effort cache write.
    }
  }

  /** Async helper for tests or explicit flush points. */
  async flush(): Promise<void> {
    this.flushSync();
    // Ensure directory exists check only used in fs import if needed.
    void fs;
    void dirname;
  }

  /**
   * Parse rate-limit / quota headers from any OpenAI / Codex response.
   */
  updateFromHeaders(
    accountKey: string,
    headers: Headers | Record<string, string | string[] | undefined>,
    meta?: { email?: string; plan?: string },
    now = Date.now(),
  ): boolean {
    const snap = this.getOrCreate(accountKey, meta);
    let updated = false;

    // 1. Codex window headers (`x-codex-primary-*`, `x-codex-secondary-*`)
    const primaryUsed = parseNumber(getHeaderValue(headers, "x-codex-primary-used-percent"));
    const primaryWindow = parseNumber(getHeaderValue(headers, "x-codex-primary-window-minutes"));
    const primaryReset = toMsTimestamp(parseNumber(getHeaderValue(headers, "x-codex-primary-reset-at")));
    if (primaryUsed !== null || primaryWindow !== null || primaryReset > 0) {
      const used = clampPercent(primaryUsed ?? snap.primary?.usedPercent ?? 0);
      snap.primary = {
        usedPercent: used,
        remainingPercent: clampPercent(100 - used),
        windowMinutes: Math.max(0, primaryWindow ?? snap.primary?.windowMinutes ?? 300),
        resetAt: primaryReset || snap.primary?.resetAt || 0,
        source: "header",
      };
      updated = true;
    }

    const secondaryUsed = parseNumber(getHeaderValue(headers, "x-codex-secondary-used-percent"));
    const secondaryWindow = parseNumber(getHeaderValue(headers, "x-codex-secondary-window-minutes"));
    const secondaryReset = toMsTimestamp(parseNumber(getHeaderValue(headers, "x-codex-secondary-reset-at")));
    if (secondaryUsed !== null || secondaryWindow !== null || secondaryReset > 0) {
      const used = clampPercent(secondaryUsed ?? snap.secondary?.usedPercent ?? 0);
      snap.secondary = {
        usedPercent: used,
        remainingPercent: clampPercent(100 - used),
        windowMinutes: Math.max(0, secondaryWindow ?? snap.secondary?.windowMinutes ?? 10080),
        resetAt: secondaryReset || snap.secondary?.resetAt || 0,
        source: "header",
      };
      updated = true;
    }

    // 2. Forward-compatible ChatGPT quota headers
    const chatgptUsed = parseNumber(getHeaderValue(headers, "x-chatgpt-quota-used-percent"));
    const chatgptRemaining = parseNumber(getHeaderValue(headers, "x-chatgpt-quota-remaining-percent"));
    const chatgptReset = toMsTimestamp(parseNumber(getHeaderValue(headers, "x-chatgpt-quota-reset-at")));
    if (chatgptUsed !== null || chatgptRemaining !== null) {
      const used = clampPercent(
        chatgptUsed !== null ? chatgptUsed : 100 - (chatgptRemaining ?? 100),
      );
      snap.primary = {
        usedPercent: used,
        remainingPercent: clampPercent(100 - used),
        windowMinutes: snap.primary?.windowMinutes ?? 300,
        resetAt: chatgptReset || snap.primary?.resetAt || 0,
        source: "header",
      };
      updated = true;
    }

    // 3. Standard OpenAI `x-ratelimit-*-tokens` headers
    const tokLimit = parseNumber(getHeaderValue(headers, "x-ratelimit-limit-tokens"));
    const tokRemaining = parseNumber(getHeaderValue(headers, "x-ratelimit-remaining-tokens"));
    const tokResetMs = parseOpenAIDurationMs(getHeaderValue(headers, "x-ratelimit-reset-tokens"));
    if (tokLimit !== null && tokLimit > 0 && tokRemaining !== null) {
      snap.rateLimitTokens = {
        limit: tokLimit,
        remaining: Math.max(0, tokRemaining),
        remainingPercent: clampPercent((tokRemaining / tokLimit) * 100),
        resetAt: tokResetMs !== null ? now + tokResetMs : snap.rateLimitTokens?.resetAt ?? 0,
      };
      updated = true;
    }

    // 4. Standard OpenAI `x-ratelimit-*-requests` headers
    const reqLimit = parseNumber(getHeaderValue(headers, "x-ratelimit-limit-requests"));
    const reqRemaining = parseNumber(getHeaderValue(headers, "x-ratelimit-remaining-requests"));
    const reqResetMs = parseOpenAIDurationMs(getHeaderValue(headers, "x-ratelimit-reset-requests"));
    if (reqLimit !== null && reqLimit > 0 && reqRemaining !== null) {
      snap.rateLimitRequests = {
        limit: reqLimit,
        remaining: Math.max(0, reqRemaining),
        remainingPercent: clampPercent((reqRemaining / reqLimit) * 100),
        resetAt: reqResetMs !== null ? now + reqResetMs : snap.rateLimitRequests?.resetAt ?? 0,
      };
      updated = true;
    }

    // 5. Codex credits headers
    const hasCredits = parseBool(getHeaderValue(headers, "x-codex-credits-has-credits"));
    const unlimited = parseBool(getHeaderValue(headers, "x-codex-credits-unlimited"));
    const balance = getHeaderValue(headers, "x-codex-credits-balance");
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

  /**
   * Record passive token usage observed from SSE or JSON response bodies.
   */
  recordTokenUsage(
    accountKey: string,
    sample: TokenUsageSample,
    meta?: { email?: string; plan?: string },
    now = Date.now(),
  ): void {
    const snap = this.getOrCreate(accountKey, meta);
    const cutoff = now - SNAPSHOT_RETENTION_MS;

    snap.events.push({
      ts: now,
      input: Math.max(0, Math.round(sample.inputTokens)),
      cached: Math.max(0, Math.round(sample.cachedTokens)),
      output: Math.max(0, Math.round(sample.outputTokens)),
      reasoning: Math.max(0, Math.round(sample.reasoningTokens)),
    });

    if (snap.events.length > MAX_EVENTS_PER_ACCOUNT) {
      snap.events = snap.events.slice(-MAX_EVENTS_PER_ACCOUNT);
    }
    if (snap.events.length > 0 && snap.events[0].ts < cutoff) {
      snap.events = snap.events.filter((e) => e.ts >= cutoff);
    }

    snap.updatedAt = now;
    this.scheduleSave();
  }

  /**
   * Record a quota exhaustion event (`429` or `subscription_sharing_usage_limit_exceeded`).
   * Calibrates the local weighted-token ceiling when sufficient rolling history exists.
   */
  recordQuotaExhaustion(
    accountKey: string,
    options: { resetAt?: number; retryAfterMs?: number; now?: number } = {},
  ): void {
    const now = options.now ?? Date.now();
    const snap = this.getOrCreate(accountKey);
    const resetAt =
      options.resetAt && options.resetAt > now
        ? options.resetAt
        : options.retryAfterMs && options.retryAfterMs > 0
          ? now + options.retryAfterMs
          : now + 15 * 60_000;

    // Learn calibrated 5h weighted ceiling from observed usage before exhaustion.
    const summary = summarizeEvents(snap.events, now);
    if (summary.weightedTokens5h >= CALIBRATION_MIN_WEIGHTED_TOKENS) {
      snap.calibrated5hLimit = snap.calibrated5hLimit
        ? Math.round(snap.calibrated5hLimit * 0.4 + summary.weightedTokens5h * 0.6)
        : summary.weightedTokens5h;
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

  /** Clear temporary exhaustion state (e.g., manual `/chatgpt-switch --reset`). */
  clearCooldown(accountKey: string, now = Date.now()): void {
    const snap = this.snapshots.get(accountKey);
    if (!snap) return;
    if (snap.primary && snap.primary.remainingPercent === 0) {
      snap.primary = null;
    }
    snap.rateLimitTokens = null;
    snap.rateLimitRequests = null;
    snap.updatedAt = now;
    this.scheduleSave();
  }

  getSnapshot(accountKey: string): QuotaSnapshot | undefined {
    this.ensureLoaded();
    return this.snapshots.get(accountKey);
  }

  /**
   * Compute effective remaining quota percentage for an account across ALL active
   * (non-expired) windows, choosing the tightest (minimum remaining) constraint.
   */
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
        usage: emptyUsageSummary(),
      };
    }

    const usage = summarizeEvents(snap.events, now);
    const candidates: Array<{
      remainingPercent: number;
      resetAt: number | null;
      window: EffectiveQuota["limitingWindow"];
      estimated: boolean;
    }> = [];

    if (snap.primary && !(snap.primary.resetAt > 0 && snap.primary.resetAt <= now)) {
      candidates.push({
        remainingPercent: clampPercent(snap.primary.remainingPercent),
        resetAt: snap.primary.resetAt > 0 ? snap.primary.resetAt : null,
        window: "primary",
        estimated: snap.primary.source === "calibrated",
      });
    }

    if (snap.secondary && !(snap.secondary.resetAt > 0 && snap.secondary.resetAt <= now)) {
      candidates.push({
        remainingPercent: clampPercent(snap.secondary.remainingPercent),
        resetAt: snap.secondary.resetAt > 0 ? snap.secondary.resetAt : null,
        window: "secondary",
        estimated: snap.secondary.source === "calibrated",
      });
    }

    if (
      snap.rateLimitTokens &&
      !(snap.rateLimitTokens.resetAt > 0 && snap.rateLimitTokens.resetAt <= now)
    ) {
      candidates.push({
        remainingPercent: clampPercent(snap.rateLimitTokens.remainingPercent),
        resetAt: snap.rateLimitTokens.resetAt > 0 ? snap.rateLimitTokens.resetAt : null,
        window: "tokens",
        estimated: false,
      });
    }

    if (
      snap.rateLimitRequests &&
      !(snap.rateLimitRequests.resetAt > 0 && snap.rateLimitRequests.resetAt <= now)
    ) {
      candidates.push({
        remainingPercent: clampPercent(snap.rateLimitRequests.remainingPercent),
        resetAt: snap.rateLimitRequests.resetAt > 0 ? snap.rateLimitRequests.resetAt : null,
        window: "requests",
        estimated: false,
      });
    }

    // If no live authoritative header window exists, use calibrated 5h estimate if learned.
    const hasAuthoritativeWindow = candidates.some((c) => !c.estimated);
    if (!hasAuthoritativeWindow && snap.calibrated5hLimit && snap.calibrated5hLimit > 0) {
      const estUsed = Math.min(
        100,
        (usage.weightedTokens5h / snap.calibrated5hLimit) * 100,
      );
      candidates.push({
        remainingPercent: clampPercent(100 - estUsed),
        resetAt: null,
        window: "calibrated",
        estimated: true,
      });
    }

    const isStale = now - snap.updatedAt > STALENESS_TTL_MS;

    if (candidates.length === 0) {
      return {
        remainingPercent: null,
        usedPercent: null,
        isEstimated: false,
        limitingWindow: null,
        resetAt: null,
        isStale,
        usage,
      };
    }

    // Pick the tightest active window.
    candidates.sort((a, b) => a.remainingPercent - b.remainingPercent);
    const tightest = candidates[0];

    return {
      remainingPercent: tightest.remainingPercent,
      usedPercent: clampPercent(100 - tightest.remainingPercent),
      isEstimated: tightest.estimated,
      limitingWindow: tightest.window,
      resetAt: tightest.resetAt,
      isStale,
      usage,
    };
  }

  /** Aggregate prompt-cache hit ratio across all tracked accounts over the last 7 days. */
  getAggregateCacheStats(now = Date.now()): {
    requests7d: number;
    inputTokens7d: number;
    cachedTokens7d: number;
    outputTokens7d: number;
    cacheHitRatio7d: number | null;
  } {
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

  /**
   * Probe legacy `chatgpt.com/backend-api/wham/usage` ONLY for `codex-legacy` accounts.
   * Respects minimum polling interval and circuit-breaks for 6 hours on 401/403/404.
   */
  async fetchLegacyUsageIfSupported(
    accountKey: string,
    authMode: "chatgpt-token-sharing" | "codex-legacy",
    accessToken: string,
    accountId?: string,
    now = Date.now(),
  ): Promise<boolean> {
    if (authMode !== "codex-legacy" || !accessToken || !accountId) {
      return false;
    }

    const snap = this.getOrCreate(accountKey);
    if (snap.usageProbeBlockedUntil && now < snap.usageProbeBlockedUntil) {
      return false;
    }
    if (snap.usageProbeLastAttemptAt && now - snap.usageProbeLastAttemptAt < PROBE_MIN_INTERVAL_MS) {
      return false;
    }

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
          primary_window?: {
            used_percent: number;
            limit_window_seconds: number;
            reset_at: number;
          };
          secondary_window?: {
            used_percent: number;
            limit_window_seconds: number;
            reset_at: number;
          };
        };
        credits?: {
          has_credits: boolean;
          unlimited: boolean;
          balance: string;
        };
      };

      if (json.plan_type) snap.backendPlan = json.plan_type;
      if (json.rate_limit?.primary_window) {
        const w = json.rate_limit.primary_window;
        const used = clampPercent(w.used_percent);
        snap.primary = {
          usedPercent: used,
          remainingPercent: clampPercent(100 - used),
          windowMinutes: Math.max(0, Math.round(w.limit_window_seconds / 60)),
          resetAt: toMsTimestamp(w.reset_at),
          source: "api",
        };
      }
      if (json.rate_limit?.secondary_window) {
        const w = json.rate_limit.secondary_window;
        const used = clampPercent(w.used_percent);
        snap.secondary = {
          usedPercent: used,
          remainingPercent: clampPercent(100 - used),
          windowMinutes: Math.max(0, Math.round(w.limit_window_seconds / 60)),
          resetAt: toMsTimestamp(w.reset_at),
          source: "api",
        };
      }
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
/** Compatibility alias. */
export const codexStatus = quotaTracker;
