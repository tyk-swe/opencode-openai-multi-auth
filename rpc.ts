/**
 * Plugin RPC contract shared between the OpenCode V2 server plugin (`./server`)
 * and the TUI companion plugin (`./tui`).
 */

import { Rpc } from "@opencode/plugin/rpc";
import type { PoolStatusSnapshot } from "./lib/ui/status-formatter.js";

export type RpcStatusResult = PoolStatusSnapshot;
export interface RpcSwitchResult {
  ok: boolean;
  message: string;
  activeAccountId?: string;
  activeLabel?: string;
}
export interface RpcSetStrategyResult {
  ok: boolean;
  strategy: string;
  reserveQuotaPercent: number;
  message: string;
}
export interface RpcResetCooldownsResult {
  ok: boolean;
  cleared: number;
  message: string;
}
export interface RpcAccountSwitchedEvent {
  from: string;
  to: string;
  reason: string;
  remainingPercent?: number | null;
}
export interface RpcQuotaWarningEvent {
  account: string;
  remainingPercent: number;
  reservePercent: number;
}
export interface RpcRateLimitedEvent {
  account: string;
  retryAfterMs: number;
  switchedTo?: string;
}
export interface RpcReauthRequiredEvent {
  account: string;
  message: string;
}
export interface RpcPoolExhaustedEvent {
  totalAccounts: number;
  earliestResetMs?: number | null;
}

const obj = <const P extends Record<string, unknown>, const R extends readonly string[]>(
  properties: P,
  required?: R,
) => ({
  type: "object" as const,
  properties,
  ...(required ? { required } : {}),
  additionalProperties: false,
});

const emptyObj = obj({});

export const ChatGPTMultiAuthRpc = Rpc.define({
  id: "opencode-openai-multi-auth",
  methods: {
    status: {
      input: emptyObj,
      output: obj(
        {
          strategy: { type: "string" },
          reserveQuotaPercent: { type: "number" },
          totalAccounts: { type: "number" },
          readyCount: { type: "number" },
          reserveCount: { type: "number" },
          cooldownCount: { type: "number" },
          reauthCount: { type: "number" },
          aggregateCacheHitRatio7d: { type: ["number", "null"] },
          aggregateRequests7d: { type: "number" },
          formatted: { type: "string" },
          accounts: {
            type: "array",
            items: obj(
              {
                index: { type: "number" },
                id: { type: "string" },
                label: { type: "string" },
                email: { type: "string" },
                source: { type: "string" },
                authMode: { type: "string" },
                plan: { type: "string" },
                state: { type: "string" },
                remainingPercent: { type: ["number", "null"] },
                usedPercent: { type: ["number", "null"] },
                isEstimated: { type: "boolean" },
                limitingWindow: { type: ["string", "null"] },
                resetAt: { type: ["number", "null"] },
                requests5h: { type: "number" },
                inputTokens5h: { type: "number" },
                cachedTokens5h: { type: "number" },
                outputTokens5h: { type: "number" },
                cacheHitRatio5h: { type: ["number", "null"] },
                activeSessions: { type: "number" },
              },
              [
                "index", "id", "label", "source", "authMode", "state",
                "remainingPercent", "usedPercent", "isEstimated", "limitingWindow",
                "resetAt", "requests5h", "inputTokens5h", "cachedTokens5h",
                "outputTokens5h", "cacheHitRatio5h", "activeSessions",
              ],
            ),
          },
        },
        [
          "strategy", "reserveQuotaPercent", "totalAccounts", "readyCount",
          "reserveCount", "cooldownCount", "reauthCount",
          "aggregateCacheHitRatio7d", "aggregateRequests7d", "formatted", "accounts",
        ],
      ),
    },
    switchAccount: {
      input: obj({ target: { type: "string" } }, ["target"]),
      output: obj(
        {
          ok: { type: "boolean" },
          message: { type: "string" },
          activeAccountId: { type: "string" },
          activeLabel: { type: "string" },
        },
        ["ok", "message"],
      ),
    },
    setStrategy: {
      input: obj({ strategy: { type: "string" }, reserveQuotaPercent: { type: "number" } }, ["strategy"]),
      output: obj(
        {
          ok: { type: "boolean" },
          strategy: { type: "string" },
          reserveQuotaPercent: { type: "number" },
          message: { type: "string" },
        },
        ["ok", "strategy", "reserveQuotaPercent", "message"],
      ),
    },
    resetCooldowns: {
      input: obj({ target: { type: "string" } }),
      output: obj({ ok: { type: "boolean" }, cleared: { type: "number" }, message: { type: "string" } }, ["ok", "cleared", "message"]),
    },
  },
  events: {
    accountSwitched: {
      schema: obj(
        { from: { type: "string" }, to: { type: "string" }, reason: { type: "string" }, remainingPercent: { type: ["number", "null"] } },
        ["from", "to", "reason"],
      ),
    },
    quotaWarning: {
      schema: obj(
        { account: { type: "string" }, remainingPercent: { type: "number" }, reservePercent: { type: "number" } },
        ["account", "remainingPercent", "reservePercent"],
      ),
    },
    rateLimited: {
      schema: obj(
        { account: { type: "string" }, retryAfterMs: { type: "number" }, switchedTo: { type: "string" } },
        ["account", "retryAfterMs"],
      ),
    },
    reauthRequired: {
      schema: obj({ account: { type: "string" }, message: { type: "string" } }, ["account", "message"]),
    },
    poolExhausted: {
      schema: obj({ totalAccounts: { type: "number" }, earliestResetMs: { type: ["number", "null"] } }, ["totalAccounts"]),
    },
  },
});
