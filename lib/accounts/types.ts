import type { AuthMode, SelectionStrategy } from "../types.js";

export type AccountSource = "opencode-native" | "plugin-store";

export interface ManagedAccount {
  /** Stable unique ID across restarts and reordering. */
  id: string;
  /** Display / fallback ordering index (0-based). */
  index: number;
  /** Where this account's authoritative OAuth credential lives. */
  source: AccountSource;
  /** OpenCode V2 credential ID when `source === "opencode-native"`. */
  nativeCredentialId?: string;
  /** OAuth flow / backend mode. */
  authMode: AuthMode;
  /** User-owned client ID issued during `dynamic_agent_client` ChatGPT sign-in. */
  clientId?: string;
  /** Verified OIDC ID token `sub` claim. */
  subject?: string;
  /** Account email address (used for display and `login_hint` on reconnect). */
  email?: string;
  /** Optional user-friendly label from OpenCode connection info. */
  label?: string;
  /** Legacy Codex ChatGPT account ID (only for `codex-legacy`). */
  accountId?: string;
  /** Legacy ChatGPT user ID (only for `codex-legacy`). */
  userId?: string;
  /** Subscription plan type if known (plus, pro, team, free, etc.). */
  planType?: string;
  /** Granted OAuth scopes. */
  scopes?: string[];
  addedAt: number;
  lastUsed?: number;
  parts: {
    refreshToken: string;
  };
  access?: string;
  expires?: number;
  /** True when OpenAI returned `invalid_grant`; reconnect reuses `clientId` + `login_hint`. */
  expired?: boolean;
  /** Per-model rate-limit reset timestamps (epoch ms). */
  rateLimitResets: Record<string, number>;
  /** Global rate-limit reset timestamp (epoch ms). */
  globalRateLimitReset?: number;
  /** Temporary cooldown timestamp (epoch ms) for non-429 account errors. */
  cooldownUntil?: number;
  /** Per-model temporary unsupported cache (`model -> expiresAtMs`). */
  unsupportedModels?: Record<string, number>;
  /** Consecutive transient error count for circuit breaker. */
  consecutiveFailures: number;
  /** Circuit breaker open-until timestamp (epoch ms). */
  circuitOpenUntil?: number;
  /** Last rate-limit escalation step for missing-reset responses. */
  rateLimitBackoffStep?: number;
  lastError?: string;
  lastRefreshError?: string;
}

export interface NativeConnectionSnapshot {
  credentialId: string;
  label: string;
  authMode: AuthMode;
  clientId?: string;
  email?: string;
  accountId?: string;
  scopes?: string[];
  access?: string;
  refresh?: string;
  expires?: number;
  needsAuth?: boolean;
}

export interface AccountsStorageV2 {
  version: 2;
  hostId?: string;
  accounts: ManagedAccount[];
  activeAccountId?: string;
  activeAccountIndex: number;
  roundRobinCursor: number;
  expiredClientIds: string[];
}

export interface MultiAccountConfig {
  accountSelectionStrategy: SelectionStrategy;
  reserveQuotaPercent: number;
  debug: boolean;
  quietMode: boolean;
  pidOffsetEnabled: boolean;
  proactiveRefreshThresholdMs: number;
  removeOnInvalidGrant: boolean;
  perModelRateLimits: boolean;
}

export const DEFAULT_MULTI_ACCOUNT_CONFIG: MultiAccountConfig = {
  accountSelectionStrategy: "fill-first",
  reserveQuotaPercent: 3,
  debug: false,
  quietMode: false,
  pidOffsetEnabled: false,
  proactiveRefreshThresholdMs: 5 * 60 * 1000,
  removeOnInvalidGrant: false,
  perModelRateLimits: true,
};
