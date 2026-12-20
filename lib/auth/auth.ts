/**
 * Shared JWT decoding helpers, legacy Codex token refresh, and re-exports of
 * the latest OpenCode "Sign in with ChatGPT" OAuth module.
 */

import {
  LEGACY_CODEX_CLIENT_ID,
  LEGACY_CODEX_TOKEN_URL,
} from "../constants.js";
import type { JWTPayload, TokenResult } from "../types.js";

export * from "./chatgpt-oauth.js";

/**
 * Decode a JWT payload without verifying its signature (for extracting non-security
 * display metadata such as email, plan type, or legacy account ID).
 * For verifying OpenID Connect ID tokens during login, ALWAYS use `verifyChatGPTIdToken`.
 */
export function decodeJWT(token: string): JWTPayload | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const payload = parts[1];
    const decoded = Buffer.from(payload, "base64url").toString("utf-8");
    return JSON.parse(decoded) as JWTPayload;
  } catch {
    try {
      const parts = token.split(".");
      if (parts.length !== 3) return null;
      const payload = parts[1];
      const decoded = Buffer.from(payload, "base64").toString("utf-8");
      return JSON.parse(decoded) as JWTPayload;
    } catch {
      return null;
    }
  }
}

/**
 * Extract legacy ChatGPT account ID from decoded JWT claims.
 * Note: New `chatgpt-token-sharing` tokens use opaque encrypted auth metadata
 * and do NOT carry a public `chatgpt_account_id` claim.
 */
export function extractAccountIdFromClaims(
  claims: JWTPayload | null,
): string | undefined {
  if (!claims) return undefined;
  if (typeof claims.chatgpt_account_id === "string" && claims.chatgpt_account_id) {
    return claims.chatgpt_account_id;
  }

  const nested = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
  if (typeof nested === "string" && nested) return nested;

  const orgId = claims.organizations?.[0]?.id;
  if (typeof orgId === "string" && orgId) return orgId;

  return undefined;
}

/** Extract legacy ChatGPT account ID directly from a JWT token. */
export function extractAccountIdFromToken(token: string): string | undefined {
  return extractAccountIdFromClaims(decodeJWT(token));
}

/**
 * Refresh an access token for a legacy `codex-legacy` (`app_EMoamEEZ73f0CkXaXp7hrann`) account.
 */
export async function refreshLegacyCodexToken(
  refreshToken: string,
  tokenUrl = LEGACY_CODEX_TOKEN_URL,
): Promise<TokenResult> {
  try {
    const res = await fetch(tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: LEGACY_CODEX_CLIENT_ID,
      }).toString(),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      let errorCode: string | undefined;
      try {
        const body = (await res.json()) as { error?: string | { code?: string } };
        errorCode =
          typeof body?.error === "string"
            ? body.error
            : body?.error?.code;
      } catch {
        // Ignore parse error.
      }
      return { type: "failed", code: errorCode, status: res.status };
    }

    const json = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };

    if (!json.access_token || !json.refresh_token) {
      return { type: "failed", status: res.status };
    }

    return {
      type: "success",
      access: json.access_token,
      refresh: json.refresh_token,
      expires: Date.now() + (json.expires_in ?? 3600) * 1000,
    };
  } catch {
    return { type: "failed" };
  }
}

/** Backward-compatible alias for legacy callers. */
export const refreshAccessToken = refreshLegacyCodexToken;
