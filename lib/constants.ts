/**
 * Constants for OpenCode ChatGPT Sign-In multi-account plugin.
 * Matches OpenCode's official `chatgpt-token-sharing` provider plugin.
 */

/** Plugin identifier for OpenCode V2 and logging */
export const PLUGIN_ID = "opencode-openai-multi-auth";
export const PLUGIN_NAME = "opencode-openai-multi-auth";

/** Provider / integration ID in OpenCode */
export const PROVIDER_ID = "openai";
export const INTEGRATION_ID = "openai";

/** Official OpenCode "Sign in with ChatGPT" (direct token sharing) OAuth constants */
export const CHATGPT_ISSUER = "https://auth.openai.com";
export const CHATGPT_AUTHORIZE_URL = `${CHATGPT_ISSUER}/api/accounts/authorize`;
export const CHATGPT_TOKEN_URL = `${CHATGPT_ISSUER}/api/accounts/oauth/token`;
export const CHATGPT_REVOKE_URL = `${CHATGPT_ISSUER}/api/accounts/oauth/revoke`;
export const CHATGPT_JWKS_URL = `${CHATGPT_ISSUER}/.well-known/jwks.json`;
export const CHATGPT_API_BASE_URL = "https://api.openai.com/v1";
export const CHATGPT_REGISTRATION_CLIENT_ID = "dynamic_agent_client";
export const CHATGPT_AGENT_NAME = "OpenCode";
export const CHATGPT_TOKEN_SHARING_SCOPE = "chatgpt.tokens.use.direct";
export const CHATGPT_SCOPES = `openid profile email offline_access resource.invoke ${CHATGPT_TOKEN_SHARING_SCOPE}`;
export const CHATGPT_METHOD_ID = "chatgpt-token-sharing";

/** Legacy Codex CLI OAuth constants (kept strictly for backward-compatible legacy account refresh/routing) */
export const LEGACY_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const LEGACY_CODEX_AUTHORIZE_URL = `${CHATGPT_ISSUER}/oauth/authorize`;
export const LEGACY_CODEX_TOKEN_URL = `${CHATGPT_ISSUER}/oauth/token`;
export const LEGACY_CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";
export const LEGACY_BROWSER_METHOD_ID = "chatgpt-browser";
export const LEGACY_HEADLESS_METHOD_ID = "chatgpt-headless";

/** Backward-compatible alias */
export const CODEX_BASE_URL = LEGACY_CODEX_BASE_URL;

/** Dummy API key placeholder used only by V1 SDK loaders */
export const DUMMY_API_KEY = "chatgpt-oauth";

/** HTTP status codes */
export const HTTP_STATUS = {
  OK: 200,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  TOO_MANY_REQUESTS: 429,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
  GATEWAY_TIMEOUT: 504,
} as const;

/**
 * OpenAI token-sharing error codes that indicate the *account* cannot fulfill the request
 * right now, so failing over to another account in the pool is appropriate.
 */
export const ACCOUNT_ROTATABLE_SHARING_CODES = [
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_workplace_individual_usage_limit_exceeded",
  "subscription_sharing_user_not_eligible",
  "subscription_sharing_invalid_user",
  "chatpass_v2_scope_not_authorized",
  "chatpass_v2_invalid_authorization_context",
] as const;

export const USAGE_LIMIT_SHARING_CODES = [
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_workplace_individual_usage_limit_exceeded",
] as const;

export const AUTH_INELIGIBLE_SHARING_CODES = [
  "subscription_sharing_user_not_eligible",
  "subscription_sharing_invalid_user",
  "chatpass_v2_scope_not_authorized",
  "chatpass_v2_invalid_authorization_context",
] as const;

/**
 * OpenAI token-sharing error codes that represent a request/route capability mismatch
 * rather than an account quota problem; do NOT burn other accounts retrying these.
 */
export const NON_ACCOUNT_SHARING_CODES = [
  "subscription_sharing_unsupported_capability",
  "subscription_sharing_route_not_supported",
] as const;

/** Default account selection policy */
export const DEFAULT_STRATEGY = "fill-first" as const;
export const DEFAULT_RESERVE_QUOTA_PERCENT = 3;
export const DEFAULT_PROACTIVE_REFRESH_THRESHOLD_MS = 5 * 60 * 1000;

/** Error messages */
export const ERROR_MESSAGES = {
  NO_ACCOUNT_ID: "Failed to extract accountId from legacy Codex token",
  TOKEN_REFRESH_FAILED: "Failed to refresh token, re-authentication required",
  INVALID_BACKEND_URL: "Blocked request to untrusted backend URL",
  MISSING_TOKEN_SHARING_SCOPE:
    "ChatGPT sign-in finished without token sharing. Sign in again and allow token sharing, or connect OpenAI with an API key.",
  MISSING_CLIENT_ID: "ChatGPT sign-in did not return a client ID. Connect again.",
  CLIENT_ID_MISMATCH:
    "ChatGPT returned a different client than this connection. Connect again.",
  MISSING_ID_TOKEN: "ChatGPT sign-in did not return an ID token.",
  INVALID_ID_TOKEN: "ChatGPT sign-in returned an invalid ID token.",
  SIGN_IN_EXPIRED: "This ChatGPT sign-in has expired or was revoked. Connect again.",
} as const;

/** OpenAI-specific headers */
export const OPENAI_HEADERS = {
  ACCOUNT_ID: "chatgpt-account-id",
  SESSION_ID: "session-id",
  THREAD_ID: "thread-id",
  CLIENT_REQUEST_ID: "x-client-request-id",
} as const;

/** Trusted hosts for legacy Codex backend URL validation */
export const TRUSTED_LEGACY_CODEX_HOSTS = new Set(["chatgpt.com"]);
export const TRUSTED_CHATGPT_API_HOSTS = new Set(["api.openai.com"]);

/** Log stages for diagnostic logging */
export const LOG_STAGES = {
  REQUEST: "request",
  RESPONSE: "response",
  ERROR_RESPONSE: "error-response",
  FAILOVER: "failover",
} as const;

/** OAuth labels (used by V1 flow) */
export const AUTH_LABELS = {
  OAUTH: "Sign in with ChatGPT (OpenCode harness)",
  OAUTH_ADD: "Add Another ChatGPT Account",
  OAUTH_MANUAL: "Sign in with ChatGPT (Paste Redirect URL)",
  API_KEY: "Manually enter API Key",
  INSTRUCTIONS:
    "Complete authorization in your browser. This window will close automatically.",
  INSTRUCTIONS_MANUAL:
    "After signing in, copy the full redirect URL from your browser and paste it here.",
} as const;

/** Platform-specific browser opener commands */
export const PLATFORM_OPENERS = {
  darwin: "open",
  win32: "start",
  linux: "xdg-open",
} as const;

/** Time constants */
export const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
