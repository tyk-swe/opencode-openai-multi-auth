/**
 * OpenCode V1 legacy plugin adapter (`server()`).
 * Uses the same latest `chatgpt-token-sharing` OAuth flow, fill-first (3% reserve),
 * and zero-degradation request dispatcher as V2.
 */

import type { AuthHook, Plugin as V1Plugin } from "@opencode-ai/plugin";
import type { Auth } from "@opencode-ai/sdk";
import { AccountManager } from "./accounts/index.js";
import {
  buildChatGPTAuthorizeUrl,
  decodeJWT,
  exchangeChatGPTAuthorizationCode,
  generatePkce,
  generateRandomToken,
  parseChatGPTRedirectInput,
  startEphemeralLoopbackServer,
  verifyChatGPTIdToken,
} from "./auth/auth.js";
import { openBrowserUrl } from "./auth/browser.js";
import { loadPluginConfig, normalizeStrategy, savePluginConfigPatch } from "./config.js";
import { AUTH_LABELS, CHATGPT_API_BASE_URL, DUMMY_API_KEY, ERROR_MESSAGES, PROVIDER_ID } from "./constants.js";
import { extractModelFromBytes } from "./request/fetch-helpers.js";
import { QuotaTracker } from "./quota/tracker.js";
import { RequestDispatcher } from "./request/dispatcher.js";
import { SessionBindingStore } from "./session-bindings.js";
import { buildPoolStatusSnapshot } from "./ui/status-formatter.js";

function extractPromptCacheKey(body: string | undefined): string | undefined {
  if (!body) return undefined;
  try {
    const key = (JSON.parse(body) as { prompt_cache_key?: unknown })?.prompt_cache_key;
    return typeof key === "string" && key.trim() ? key.trim() : undefined;
  } catch {
    return undefined;
  }
}

export const OpenAIAuthPlugin: V1Plugin = async () => {
  const cfg = loadPluginConfig();
  const accountManager = new AccountManager({
    accountSelectionStrategy: cfg.accountSelectionStrategy,
    reserveQuotaPercent: cfg.reserveQuotaPercent,
    debug: cfg.debug,
    quietMode: cfg.quietMode,
    pidOffsetEnabled: cfg.pidOffsetEnabled,
    proactiveRefreshThresholdMs: cfg.proactiveRefreshThresholdMs,
    perModelRateLimits: cfg.perModelRateLimits,
  });
  const quotaTracker = new QuotaTracker();
  const sessionBindings = new SessionBindingStore();
  const dispatcher = new RequestDispatcher({ accountManager, quotaTracker, sessionBindings });

  await accountManager.loadFromDisk();
  accountManager.syncNativeConnections([]);
  await accountManager.importFromOpenCodeAuth();
  sessionBindings.loadFromDisk(Date.now(), accountManager.getAllAccounts().map((a) => a.id));
  quotaTracker.ensureLoaded();

  const startV1OAuth = async (manualOnly: boolean, add = false) => {
    const pkce = await generatePkce();
    const state = generateRandomToken();
    const nonce = generateRandomToken();
    const reconnect = add ? undefined : accountManager.findReconnectTarget();
    const savedClientId = reconnect?.clientId;
    const server = await startEphemeralLoopbackServer({ state });
    const url = buildChatGPTAuthorizeUrl({
      redirectUri: server.redirectUri,
      pkce,
      state,
      nonce,
      hostId: accountManager.getHostId(),
      savedClientId,
      loginHint: reconnect?.email,
    });

    const complete = async (code: string, returnedClientId: string | undefined) => {
      if (savedClientId && returnedClientId && returnedClientId !== savedClientId) {
        throw new Error(ERROR_MESSAGES.CLIENT_ID_MISMATCH);
      }
      const clientId = savedClientId ?? returnedClientId;
      if (!clientId) throw new Error(ERROR_MESSAGES.MISSING_CLIENT_ID);
      const tokens = await exchangeChatGPTAuthorizationCode({
        code,
        clientId,
        codeVerifier: pkce.verifier,
        redirectUri: server.redirectUri,
      });
      const verified = await verifyChatGPTIdToken(tokens.idToken, clientId, nonce);
      await accountManager.addAccount({
        authMode: "chatgpt-token-sharing",
        clientId,
        subject: verified.sub,
        email: verified.email,
        scopes: tokens.scopes,
        refreshToken: tokens.refresh,
        accessToken: tokens.access,
        expires: tokens.expires,
      });
      return { type: "success" as const, access: tokens.access, refresh: tokens.refresh, expires: tokens.expires, email: verified.email };
    };

    if (manualOnly) {
      server.close();
      return {
        url,
        method: "code" as const,
        instructions: AUTH_LABELS.INSTRUCTIONS_MANUAL,
        callback: async (input: string) => {
          const parsed = parseChatGPTRedirectInput(input);
          if (!parsed.code || parsed.state !== state) return { type: "failed" as const };
          try {
            const { access, refresh, expires } = await complete(parsed.code, parsed.clientId);
            return { type: "success" as const, access, refresh, expires };
          } catch {
            return { type: "failed" as const };
          }
        },
      };
    }

    openBrowserUrl(url);
    return {
      url,
      method: "auto" as const,
      instructions: AUTH_LABELS.INSTRUCTIONS,
      callback: async () => {
        try {
          const cb = await server.waitForCallback();
          try {
            const result = await complete(cb.code, cb.clientId);
            cb.respond(undefined, result.email);
            return { type: "success" as const, access: result.access, refresh: result.refresh, expires: result.expires };
          } catch (err) {
            cb.respond(err instanceof Error ? err.message : "ChatGPT sign-in failed");
            return { type: "failed" as const };
          }
        } catch {
          return { type: "failed" as const };
        } finally {
          server.close();
        }
      },
    };
  };

  const saved = accountManager.getAllAccounts().filter((a) => a.source === "plugin-store");
  const manage: AuthHook["methods"] = [];
  if (saved.length) {
    const view = buildPoolStatusSnapshot(accountManager, quotaTracker, sessionBindings);
    manage.push({
      type: "oauth",
      label: "Use a saved ChatGPT account · usage and rotation",
      prompts: [
        { type: "select", key: "account", message: view.formatted, options: saved.map((a) => ({
          value: a.id, label: accountManager.formatLabel(a), hint: a.expired ? "Reconnect first" : undefined,
        })) },
        { type: "select", key: "strategy", message: "Rotation strategy", options:
          ["fill-first", "sticky", "hybrid", "round-robin"].map((value) => ({ value, label: value })) },
        { type: "text", key: "reserve", message: "Reserve % (0–50)", placeholder: String(view.reserveQuotaPercent),
          validate: (v) => !v || (Number.isFinite(Number(v)) && +v >= 0 && +v <= 50) ? undefined : "Enter 0 to 50" },
        { type: "select", key: "reset", message: "Temporary cooldowns", options: [
          { label: "Keep", value: "none" }, { label: "Clear selected", value: "one" }, { label: "Clear all", value: "all" },
        ] },
      ],
      authorize: async (input = {}) => ({
        url: "",
        method: "auto",
        instructions: "Using an existing ChatGPT login.",
        callback: async () => {
          const account = saved.find((a) => a.id === input.account);
          const strategy = normalizeStrategy(input.strategy);
          const reserve = input.reserve ? Number(input.reserve) : view.reserveQuotaPercent;
          if (!account || !strategy || !Number.isFinite(reserve) || reserve < 0 || reserve > 50 ||
              !(await accountManager.ensureValidToken(account)) || !account.access) return { type: "failed" };
          if (input.reset === "one" || input.reset === "all") {
            const target = input.reset === "one" ? account.id : undefined;
            accountManager.clearCooldowns(target);
            for (const a of saved) if (!target || a.id === target) quotaTracker.clearCooldown(a.id);
            quotaTracker.flushSync();
          }
          savePluginConfigPatch(cfg.configFilePath, { strategy, reserveQuotaPercent: reserve });
          accountManager.setStrategy(strategy, reserve);
          accountManager.setActiveAccount(account.id);
          sessionBindings.clear();
          sessionBindings.saveToDisk();
          await accountManager.saveToDisk();
          return { type: "success", access: account.access, refresh: account.parts.refreshToken, expires: account.expires ?? 0 };
        },
      }),
    });
  }

  return {
    auth: {
      provider: PROVIDER_ID,
      async loader(getAuth: () => Promise<Auth>) {
        const auth = await getAuth();
        if (auth?.type !== "oauth") return {};
        if (accountManager.getAccountCount() === 0) {
          const profile = decodeJWT(auth.access)?.["https://api.openai.com/profile"];
          await accountManager.addAccount({
            authMode: "codex-legacy",
            email: typeof profile?.email === "string" ? profile.email : undefined,
            refreshToken: auth.refresh,
            accessToken: auth.access,
            expires: auth.expires,
          });
        }
        return {
          apiKey: DUMMY_API_KEY,
          baseURL: CHATGPT_API_BASE_URL,
          async fetch(input: Request | string | URL, init?: RequestInit): Promise<Response> {
            const req = new Request(input, init);
            const headers = req.headers;
            const bodyBytes = req.body ? new Uint8Array(await req.arrayBuffer()) : undefined;
            const text = typeof init?.body === "string" && !headers.has("content-encoding") ? init.body : undefined;
            const sessionKey = headers.get("session-id") ?? extractPromptCacheKey(text);
            return dispatcher.dispatch({
              url: req.url,
              method: req.method,
              headers,
              bodyBytes,
              model: extractModelFromBytes(bodyBytes, headers.get("content-type"), headers.get("content-encoding")),
              sessionId: sessionKey,
              affinityId: sessionKey,
              signal: req.signal,
              authMode: accountManager.getActiveAccount()?.authMode,
            });
          },
        };
      },
      methods: [
        { label: AUTH_LABELS.OAUTH, type: "oauth" as const, authorize: () => startV1OAuth(false) },
        { label: AUTH_LABELS.OAUTH_ADD, type: "oauth" as const, authorize: () => startV1OAuth(false, true) },
        { label: AUTH_LABELS.OAUTH_MANUAL, type: "oauth" as const, authorize: () => startV1OAuth(true) },
        ...manage,
        { label: AUTH_LABELS.API_KEY, type: "api" as const },
      ],
    },
  };
};
