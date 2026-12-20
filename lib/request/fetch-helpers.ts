/**
 * Safe URL validation & header helpers for zero-degradation request forwarding.
 */

import {
  CHATGPT_API_BASE_URL,
  LEGACY_CODEX_BASE_URL,
  OPENAI_HEADERS,
  TRUSTED_CHATGPT_API_HOSTS,
  TRUSTED_LEGACY_CODEX_HOSTS,
} from "../constants.js";
import type { AuthMode } from "../types.js";

export function extractRequestUrl(input: Request | string | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

/**
 * Validate that a legacy Codex backend URL points strictly to HTTPS `chatgpt.com`.
 */
export function validateCodexBackendUrl(urlString: string): string {
  const url = new URL(urlString);
  if (url.protocol !== "https:" || !TRUSTED_LEGACY_CODEX_HOSTS.has(url.hostname)) {
    throw new Error(`Untrusted legacy Codex backend URL: ${url.origin}`);
  }
  return url.toString();
}

/**
 * Validate that a ChatGPT Sign-In API URL points strictly to HTTPS `api.openai.com`.
 */
export function validateChatGPTApiUrl(urlString: string): string {
  const url = new URL(urlString);
  if (url.protocol !== "https:" || !TRUSTED_CHATGPT_API_HOSTS.has(url.hostname)) {
    throw new Error(`Untrusted ChatGPT API URL: ${url.origin}`);
  }
  return url.toString();
}

/**
 * Resolve the target URL for a request based on the selected account's auth mode.
 * For `chatgpt-token-sharing`, keeps `https://api.openai.com/v1/...` untouched!
 * For `codex-legacy`, rewrites OpenAI API origins to `https://chatgpt.com/backend-api/codex/...`.
 */
export function resolveTargetUrl(rawUrl: string, authMode: AuthMode): string {
  const parsed = new URL(rawUrl);

  if (authMode === "chatgpt-token-sharing") {
    if (parsed.hostname === "api.openai.com") {
      return parsed.toString();
    }
    // If a request was built against legacy Codex backend, map to /v1 for token sharing.
    if (parsed.hostname === "chatgpt.com" && parsed.pathname.startsWith("/backend-api/codex")) {
      const rest = parsed.pathname.slice("/backend-api/codex".length) || "/responses";
      return `${CHATGPT_API_BASE_URL}${rest}${parsed.search}`;
    }
    return parsed.toString();
  }

  // Legacy Codex routing
  if (parsed.hostname === "chatgpt.com") {
    return validateCodexBackendUrl(parsed.toString());
  }
  if (parsed.hostname === "api.openai.com") {
    const rest = parsed.pathname.startsWith("/v1/")
      ? parsed.pathname.slice(3)
      : parsed.pathname === "/v1"
        ? "/responses"
        : parsed.pathname;
    return validateCodexBackendUrl(`${LEGACY_CODEX_BASE_URL}${rest}${parsed.search}`);
  }
  return parsed.toString();
}

/**
 * Clone request headers and apply ONLY the authentication & session-affinity headers
 * that OpenCode's official `ChatGPTPlugin` sets. Never strips or mutates `Content-Type`,
 * `Content-Encoding` (e.g., `zstd`), `User-Agent`, or OpenCode headers.
 */
export function buildAccountHeaders(
  sourceHeaders: ConstructorParameters<typeof Headers>[0],
  params: {
    accessToken: string;
    authMode: AuthMode;
    accountId?: string;
    sessionId?: string;
    affinityId?: string;
  },
): Headers {
  const headers = new Headers(sourceHeaders ?? {});
  headers.delete("x-api-key");
  headers.set("Authorization", `Bearer ${params.accessToken}`);

  // Mirror OpenCode's official `ChatGPTPlugin` session headers for prompt-cache affinity.
  if (params.affinityId && !headers.has(OPENAI_HEADERS.SESSION_ID)) {
    headers.set(OPENAI_HEADERS.SESSION_ID, params.affinityId);
  }
  if (params.sessionId && !headers.has(OPENAI_HEADERS.THREAD_ID)) {
    headers.set(OPENAI_HEADERS.THREAD_ID, params.sessionId);
  }
  if (params.sessionId && !headers.has(OPENAI_HEADERS.CLIENT_REQUEST_ID)) {
    headers.set(OPENAI_HEADERS.CLIENT_REQUEST_ID, params.sessionId);
  }

  if (params.authMode === "codex-legacy" && params.accountId) {
    headers.set(OPENAI_HEADERS.ACCOUNT_ID, params.accountId);
  } else {
    headers.delete(OPENAI_HEADERS.ACCOUNT_ID);
  }

  return headers;
}
