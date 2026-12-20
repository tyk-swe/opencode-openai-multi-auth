/**
 * Shared TypeScript types for opencode-openai-multi-auth v6.
 */

export type AuthMode = "chatgpt-token-sharing" | "codex-legacy";

export type SelectionStrategy = "fill-first" | "sticky" | "round-robin" | "hybrid";

export interface JWTPayload {
  sub?: string;
  email?: string;
  chatgpt_account_id?: string;
  "https://api.openai.com/auth"?: {
    chatgpt_account_id?: string;
    chatgpt_user_id?: string;
    chatgpt_plan_type?: string;
    [key: string]: unknown;
  };
  "https://api.openai.com/profile"?: {
    email?: string;
    [key: string]: unknown;
  };
  organizations?: Array<{ id: string }>;
  [key: string]: unknown;
}

export type TokenSuccess = {
  type: "success";
  access: string;
  refresh: string;
  expires: number;
};

export type TokenFailure = {
  type: "failed";
  code?: string;
  status?: number;
};

export type TokenResult = TokenSuccess | TokenFailure;

export interface PluginOptions {
  /** Account selection strategy. Defaults to "fill-first". */
  strategy?: SelectionStrategy;
  /** Quota percentage reserved before switching accounts in fill-first / tiering. Defaults to 3. */
  reserveQuotaPercent?: number;
  /** Suppress toast notifications. Defaults to false. */
  quiet?: boolean;
  /** Enable verbose debug logging. Defaults to false. */
  debug?: boolean;
  /** Offset initial account index by process.pid for multi-terminal spreading. Defaults to false. */
  pidOffset?: boolean;
  /** Refresh tokens proactively when within this many ms of expiry. Defaults to 5 minutes. */
  proactiveRefreshThresholdMs?: number;
  /** Track rate limits per model ID. Defaults to true. */
  perModelRateLimits?: boolean;
}

export interface ResolvedPluginConfig {
  accountSelectionStrategy: SelectionStrategy;
  reserveQuotaPercent: number;
  quietMode: boolean;
  debug: boolean;
  pidOffsetEnabled: boolean;
  proactiveRefreshThresholdMs: number;
  perModelRateLimits: boolean;
  configFilePath: string;
}

export interface TokenUsageSample {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}
