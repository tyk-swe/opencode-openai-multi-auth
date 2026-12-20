import type { IntegrationExternalMethod } from "@opencode/plugin/promise/integration";
import type { PoolStatusSnapshot } from "./status-formatter.js";

export const POOL_ID = "chatgpt-accounts";
export const PROFILE_METHOD = "rotation";

// OpenCode saves each submitted external form as a reusable connection. Keep
// these non-secret profiles separate from OpenAI's real sign-in methods.
export function rotationProfile(status: PoolStatusSnapshot): IntegrationExternalMethod {
  return {
    type: "external",
    id: PROFILE_METHOD,
    label: "ChatGPT account usage and rotation",
    form: [
      {
        key: "reserve",
        type: "number",
        title: "Quota reserve (%) · Esc to close without saving",
        description: status.formatted,
        minimum: 0,
        maximum: 50,
        required: true,
        default: status.reserveQuotaPercent,
      },
      {
        key: "strategy",
        type: "string",
        title: "Rotation strategy",
        required: true,
        default: status.strategy,
        options: [
          { value: "fill-first", label: "Fill first", description: "Use one account down to the reserve" },
          { value: "sticky", label: "Sticky", description: "Keep the current account while available" },
          { value: "hybrid", label: "Hybrid", description: "Rotate between sessions" },
          { value: "round-robin", label: "Round robin", description: "Rotate on each request" },
        ],
      },
      {
        key: "reset",
        type: "string",
        title: "Save rotation profile",
        required: true,
        default: "none",
        options: [
          { value: "none", label: "Save and keep cooldowns" },
          { value: "all", label: "Save and clear all temporary cooldowns" },
          ...status.accounts.map((a) => ({ value: a.id, label: "Save and clear cooldown for " + a.label })),
        ],
      },
    ],
  };
}
