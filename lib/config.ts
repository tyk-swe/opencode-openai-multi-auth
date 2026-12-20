import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PROACTIVE_REFRESH_THRESHOLD_MS,
  DEFAULT_RESERVE_QUOTA_PERCENT,
  DEFAULT_STRATEGY,
} from "./constants.js";
import { writeJsonSecure } from "./secure-file.js";
import type { PluginOptions, ResolvedPluginConfig, SelectionStrategy } from "./types.js";

const VALID_STRATEGIES = new Set<SelectionStrategy>(["fill-first", "sticky", "round-robin", "hybrid"]);

export const DEFAULT_CONFIG_FILE = join(homedir(), ".config", "opencode", "openai-multi-auth.json");
const LEGACY_CONFIG_FILE = join(homedir(), ".opencode", "openai-codex-auth-config.json");

export function clampReservePercent(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_RESERVE_QUOTA_PERCENT;
  return Math.max(0, Math.min(50, Math.round(value * 100) / 100));
}

export function normalizeStrategy(value: unknown): SelectionStrategy | undefined {
  if (typeof value !== "string") return undefined;
  const candidate = value.trim().toLowerCase() as SelectionStrategy;
  return VALID_STRATEGIES.has(candidate) ? candidate : undefined;
}

function readJsonObject(path: string): Record<string, unknown> | null {
  try {
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readNum(...values: unknown[]): number | undefined {
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "") {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
}

function readBool(envValue: string | undefined, ...fallbacks: unknown[]): boolean {
  if (envValue !== undefined) return envValue === "1" || envValue === "true";
  for (const v of fallbacks) {
    if (typeof v === "boolean") return v;
  }
  return false;
}

/**
 * Load config with precedence: env vars > V2 plugin options > config file > defaults.
 */
export function loadPluginConfig(
  pluginOptions: Record<string, unknown> = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedPluginConfig {
  const configFilePath = env.OPENCODE_OPENAI_CONFIG || DEFAULT_CONFIG_FILE;
  const file =
    readJsonObject(configFilePath) ??
    (!env.OPENCODE_OPENAI_CONFIG ? readJsonObject(LEGACY_CONFIG_FILE) : null) ??
    {};
  const opts = pluginOptions as PluginOptions;

  return {
    accountSelectionStrategy:
      normalizeStrategy(env.OPENCODE_OPENAI_STRATEGY) ??
      normalizeStrategy(opts.strategy) ??
      normalizeStrategy(file.strategy ?? file.accountSelectionStrategy) ??
      DEFAULT_STRATEGY,
    reserveQuotaPercent: clampReservePercent(
      readNum(env.OPENCODE_OPENAI_RESERVE_PERCENT, opts.reserveQuotaPercent, file.reserveQuotaPercent),
    ),
    quietMode: readBool(env.OPENCODE_OPENAI_QUIET, opts.quiet, file.quiet),
    debug: readBool(env.OPENCODE_OPENAI_DEBUG, opts.debug, file.debug),
    pidOffsetEnabled: readBool(env.OPENCODE_OPENAI_PID_OFFSET, opts.pidOffset, file.pidOffset),
    proactiveRefreshThresholdMs: Math.max(
      30_000,
      readNum(opts.proactiveRefreshThresholdMs, file.proactiveRefreshThresholdMs) ??
        DEFAULT_PROACTIVE_REFRESH_THRESHOLD_MS,
    ),
    perModelRateLimits: readBool(undefined, opts.perModelRateLimits, file.perModelRateLimits, true),
    configFilePath,
  };
}

export function savePluginConfigPatch(filePath: string, patch: Partial<PluginOptions>): void {
  const next: Record<string, unknown> = { ...(readJsonObject(filePath) ?? {}) };
  if (patch.strategy !== undefined) {
    const normalized = normalizeStrategy(patch.strategy);
    if (normalized) next.strategy = normalized;
  }
  if (patch.reserveQuotaPercent !== undefined) {
    next.reserveQuotaPercent = clampReservePercent(patch.reserveQuotaPercent);
  }
  if (patch.quiet !== undefined) next.quiet = Boolean(patch.quiet);
  if (patch.debug !== undefined) next.debug = Boolean(patch.debug);
  if (patch.pidOffset !== undefined) next.pidOffset = Boolean(patch.pidOffset);
  if (patch.perModelRateLimits !== undefined) next.perModelRateLimits = Boolean(patch.perModelRateLimits);
  if (patch.proactiveRefreshThresholdMs !== undefined) {
    next.proactiveRefreshThresholdMs = Math.max(30_000, patch.proactiveRefreshThresholdMs);
  }
  writeJsonSecure(filePath, next);
}
