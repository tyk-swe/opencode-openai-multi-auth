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

export function extractModelFromBytes(
  bytes: Uint8Array | undefined,
  contentType: string | null,
  contentEncoding: string | null,
): string | undefined {
  if (!bytes?.byteLength || bytes.byteLength > 2 * 1024 * 1024) return undefined;
  if (contentEncoding && contentEncoding.toLowerCase() !== "identity") return undefined;
  if (!contentType?.toLowerCase().includes("json")) return undefined;
  try {
    const model = (JSON.parse(new TextDecoder().decode(bytes)) as { model?: unknown })?.model;
    return typeof model === "string" ? model : undefined;
  } catch {
    return undefined;
  }
}

/** Only route official API origins and paths. Custom bases belong to the host. */
export function requestAuthMode(rawUrl: string): AuthMode | undefined {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:" || url.port || url.username || url.password) return;
  if (TRUSTED_CHATGPT_API_HOSTS.has(url.hostname) && /^\/v1(?:\/|$)/.test(url.pathname)) {
    return "chatgpt-token-sharing";
  }
  if (TRUSTED_LEGACY_CODEX_HOSTS.has(url.hostname) && /^\/backend-api\/codex(?:\/|$)/.test(url.pathname)) {
    return "codex-legacy";
  }
}

export function resolveTargetUrl(rawUrl: string, authMode: AuthMode): string {
  const source = requestAuthMode(rawUrl);
  if (!source) throw new Error("Unsupported OpenAI endpoint for account rotation.");
  if (source === authMode) return rawUrl;
  // Only the V1 adapter maps the host's API base to the selected backend.
  const url = new URL(rawUrl);
  const sharing = authMode === "chatgpt-token-sharing";
  const base = sharing ? CHATGPT_API_BASE_URL : LEGACY_CODEX_BASE_URL;
  const prefix = sharing ? "/backend-api/codex" : "/v1";
  return base + (url.pathname.slice(prefix.length) || "/responses") + url.search;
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
