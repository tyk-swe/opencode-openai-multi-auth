/**
 * Plugin RPC contract shared between the OpenCode V2 server plugin (`./server`)
 * and the TUI companion plugin (`./tui`).
 */

import { Rpc } from "@opencode/plugin/rpc";
import type { PoolStatusSnapshot } from "./lib/ui/status-formatter.js";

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

export type RpcStatusResult = PoolStatusSnapshot;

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

export const ChatGPTMultiAuthRpc = Rpc.define({
  id: "opencode-openai-multi-auth",
  methods: {
    status: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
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
            items: {
              type: "object",
              properties: {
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
              required: [
                "index",
                "id",
                "label",
                "source",
                "authMode",
                "state",
                "remainingPercent",
                "usedPercent",
                "isEstimated",
                "limitingWindow",
                "resetAt",
                "requests5h",
                "inputTokens5h",
                "cachedTokens5h",
                "outputTokens5h",
                "cacheHitRatio5h",
                "activeSessions",
              ],
              additionalProperties: false,
            },
          },
        },
        required: [
          "strategy",
          "reserveQuotaPercent",
          "totalAccounts",
          "readyCount",
          "reserveCount",
          "cooldownCount",
          "reauthCount",
          "aggregateCacheHitRatio7d",
          "aggregateRequests7d",
          "formatted",
          "accounts",
        ],
        additionalProperties: false,
      },
    },
    switchAccount: {
      input: {
        type: "object",
        properties: {
          target: { type: "string" },
        },
        required: ["target"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          message: { type: "string" },
          activeAccountId: { type: "string" },
          activeLabel: { type: "string" },
        },
        required: ["ok", "message"],
        additionalProperties: false,
      },
    },
    setStrategy: {
      input: {
        type: "object",
        properties: {
          strategy: { type: "string" },
          reserveQuotaPercent: { type: "number" },
        },
        required: ["strategy"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          strategy: { type: "string" },
          reserveQuotaPercent: { type: "number" },
          message: { type: "string" },
        },
        required: ["ok", "strategy", "reserveQuotaPercent", "message"],
        additionalProperties: false,
      },
    },
    resetCooldowns: {
      input: {
        type: "object",
        properties: {
          target: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          cleared: { type: "number" },
          message: { type: "string" },
        },
        required: ["ok", "cleared", "message"],
        additionalProperties: false,
      },
    },
  },
  events: {
    accountSwitched: {
      schema: {
        type: "object",
        properties: {
          from: { type: "string" },
          to: { type: "string" },
          reason: { type: "string" },
          remainingPercent: { type: ["number", "null"] },
        },
        required: ["from", "to", "reason"],
        additionalProperties: false,
      },
    },
    quotaWarning: {
      schema: {
        type: "object",
        properties: {
          account: { type: "string" },
          remainingPercent: { type: "number" },
          reservePercent: { type: "number" },
        },
        required: ["account", "remainingPercent", "reservePercent"],
        additionalProperties: false,
      },
    },
    rateLimited: {
      schema: {
        type: "object",
        properties: {
          account: { type: "string" },
          retryAfterMs: { type: "number" },
          switchedTo: { type: "string" },
        },
        required: ["account", "retryAfterMs"],
        additionalProperties: false,
      },
    },
    reauthRequired: {
      schema: {
        type: "object",
        properties: {
          account: { type: "string" },
          message: { type: "string" },
        },
        required: ["account", "message"],
        additionalProperties: false,
      },
    },
    poolExhausted: {
      schema: {
        type: "object",
        properties: {
          totalAccounts: { type: "number" },
          earliestResetMs: { type: ["number", "null"] },
        },
        required: ["totalAccounts"],
        additionalProperties: false,
      },
    },
  },
});
