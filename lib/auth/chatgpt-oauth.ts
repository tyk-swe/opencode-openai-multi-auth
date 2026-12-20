/**
 * Official OpenCode "Sign in with ChatGPT" (direct token sharing) OAuth client.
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

const DEFAULT_HOST_ID_FILE = join(homedir(), ".config", "opencode", "chatgpt-agent-host-id.json");
const DEFAULT_USER_AGENT = "opencode-openai-multi-auth/6.0.1";
const TOKEN_TIMEOUT_MS = 15_000;
const REVOKE_TIMEOUT_MS = 5_000;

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
  savedClientId?: string;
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

export type ChatGPTTokenRefreshResult =
  | { type: "success"; access: string; refresh: string; expires: number; idToken?: string; scopes?: string[] }
  | { type: "expired"; code: "invalid_grant"; message: string }
  | { type: "failed"; status?: number; message: string };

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

type TokenPayload = {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  scope?: string;
};

export function generateRandomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Buffer.from(buf).toString("base64url");
}

export async function generatePkce(bytes = 32): Promise<PkcePair> {
  const verifier = generateRandomToken(bytes);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: Buffer.from(digest).toString("base64url") };
}

export function getOrCreateHostId(filePath = DEFAULT_HOST_ID_FILE): string {
  try {
    if (existsSync(filePath)) {
      ensureSecureFile(filePath);
      const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as { hostId?: unknown };
      if (typeof parsed?.hostId === "string" && parsed.hostId.startsWith("urn:uuid:") && parsed.hostId.length > 10) {
        return parsed.hostId;
      }
    }
  } catch {
    // Regenerate cleanly if unreadable.
  }

  const hostId = `urn:uuid:${crypto.randomUUID()}`;
  try {
    writeJsonSecure(filePath, { hostId, createdAt: Date.now() });
  } catch {
    // Keep working in read-only environments.
  }
  return hostId;
}

export function buildChatGPTAuthorizeUrl(opts: ChatGPTAuthorizeUrlOptions): string {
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

export function parseChatGPTRedirectInput(input: string): ParsedChatGPTRedirect {
  const trimmed = (input || "").trim();
  if (!trimmed) return {};

  const fromParams = (p: URLSearchParams): ParsedChatGPTRedirect => ({
    code: p.get("code") ?? undefined,
    state: p.get("state") ?? undefined,
    clientId: p.get("client_id") ?? undefined,
    error: p.get("error") ?? undefined,
    errorDescription: p.get("error_description") ?? undefined,
  });

  try {
    return fromParams(new URL(trimmed).searchParams);
  } catch {
    // Fall through to query string / code#state parsing.
  }

  if (trimmed.includes("#") && !trimmed.includes("?")) {
    const [code, state] = trimmed.split("#", 2);
    return { code: code || undefined, state: state || undefined };
  }

  const query = trimmed.startsWith("?") ? trimmed.slice(1) : trimmed;
  if (/(^|[&])(code|error|state|client_id)=/.test(query)) {
    return fromParams(new URLSearchParams(query));
  }
  return { code: trimmed };
}

function sendHtml(res: ServerResponse | undefined, status: number, html: string): void {
  if (!res || res.writableEnded || res.destroyed) return;
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(html);
}

export async function startEphemeralLoopbackServer(options: {
  state: string;
  timeoutMs?: number;
  providerName?: string;
}): Promise<EphemeralLoopbackServer> {
  const provider = options.providerName ?? "ChatGPT";
  let settled = false;
  let pendingResponse: ServerResponse | undefined;
  let resolveCb!: (value: CallbackResult) => void;
  let rejectCb!: (reason: Error) => void;

  const callbackPromise = new Promise<CallbackResult>((resolve, reject) => {
    resolveCb = resolve;
    rejectCb = reject;
  });

  // The browser may finish before the host attaches its callback.
  void callbackPromise.catch(() => {});

  const finish = (
    outcome:
      | { ok: true; code: string; clientId?: string; res?: ServerResponse }
      | { ok: false; error: Error; status: number; res?: ServerResponse; cancelled?: boolean },
  ): boolean => {
    if (settled) {
      if (outcome.res) sendHtml(outcome.res, 409, renderOAuthErrorPage("OAuth callback already received.", provider));
      return false;
    }
    settled = true;
    clearTimeout(timer);
    if (outcome.ok) {
      pendingResponse = outcome.res;
      resolveCb({
        code: outcome.code,
        clientId: outcome.clientId,
        respond: (error?: string, email?: string) => {
          sendHtml(
            outcome.res,
            error ? 400 : 200,
            error ? renderOAuthErrorPage(error, provider) : renderOAuthSuccessPage(provider, email),
          );
          pendingResponse = undefined;
        },
      });
    } else {
      const html = outcome.cancelled
        ? renderOAuthCancelledPage(provider)
        : renderOAuthErrorPage(outcome.error.message, provider);
      sendHtml(outcome.res, outcome.status, html);
      rejectCb(outcome.error);
    }
    return true;
  };

  const timer = setTimeout(() => {
    finish({
      ok: false,
      error: new Error("ChatGPT sign-in timed out waiting for callback."),
      status: 408,
      res: pendingResponse,
    });
    pendingResponse = undefined;
    server.close();
  }, options.timeoutMs ?? 5 * 60_000);
  timer.unref?.();

  const server: Server = createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (url.pathname !== "/auth/callback") {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
      return;
    }
    const errParam = url.searchParams.get("error_description") ?? url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");

    if (state !== options.state || (!errParam && !code)) {
      sendHtml(res, 400, renderOAuthErrorPage("Invalid OAuth state or missing code.", provider));
      return;
    }
    if (errParam) {
      finish({
        ok: false,
        error: new Error(errParam),
        status: 400,
        res,
        cancelled: state === options.state && url.searchParams.get("error") === "access_denied",
      });
      return;
    }
    finish({ ok: true, code: code!, clientId: url.searchParams.get("client_id") ?? undefined, res });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    clearTimeout(timer);
    server.close();
    throw new Error("Failed to bind ephemeral loopback callback server.");
  }

  return {
    port: address.port,
    redirectUri: `http://127.0.0.1:${address.port}/auth/callback`,
    waitForCallback: () => callbackPromise,
    submitRedirect: (pastedUrl: string) => {
      const parsed = parseChatGPTRedirectInput(pastedUrl);
      if (parsed.error || parsed.errorDescription) throw new Error(parsed.errorDescription || parsed.error);
      if (!parsed.state || parsed.state !== options.state) {
        throw new Error("Invalid OAuth state in pasted redirect URL.");
      }
      if (!parsed.code) throw new Error("Missing authorization code in pasted redirect URL.");
      if (!finish({ ok: true, code: parsed.code, clientId: parsed.clientId })) {
        throw new Error("OAuth callback has already been processed.");
      }
    },
    close: () => {
      clearTimeout(timer);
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
    },
  };
}

function postForm(
  url: string,
  params: Record<string, string>,
  timeoutMs = TOKEN_TIMEOUT_MS,
  userAgent = DEFAULT_USER_AGENT,
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": userAgent,
      Accept: "application/json",
    },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function isInvalidGrant(bodyText: string): boolean {
  try {
    return (JSON.parse(bodyText) as { error?: unknown })?.error === "invalid_grant";
  } catch {
    return false;
  }
}

export async function exchangeChatGPTAuthorizationCode(params: {
  code: string;
  clientId: string;
  codeVerifier: string;
  redirectUri: string;
  tokenUrl?: string;
  userAgent?: string;
}): Promise<ChatGPTOAuthTokens> {
  const res = await postForm(
    params.tokenUrl ?? CHATGPT_TOKEN_URL,
    {
      grant_type: "authorization_code",
      client_id: params.clientId,
      code: params.code,
      code_verifier: params.codeVerifier,
      redirect_uri: params.redirectUri,
      resource: CHATGPT_API_BASE_URL,
    },
    TOKEN_TIMEOUT_MS,
    params.userAgent,
  );

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`ChatGPT token exchange failed (${res.status})${body ? `: ${body.slice(0, 200)}` : ""}`);
  }

  const json = (await res.json()) as TokenPayload;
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

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export async function verifyChatGPTIdToken(
  idToken: string,
  clientId: string,
  nonce: string,
  jwksUrl = CHATGPT_JWKS_URL,
  issuer = CHATGPT_ISSUER,
): Promise<{ sub: string; email?: string }> {
  try {
    let jwks = jwksCache.get(jwksUrl);
    if (!jwks) {
      jwks = createRemoteJWKSet(new URL(jwksUrl));
      jwksCache.set(jwksUrl, jwks);
    }
    const { payload } = await jwtVerify(idToken, jwks, {
      issuer,
      audience: clientId,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "nonce", "sub"],
    });
    if (typeof payload.sub !== "string" || !payload.sub.trim()) throw new Error("ID token subject is missing");
    if (payload.nonce !== nonce) throw new Error("ID token nonce does not match this sign-in attempt");
    return { sub: payload.sub, email: typeof payload.email === "string" ? payload.email : undefined };
  } catch (cause) {
    throw new Error(ERROR_MESSAGES.INVALID_ID_TOKEN, { cause });
  }
}

export async function refreshChatGPTToken(params: {
  refreshToken: string;
  clientId: string;
  tokenUrl?: string;
  userAgent?: string;
}): Promise<ChatGPTTokenRefreshResult> {
  try {
    const res = await postForm(
      params.tokenUrl ?? CHATGPT_TOKEN_URL,
      {
        grant_type: "refresh_token",
        client_id: params.clientId,
        refresh_token: params.refreshToken,
        resource: CHATGPT_API_BASE_URL,
      },
      TOKEN_TIMEOUT_MS,
      params.userAgent,
    );

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (isInvalidGrant(body)) {
        return { type: "expired", code: "invalid_grant", message: ERROR_MESSAGES.SIGN_IN_EXPIRED };
      }
      return { type: "failed", status: res.status, message: `ChatGPT token refresh failed: ${res.status}` };
    }

    const json = (await res.json()) as TokenPayload;
    if (!json.access_token || !json.refresh_token) {
      return { type: "failed", message: "ChatGPT refresh response was missing access or refresh token." };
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
    return { type: "failed", message: error instanceof Error ? error.message : String(error) };
  }
}

export async function revokeChatGPTToken(params: {
  refreshToken: string;
  clientId: string;
  revokeUrl?: string;
  userAgent?: string;
}): Promise<void> {
  const res = await postForm(
    params.revokeUrl ?? CHATGPT_REVOKE_URL,
    { token: params.refreshToken, token_type_hint: "refresh_token", client_id: params.clientId },
    REVOKE_TIMEOUT_MS,
    params.userAgent,
  );
  if (!res.ok) throw new Error(`Revocation failed: ${res.status}`);
}
