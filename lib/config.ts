import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PROACTIVE_REFRESH_THRESHOLD_MS,
  DEFAULT_RESERVE_QUOTA_PERCENT,
  DEFAULT_STRATEGY,
} from "./constants.js";
import { writeJsonSecure } from "./secure-file.js";
import type {
  PluginOptions,
  ResolvedPluginConfig,
  SelectionStrategy,
} from "./types.js";

const VALID_STRATEGIES = new Set<SelectionStrategy>([
  "fill-first",
  "sticky",
  "round-robin",
  "hybrid",
]);

export const DEFAULT_CONFIG_FILE = join(
  homedir(),
  ".config",
  "opencode",
  "openai-multi-auth.json",
);

const LEGACY_CONFIG_FILE = join(
  homedir(),
  ".opencode",
  "openai-codex-auth-config.json",
);

export function clampReservePercent(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_RESERVE_QUOTA_PERCENT;
  }
  return Math.max(0, Math.min(50, Math.round(value * 100) / 100));
}

export function normalizeStrategy(value: unknown): SelectionStrategy | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase() as SelectionStrategy;
  return VALID_STRATEGIES.has(trimmed) ? trimmed : undefined;
}

function readJsonFile(path: string): Record<string, unknown> | null {
  try {
    if (!existsSync(path)) return null;
    const raw = readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Load unified plugin configuration with precedence:
 *   1. Environment variables (`OPENCODE_OPENAI_*`)
 *   2. OpenCode V2 plugin options (`ctx.options`)
 *   3. Config file (`~/.config/opencode/openai-multi-auth.json` or legacy fallback)
 *   4. Defaults (`fill-first`, 3% reserve)
 */
export function loadPluginConfig(
  pluginOptions: Record<string, unknown> = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedPluginConfig {
  const configFilePath = env.OPENCODE_OPENAI_CONFIG || DEFAULT_CONFIG_FILE;
  const fileData =
    readJsonFile(configFilePath) ??
    (!env.OPENCODE_OPENAI_CONFIG ? readJsonFile(LEGACY_CONFIG_FILE) : null) ??
    {};

  const opts = pluginOptions as PluginOptions;

  const envStrategy = normalizeStrategy(env.OPENCODE_OPENAI_STRATEGY);
  const optStrategy = normalizeStrategy(opts.strategy);
  const fileStrategy = normalizeStrategy(
    fileData.strategy ?? fileData.accountSelectionStrategy,
  );
  const accountSelectionStrategy: SelectionStrategy =
    envStrategy ?? optStrategy ?? fileStrategy ?? DEFAULT_STRATEGY;

  const parseNum = (v: unknown): number | undefined => {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "") {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
    return undefined;
  };

  const reserveQuotaPercent = clampReservePercent(
    parseNum(env.OPENCODE_OPENAI_RESERVE_PERCENT) ??
      parseNum(opts.reserveQuotaPercent) ??
      parseNum(fileData.reserveQuotaPercent),
  );

  const quietMode =
    env.OPENCODE_OPENAI_QUIET !== undefined
      ? env.OPENCODE_OPENAI_QUIET === "1" || env.OPENCODE_OPENAI_QUIET === "true"
      : typeof opts.quiet === "boolean"
        ? opts.quiet
        : typeof fileData.quiet === "boolean"
          ? fileData.quiet
          : false;

  const debug =
    env.OPENCODE_OPENAI_DEBUG !== undefined
      ? env.OPENCODE_OPENAI_DEBUG === "1" || env.OPENCODE_OPENAI_DEBUG === "true"
      : typeof opts.debug === "boolean"
        ? opts.debug
        : typeof fileData.debug === "boolean"
          ? fileData.debug
          : false;

  const pidOffsetEnabled =
    env.OPENCODE_OPENAI_PID_OFFSET !== undefined
      ? env.OPENCODE_OPENAI_PID_OFFSET === "1" ||
        env.OPENCODE_OPENAI_PID_OFFSET === "true"
      : typeof opts.pidOffset === "boolean"
        ? opts.pidOffset
        : typeof fileData.pidOffset === "boolean"
          ? fileData.pidOffset
          : false;

  const proactiveRefreshThresholdMs = Math.max(
    30_000,
    parseNum(opts.proactiveRefreshThresholdMs) ??
      parseNum(fileData.proactiveRefreshThresholdMs) ??
      DEFAULT_PROACTIVE_REFRESH_THRESHOLD_MS,
  );

  const perModelRateLimits =
    typeof opts.perModelRateLimits === "boolean"
      ? opts.perModelRateLimits
      : typeof fileData.perModelRateLimits === "boolean"
        ? fileData.perModelRateLimits
        : true;

  return {
    accountSelectionStrategy,
    reserveQuotaPercent,
    quietMode,
    debug,
    pidOffsetEnabled,
    proactiveRefreshThresholdMs,
    perModelRateLimits,
    configFilePath,
  };
}

/**
 * Persist updated strategy/reserve settings cleanly to the config file.
 */
export function savePluginConfigPatch(
  filePath: string,
  patch: Partial<PluginOptions>,
): void {
  const existing = readJsonFile(filePath) ?? {};
  const next: Record<string, unknown> = { ...existing };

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
  if (patch.perModelRateLimits !== undefined) {
    next.perModelRateLimits = Boolean(patch.perModelRateLimits);
  }
  if (patch.proactiveRefreshThresholdMs !== undefined) {
    next.proactiveRefreshThresholdMs = Math.max(
      30_000,
      patch.proactiveRefreshThresholdMs,
    );
  }

  writeJsonSecure(filePath, next);
}
