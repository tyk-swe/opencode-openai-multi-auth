/**
 * Official OpenCode "Sign in with ChatGPT" (direct token sharing) OAuth implementation.
 * Matches `packages/core/src/plugin/provider/chatgpt.ts` in anomalyco/opencode.
 */

import { createServer, type Server, type ServerResponse } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRemoteJWKSet, jwtVerify } from "jose";
import {
  CHATGPT_AGENT_NAME,
  CHATGPT_API_BASE_URL,
  CHATGPT_AUTHORIZE_URL,
  CHATGPT_ISSUER,
  CHATGPT_JWKS_URL,
  CHATGPT_REGISTRATION_CLIENT_ID,
  CHATGPT_REVOKE_URL,
  CHATGPT_SCOPES,
  CHATGPT_TOKEN_SHARING_SCOPE,
  CHATGPT_TOKEN_URL,
  ERROR_MESSAGES,
} from "../constants.js";
import {
  renderOAuthCancelledPage,
  renderOAuthErrorPage,
  renderOAuthSuccessPage,
} from "../oauth-callback-page.js";
import { ensureSecureFile, writeJsonSecure } from "../secure-file.js";

const DEFAULT_HOST_ID_FILE = join(
  homedir(),
  ".config",
  "opencode",
  "chatgpt-agent-host-id.json",
);
const DEFAULT_USER_AGENT = "opencode-openai-multi-auth/6.0.0";
const TOKEN_REQUEST_TIMEOUT_MS = 15_000;
const REVOKE_REQUEST_TIMEOUT_MS = 5_000;

export interface PkcePair {
  readonly verifier: string;
  readonly challenge: string;
}

export interface ChatGPTAuthorizeUrlOptions {
  redirectUri: string;
  pkce: PkcePair;
  state: string;
  nonce: string;
  hostId: string;
  /** Reconnect an expired account's previously issued client ID; omit when adding a new account. */
  savedClientId?: string;
  /** Preselect the email address when reconnecting an expired account. */
  loginHint?: string;
}

export interface ParsedChatGPTRedirect {
  code?: string;
  state?: string;
  clientId?: string;
  error?: string;
  errorDescription?: string;
}

export interface ChatGPTOAuthTokens {
  type: "success";
  access: string;
  refresh: string;
  expires: number;
  idToken: string;
  scopes: string[];
  clientId: string;
}

export interface ChatGPTTokenRefreshSuccess {
  type: "success";
  access: string;
  refresh: string;
  expires: number;
  idToken?: string;
  scopes?: string[];
}

export interface ChatGPTTokenRefreshExpired {
  type: "expired";
  code: "invalid_grant";
  message: string;
}

export interface ChatGPTTokenRefreshFailed {
  type: "failed";
  status?: number;
  message: string;
}

export type ChatGPTTokenRefreshResult =
  | ChatGPTTokenRefreshSuccess
  | ChatGPTTokenRefreshExpired
  | ChatGPTTokenRefreshFailed;

export interface CallbackResult {
  code: string;
  clientId?: string;
  respond: (error?: string, email?: string) => void;
}

export interface EphemeralLoopbackServer {
  port: number;
  redirectUri: string;
  waitForCallback: () => Promise<CallbackResult>;
  submitRedirect: (pastedUrl: string) => void;
  close: () => void;
}

/** Generate a cryptographically random base64url token. */
export function generateRandomToken(bytes = 32): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return Buffer.from(buffer).toString("base64url");
}

/** Generate an S256 PKCE verifier/challenge pair using Web Crypto. */
export async function generatePkce(bytes = 32): Promise<PkcePair> {
  const verifier = generateRandomToken(bytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  const challenge = Buffer.from(digest).toString("base64url");
  return { verifier, challenge };
}

/**
 * Get or persist the stable `urn:uuid:...` host identifier required by
 * OpenAI's dynamic agent client registration endpoint.
 */
export function getOrCreateHostId(filePath = DEFAULT_HOST_ID_FILE): string {
  try {
    if (existsSync(filePath)) {
      ensureSecureFile(filePath);
      const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as {
        hostId?: unknown;
      };
      if (
        typeof parsed?.hostId === "string" &&
        parsed.hostId.startsWith("urn:uuid:") &&
        parsed.hostId.length > 10
      ) {
        return parsed.hostId;
      }
    }
  } catch {
    // Regenerate cleanly if file is unreadable or corrupt.
  }

  const hostId = `urn:uuid:${crypto.randomUUID()}`;
  try {
    writeJsonSecure(filePath, { hostId, createdAt: Date.now() });
  } catch {
    // Keep working in read-only environments using the generated ephemeral ID.
  }
  return hostId;
}

/**
 * Build the official OpenCode "Sign in with ChatGPT" authorization URL.
 * Each new ChatGPT account registers its own client ID via `dynamic_agent_client`
 * (with `agent_name_hint: "OpenCode"`). Reconnecting an expired account passes
 * its `savedClientId` (without `agent_name_hint`) and optional `loginHint`.
 */
export function buildChatGPTAuthorizeUrl(
  opts: ChatGPTAuthorizeUrlOptions,
): string {
  const params = new URLSearchParams({
    client_id: opts.savedClientId ?? CHATGPT_REGISTRATION_CLIENT_ID,
    ...(opts.savedClientId ? {} : { agent_name_hint: CHATGPT_AGENT_NAME }),
    ext_agent_host_id: opts.hostId,
    ...(opts.loginHint ? { login_hint: opts.loginHint } : {}),
    response_type: "code",
    redirect_uri: opts.redirectUri,
    scope: CHATGPT_SCOPES,
    resource: CHATGPT_API_BASE_URL,
    state: opts.state,
    nonce: opts.nonce,
    code_challenge_method: "S256",
    code_challenge: opts.pkce.challenge,
  });
  return `${CHATGPT_AUTHORIZE_URL}?${params.toString()}`;
}

/**
 * Parse a pasted redirect URL, query string, or `code#state` input.
 */
export function parseChatGPTRedirectInput(
  input: string,
): ParsedChatGPTRedirect {
  const trimmed = (input || "").trim();
  if (!trimmed) return {};

  const fromParams = (params: URLSearchParams): ParsedChatGPTRedirect => ({
    code: params.get("code") ?? undefined,
    state: params.get("state") ?? undefined,
    clientId: params.get("client_id") ?? undefined,
    error: params.get("error") ?? undefined,
    errorDescription: params.get("error_description") ?? undefined,
  });

  try {
    const url = new URL(trimmed);
    return fromParams(url.searchParams);
  } catch {
    // Fall through to query string / code#state parsing.
  }

  if (trimmed.includes("#") && !trimmed.includes("?")) {
    const [code, state] = trimmed.split("#", 2);
    return { code: code || undefined, state: state || undefined };
  }

  const query = trimmed.startsWith("?") ? trimmed.slice(1) : trimmed;
  if (
    query.includes("code=") ||
    query.includes("error=") ||
    query.includes("state=") ||
    query.includes("client_id=")
  ) {
    return fromParams(new URLSearchParams(query));
  }

  return { code: trimmed };
}

function sendHtml(
  response: ServerResponse,
  statusCode: number,
  html: string,
): void {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(html);
}

/**
 * Start an ephemeral loopback HTTP server on `127.0.0.1:0/auth/callback`.
 * Keeps the browser callback response open until `result.respond()` is called
 * so the user only sees "connected" after token exchange & ID-token verification succeed.
 */
export async function startEphemeralLoopbackServer(options: {
  state: string;
  timeoutMs?: number;
  providerName?: string;
}): Promise<EphemeralLoopbackServer> {
  const providerName = options.providerName ?? "ChatGPT";
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;

  let settled = false;
  let pendingResponse: ServerResponse | undefined;
  let resolveCallback!: (value: CallbackResult) => void;
  let rejectCallback!: (reason: Error) => void;

  const callbackPromise = new Promise<CallbackResult>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });

  const timeoutHandle = setTimeout(() => {
    if (settled) return;
    settled = true;
    const error = new Error("ChatGPT sign-in timed out waiting for callback.");
    if (pendingResponse) {
      sendHtml(
        pendingResponse,
        408,
        renderOAuthErrorPage(error.message, providerName),
      );
      pendingResponse = undefined;
    }
    rejectCallback(error);
  }, timeoutMs);
  timeoutHandle.unref?.();

  const answer = (
    response: ServerResponse | undefined,
    error?: string,
    email?: string,
  ): void => {
    if (!response) return;
    if (error) {
      sendHtml(response, 400, renderOAuthErrorPage(error, providerName));
    } else {
      sendHtml(response, 200, renderOAuthSuccessPage(providerName, email));
    }
  };

  const settleSuccess = (
    code: string,
    clientId: string | undefined,
    response: ServerResponse | undefined,
  ): boolean => {
    if (settled) return false;
    settled = true;
    clearTimeout(timeoutHandle);
    pendingResponse = response;
    resolveCallback({
      code,
      clientId,
      respond: (error?: string, email?: string) => {
        answer(response, error, email);
        pendingResponse = undefined;
      },
    });
    return true;
  };

  const settleError = (
    error: Error,
    response: ServerResponse | undefined,
    cancelled = false,
  ): void => {
    if (settled) {
      if (response) {
        sendHtml(response, 409, renderOAuthErrorPage("OAuth callback already received.", providerName));
      }
      return;
    }
    settled = true;
    clearTimeout(timeoutHandle);
    if (response) {
      sendHtml(
        response,
        400,
        cancelled
          ? renderOAuthCancelledPage(providerName)
          : renderOAuthErrorPage(error.message, providerName),
      );
    }
    rejectCallback(error);
  };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/auth/callback") {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
      return;
    }

    const errorParam =
      url.searchParams.get("error_description") ?? url.searchParams.get("error");
    const codeParam = url.searchParams.get("code");
    const stateParam = url.searchParams.get("state");

    if (errorParam) {
      const isCancelled =
        stateParam === options.state &&
        url.searchParams.get("error") === "access_denied";
      settleError(new Error(errorParam), res, isCancelled);
      return;
    }

    if (!codeParam || stateParam !== options.state) {
      const message = codeParam
        ? "Invalid OAuth state"
        : "Missing authorization code";
      settleError(new Error(message), res);
      return;
    }

    const clientId = url.searchParams.get("client_id") ?? undefined;
    if (!settleSuccess(codeParam, clientId, res)) {
      res
        .writeHead(409, { "Content-Type": "text/plain" })
        .end("OAuth callback already received");
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      clearTimeout(timeoutHandle);
      reject(err);
    };
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    clearTimeout(timeoutHandle);
    server.close();
    throw new Error("Failed to bind ephemeral loopback callback server.");
  }

  const port = address.port;
  const redirectUri = `http://127.0.0.1:${port}/auth/callback`;

  const submitRedirect = (pastedUrl: string): void => {
    const parsed = parseChatGPTRedirectInput(pastedUrl);
    if (parsed.error || parsed.errorDescription) {
      throw new Error(parsed.errorDescription || parsed.error);
    }
    if (!parsed.state || parsed.state !== options.state) {
      throw new Error("Invalid OAuth state in pasted redirect URL.");
    }
    if (!parsed.code) {
      throw new Error("Missing authorization code in pasted redirect URL.");
    }
    if (!settleSuccess(parsed.code, parsed.clientId, undefined)) {
      throw new Error("OAuth callback has already been processed.");
    }
  };

  const close = (): void => {
    clearTimeout(timeoutHandle);
    if (pendingResponse && !pendingResponse.writableEnded) {
      pendingResponse.destroy();
      pendingResponse = undefined;
    }
    try {
      server.close();
      server.closeAllConnections?.();
    } catch {
      // Ignore close errors.
    }
  };

  return {
    port,
    redirectUri,
    waitForCallback: () => callbackPromise,
    submitRedirect,
    close,
  };
}

function buildFormHeaders(userAgent = DEFAULT_USER_AGENT): Record<string, string> {
  return {
    "Content-Type": "application/x-www-form-urlencoded",
    "User-Agent": userAgent,
    Accept: "application/json",
  };
}

function isInvalidGrantBody(bodyText: string): boolean {
  try {
    const parsed = JSON.parse(bodyText) as { error?: unknown };
    return parsed?.error === "invalid_grant";
  } catch {
    return false;
  }
}

/**
 * Exchange an authorization code for ChatGPT token-sharing OAuth tokens.
 */
export async function exchangeChatGPTAuthorizationCode(params: {
  code: string;
  clientId: string;
  codeVerifier: string;
  redirectUri: string;
  tokenUrl?: string;
  userAgent?: string;
}): Promise<ChatGPTOAuthTokens> {
  const tokenUrl = params.tokenUrl ?? CHATGPT_TOKEN_URL;
  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: buildFormHeaders(params.userAgent),
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: params.clientId,
      code: params.code,
      code_verifier: params.codeVerifier,
      redirect_uri: params.redirectUri,
      resource: CHATGPT_API_BASE_URL,
    }).toString(),
    signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `ChatGPT token exchange failed (${response.status})${body ? `: ${body.slice(0, 200)}` : ""}`,
    );
  }

  const json = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    id_token?: string;
    expires_in?: number;
    scope?: string;
  };

  if (!json.access_token || !json.refresh_token) {
    throw new Error("ChatGPT token response was missing access or refresh token.");
  }

  const scopes = json.scope?.split(" ").filter(Boolean) ?? [];
  if (!scopes.includes(CHATGPT_TOKEN_SHARING_SCOPE)) {
    throw new Error(ERROR_MESSAGES.MISSING_TOKEN_SHARING_SCOPE);
  }

  if (!json.id_token) {
    throw new Error(ERROR_MESSAGES.MISSING_ID_TOKEN);
  }

  return {
    type: "success",
    access: json.access_token,
    refresh: json.refresh_token,
    expires: Date.now() + (json.expires_in ?? 3600) * 1000,
    idToken: json.id_token,
    scopes,
    clientId: params.clientId,
  };
}

// Cache remote JWKS fetchers by URL so we don't recreate them per login/verification.
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function getRemoteJwks(jwksUrl: string): ReturnType<typeof createRemoteJWKSet> {
  const existing = jwksCache.get(jwksUrl);
  if (existing) return existing;
  const created = createRemoteJWKSet(new URL(jwksUrl));
  jwksCache.set(jwksUrl, created);
  return created;
}

/**
 * Cryptographically verify a ChatGPT OIDC ID token against OpenAI's JWKS.
 */
export async function verifyChatGPTIdToken(
  idToken: string,
  clientId: string,
  nonce: string,
  jwksUrl = CHATGPT_JWKS_URL,
  issuer = CHATGPT_ISSUER,
): Promise<{ sub: string; email?: string }> {
  try {
    const jwks = getRemoteJwks(jwksUrl);
    const { payload } = await jwtVerify(idToken, jwks, {
      issuer,
      audience: clientId,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "nonce", "sub"],
    });
    if (typeof payload.sub !== "string" || !payload.sub.trim()) {
      throw new Error("ID token subject is missing");
    }
    if (payload.nonce !== nonce) {
      throw new Error("ID token nonce does not match this sign-in attempt");
    }
    return {
      sub: payload.sub,
      email: typeof payload.email === "string" ? payload.email : undefined,
    };
  } catch (cause) {
    throw new Error(ERROR_MESSAGES.INVALID_ID_TOKEN, { cause });
  }
}

/**
 * Refresh an access token for a `chatgpt-token-sharing` connection.
 */
export async function refreshChatGPTToken(params: {
  refreshToken: string;
  clientId: string;
  tokenUrl?: string;
  userAgent?: string;
}): Promise<ChatGPTTokenRefreshResult> {
  try {
    const response = await fetch(params.tokenUrl ?? CHATGPT_TOKEN_URL, {
      method: "POST",
      headers: buildFormHeaders(params.userAgent),
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: params.clientId,
        refresh_token: params.refreshToken,
        resource: CHATGPT_API_BASE_URL,
      }).toString(),
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      if (isInvalidGrantBody(body)) {
        return {
          type: "expired",
          code: "invalid_grant",
          message: ERROR_MESSAGES.SIGN_IN_EXPIRED,
        };
      }
      return {
        type: "failed",
        status: response.status,
        message: `ChatGPT token refresh failed: ${response.status}`,
      };
    }

    const json = (await response.json()) as {
      access_token?: string;
      refresh_token?: string;
      id_token?: string;
      expires_in?: number;
      scope?: string;
    };

    if (!json.access_token || !json.refresh_token) {
      return {
        type: "failed",
        message: "ChatGPT refresh response was missing access or refresh token.",
      };
    }

    return {
      type: "success",
      access: json.access_token,
      refresh: json.refresh_token,
      expires: Date.now() + (json.expires_in ?? 3600) * 1000,
      idToken: json.id_token,
      scopes: json.scope?.split(" ").filter(Boolean),
    };
  } catch (error) {
    return {
      type: "failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Revoke a `chatgpt-token-sharing` refresh token on OpenAI's revocation endpoint.
 * Bounded to 5 seconds so logout/removal never hangs.
 */
export async function revokeChatGPTToken(params: {
  refreshToken: string;
  clientId: string;
  revokeUrl?: string;
  userAgent?: string;
}): Promise<void> {
  const response = await fetch(params.revokeUrl ?? CHATGPT_REVOKE_URL, {
    method: "POST",
    headers: buildFormHeaders(params.userAgent),
    body: new URLSearchParams({
      token: params.refreshToken,
      token_type_hint: "refresh_token",
      client_id: params.clientId,
    }).toString(),
    signal: AbortSignal.timeout(REVOKE_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Revocation failed: ${response.status}`);
  }
}
