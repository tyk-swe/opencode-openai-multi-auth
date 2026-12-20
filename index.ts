/**
 * opencode-openai-multi-auth v6
 *
 * Dual-export entrypoint supporting:
 * - OpenCode V2 (`default.id` + `default.setup(ctx)`) using `@opencode/plugin`
 * - OpenCode V1 (`default.server` + named `OpenAIAuthPlugin`) using `@opencode-ai/plugin`
 *
 * Guarantees zero coding-quality degradation:
 * - Uses OpenCode's official "Sign in with ChatGPT" (`chatgpt-token-sharing`) OAuth flow
 * - Never rewrites system prompts, instructions, tools, or `Content-Encoding: zstd` bodies
 * - Never silently downgrades models
 * - Defaults to `fill-first` leaving 3% quota reserve before switching
 */

import { Plugin as V2Plugin } from "@opencode/plugin";
type V2Context = V2Plugin.Context;
type ConnectionInfo = Awaited<ReturnType<V2Context["integration"]["get"]>>["data"]["connections"][number];
type CredentialConnectionInfo = Extract<ConnectionInfo, { type: "credential" }>;
import { tool as v1Tool, type Plugin as V1Plugin, type PluginInput } from "@opencode-ai/plugin";
import type { Auth } from "@opencode-ai/sdk";
import {
  AccountManager,
  type NativeConnectionSnapshot,
  type NativeTokenResolver,
} from "./lib/accounts/index.js";
import {
  buildChatGPTAuthorizeUrl,
  decodeJWT,
  exchangeChatGPTAuthorizationCode,
  generatePkce,
  generateRandomToken,
  parseChatGPTRedirectInput,
  startEphemeralLoopbackServer,
  verifyChatGPTIdToken,
} from "./lib/auth/auth.js";
import { openBrowserUrl } from "./lib/auth/browser.js";
import { TtlCache } from "./lib/cache/ttl-cache.js";
import {
  clampReservePercent,
  loadPluginConfig,
  normalizeStrategy,
  savePluginConfigPatch,
} from "./lib/config.js";
import {
  AUTH_LABELS,
  CHATGPT_API_BASE_URL,
  CHATGPT_METHOD_ID,
  DUMMY_API_KEY,
  ERROR_MESSAGES,
  INTEGRATION_ID,
  LEGACY_BROWSER_METHOD_ID,
  LEGACY_HEADLESS_METHOD_ID,
  PLUGIN_ID,
  PROVIDER_ID,
} from "./lib/constants.js";
import { logDebug } from "./lib/logger.js";
import { QuotaTracker } from "./lib/quota/tracker.js";
import { RequestDispatcher, type DispatchEvents } from "./lib/request/dispatcher.js";
import { SessionBindingStore } from "./lib/session-bindings.js";
import type { AuthMode } from "./lib/types.js";
import {
  buildPoolStatusSnapshot,
  type PoolStatusSnapshot,
} from "./lib/ui/status-formatter.js";
import { ChatGPTMultiAuthRpc } from "./rpc.js";

const SYNC_CACHE_TTL_MS = 10_000;
const AFFINITY_CACHE_TTL_MS = 5 * 60_000;

function extractModelFromBytes(
  bodyBytes: Uint8Array | undefined,
  contentType: string | null,
  contentEncoding: string | null,
): string | undefined {
  if (!bodyBytes || bodyBytes.byteLength === 0) return undefined;
  // Never decompress or mutate zstd/gzip-encoded payloads!
  if (contentEncoding && contentEncoding.toLowerCase() !== "identity") {
    return undefined;
  }
  if (!contentType || !contentType.toLowerCase().includes("json")) {
    return undefined;
  }
  // Only inspect reasonably sized JSON bodies for the `model` field.
  if (bodyBytes.byteLength > 2 * 1024 * 1024) return undefined;
  try {
    const text = new TextDecoder().decode(bodyBytes);
    const parsed = JSON.parse(text) as { model?: unknown };
    return typeof parsed?.model === "string" ? parsed.model : undefined;
  } catch {
    return undefined;
  }
}

function extractPromptCacheKeyFromBody(body: string | undefined): string | undefined {
  if (!body) return undefined;
  try {
    const parsed = JSON.parse(body) as { prompt_cache_key?: unknown };
    if (typeof parsed?.prompt_cache_key !== "string") return undefined;
    const key = parsed.prompt_cache_key.trim();
    return key.length > 0 ? key : undefined;
  } catch {
    return undefined;
  }
}

function isApiKeyCredentialActive(connection: ConnectionInfo | undefined): boolean {
  if (!connection) return false;
  if (connection.type === "env") return true;
  if (connection.type === "credential" && connection.method !== "oauth") return true;
  return false;
}

function extractCommandText(prompt: { readonly text?: string } | undefined): string {
  return typeof prompt?.text === "string" ? prompt.text.trim() : "";
}

async function resolveNativeSnapshot(
  ctx: V2Context,
  connection: CredentialConnectionInfo,
): Promise<NativeConnectionSnapshot | null> {
  if (connection.method !== "oauth") return null;

  let resolved: Awaited<ReturnType<typeof ctx.integration.connection.resolve>> | undefined;
  try {
    resolved = await Promise.race([
      ctx.integration.connection.resolve(connection),
      new Promise<undefined>((_, reject) =>
        setTimeout(() => reject(new Error("Credential resolve timed out")), 15_000),
      ),
    ]);
  } catch {
    return {
      credentialId: connection.id,
      label: connection.label,
      authMode: "chatgpt-token-sharing",
      needsAuth: true,
    };
  }

  if (!resolved || resolved.type !== "oauth") return null;

  const meta = (resolved.metadata ?? {}) as Record<string, unknown>;
  const methodID = String(resolved.methodID ?? "");
  const isLegacy =
    methodID === LEGACY_BROWSER_METHOD_ID || methodID === LEGACY_HEADLESS_METHOD_ID;
  const authMode: AuthMode =
    !isLegacy && (methodID === CHATGPT_METHOD_ID || typeof meta.clientID === "string")
      ? "chatgpt-token-sharing"
      : "codex-legacy";

  return {
    credentialId: connection.id,
    label: connection.label,
    authMode,
    clientId: typeof meta.clientID === "string" ? meta.clientID : undefined,
    email: typeof meta.email === "string" ? meta.email : undefined,
    accountId: typeof meta.accountID === "string" ? meta.accountID : undefined,
    scopes: Array.isArray(meta.scopes)
      ? meta.scopes.filter((s): s is string => typeof s === "string")
      : undefined,
    access: resolved.access,
    refresh: resolved.refresh,
    expires: resolved.expires,
    needsAuth: connection.status?.status === "needs_auth",
  };
}

/**
 * OpenCode V2 Promise Plugin setup.
 */
async function setupV2(ctx: V2Context) {
  const cfg = loadPluginConfig(ctx.options as Record<string, unknown>);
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
  const dispatcher = new RequestDispatcher({
    accountManager,
    quotaTracker,
    sessionBindings,
  });

  await accountManager.loadFromDisk();
  await accountManager.importFromOpenCodeAuth();
  sessionBindings.loadFromDisk();
  quotaTracker.ensureLoaded();

  const affinityCache = new TtlCache<string, string>({
    maxEntries: 500,
    ttlMs: AFFINITY_CACHE_TTL_MS,
  });

  const connectionMap = new Map<string, CredentialConnectionInfo>();
  let lastSyncAt = 0;
  let syncInflight: Promise<void> | null = null;
  let activeIsApiKey = false;

  const syncOpenAIConnections = async (force = false): Promise<void> => {
    const now = Date.now();
    if (!force && now - lastSyncAt < SYNC_CACHE_TTL_MS) {
      return;
    }
    if (syncInflight) return syncInflight;

    syncInflight = (async () => {
      try {
        const activeConn = await ctx.integration.connection.active(INTEGRATION_ID);
        activeIsApiKey = isApiKeyCredentialActive(activeConn);

        const res = await ctx.integration.get({ integrationID: INTEGRATION_ID });
        const oauthConns = res.data.connections.filter(
          (c): c is CredentialConnectionInfo =>
            c.type === "credential" && c.method === "oauth",
        );

        connectionMap.clear();
        const snapshots: NativeConnectionSnapshot[] = [];
        for (const conn of oauthConns) {
          connectionMap.set(conn.id, conn);
          const snap = await resolveNativeSnapshot(ctx, conn);
          if (snap) snapshots.push(snap);
        }

        const changed = accountManager.syncNativeConnections(snapshots);
        if (changed) {
          await accountManager.saveToDisk();
        }
        lastSyncAt = Date.now();
      } catch (err) {
        logDebug("Failed to sync OpenAI connections", err);
      } finally {
        syncInflight = null;
      }
    })();

    return syncInflight;
  };

  const nativeResolver: NativeTokenResolver = async (credentialId: string) => {
    let conn = connectionMap.get(credentialId);
    if (!conn) {
      await syncOpenAIConnections(true);
      conn = connectionMap.get(credentialId);
    }
    if (!conn) return null;

    const resolved = await Promise.race([
      ctx.integration.connection.resolve(conn),
      new Promise<undefined>((_, reject) =>
        setTimeout(() => reject(new Error("Credential resolve timed out")), 15_000),
      ),
    ]);
    if (!resolved || resolved.type !== "oauth") return null;

    const meta = (resolved.metadata ?? {}) as Record<string, unknown>;
    return {
      access: resolved.access,
      refresh: resolved.refresh,
      expires: resolved.expires,
      clientId: typeof meta.clientID === "string" ? meta.clientID : undefined,
      email: typeof meta.email === "string" ? meta.email : undefined,
      accountId: typeof meta.accountID === "string" ? meta.accountID : undefined,
      scopes: Array.isArray(meta.scopes)
        ? meta.scopes.filter((s): s is string => typeof s === "string")
        : undefined,
    };
  };

  await syncOpenAIConnections(true);

  const getStatus = (): PoolStatusSnapshot =>
    buildPoolStatusSnapshot(accountManager, quotaTracker, sessionBindings);

  const performSwitch = async (target: string) => {
    await syncOpenAIConnections(true);
    const trimmed = target.trim();
    if (!trimmed) {
      return {
        ok: false,
        message: "Provide an account number, email, label, or ID.",
      };
    }

    const account = accountManager.findAccount(trimmed);
    if (!account) {
      return {
        ok: false,
        message: `Account "${trimmed}" not found. Run /chatgpt-status to list connected accounts.`,
      };
    }

    accountManager.clearCooldowns(account.id);
    quotaTracker.clearCooldown(account.id);
    accountManager.setActiveAccount(account.id);
    await accountManager.saveToDisk();

    if (account.source === "opencode-native" && account.nativeCredentialId) {
      try {
        await ctx.credential.activate({ credentialID: account.nativeCredentialId });
      } catch {
        // Non-fatal: plugin routing already honors the selected active account.
      }
    }

    const label = accountManager.formatLabel(account);
    return {
      ok: true,
      activeAccountId: account.id,
      activeLabel: label,
      message: `Switched active account to ${label}.`,
    };
  };

  const performSetStrategy = async (
    rawStrategy: string,
    reserveQuotaPercent?: number,
  ) => {
    const normalized = normalizeStrategy(rawStrategy);
    if (!normalized) {
      const current = accountManager.getConfig();
      return {
        ok: false,
        strategy: current.accountSelectionStrategy,
        reserveQuotaPercent: current.reserveQuotaPercent,
        message: `Invalid strategy "${rawStrategy}". Choose: fill-first, sticky, round-robin, hybrid.`,
      };
    }

    const clampedReserve =
      reserveQuotaPercent !== undefined
        ? clampReservePercent(reserveQuotaPercent)
        : accountManager.getConfig().reserveQuotaPercent;

    accountManager.setStrategy(normalized, clampedReserve);
    savePluginConfigPatch(cfg.configFilePath, {
      strategy: normalized,
      reserveQuotaPercent: clampedReserve,
    });

    return {
      ok: true,
      strategy: normalized,
      reserveQuotaPercent: clampedReserve,
      message: `Strategy set to ${normalized} (${clampedReserve}% reserve).`,
    };
  };

  const performResetCooldowns = async (target?: string) => {
    if (target) {
      const account = accountManager.findAccount(target);
      if (!account) {
        return {
          ok: false,
          cleared: 0,
          message: `Account "${target}" not found.`,
        };
      }
      accountManager.clearCooldowns(account.id);
      quotaTracker.clearCooldown(account.id);
      await accountManager.saveToDisk();
      return {
        ok: true,
        cleared: 1,
        message: `Cleared cooldowns for ${accountManager.formatLabel(account)}.`,
      };
    }

    const cleared = accountManager.clearCooldowns();
    for (const acc of accountManager.getAllAccounts()) {
      quotaTracker.clearCooldown(acc.id);
    }
    await accountManager.saveToDisk();
    return {
      ok: true,
      cleared,
      message: `Cleared cooldowns for ${cleared} account(s).`,
    };
  };

  // Register RPC endpoints for TUI companion plugin.
  const rpcRegistration = await ctx.rpc.register(ChatGPTMultiAuthRpc, {
    status: async () => getStatus(),
    switchAccount: async (input) =>
      performSwitch(String((input as { target?: unknown }).target ?? "")),
    setStrategy: async (input) => {
      const data = input as { strategy?: unknown; reserveQuotaPercent?: unknown };
      return performSetStrategy(
        String(data.strategy ?? ""),
        typeof data.reserveQuotaPercent === "number" ? data.reserveQuotaPercent : undefined,
      );
    },
    resetCooldowns: async (input) => {
      const data = input as { target?: unknown };
      return performResetCooldowns(typeof data.target === "string" ? data.target : undefined);
    },
  });

  const dispatchEvents: DispatchEvents = {
    onAccountSwitched: (info) => {
      void rpcRegistration.events
        .emit("accountSwitched", {
          from: info.from,
          to: info.to,
          reason: info.reason,
          remainingPercent: info.remainingPercent ?? null,
        })
        .catch(() => {});
    },
    onQuotaWarning: (info) => {
      void rpcRegistration.events.emit("quotaWarning", info).catch(() => {});
    },
    onRateLimited: (info) => {
      void rpcRegistration.events
        .emit("rateLimited", {
          account: info.account,
          retryAfterMs: info.retryAfterMs,
          ...(info.switchedTo ? { switchedTo: info.switchedTo } : {}),
        })
        .catch(() => {});
    },
    onReauthRequired: (info) => {
      void rpcRegistration.events.emit("reauthRequired", info).catch(() => {});
    },
    onPoolExhausted: (info) => {
      void rpcRegistration.events
        .emit("poolExhausted", {
          totalAccounts: info.totalAccounts,
          earliestResetMs: info.earliestResetMs ?? null,
        })
        .catch(() => {});
    },
  };

  // Watch OpenCode integration updates in background so newly added accounts appear immediately.
  const eventAbort = new AbortController();
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        signal: eventAbort.signal,
        types: ["integration.updated", "credential.switched"],
      } as Parameters<typeof ctx.event.subscribe>[0])) {
        if (event.type === "integration.updated" || String(event.type).startsWith("credential.")) {
          await syncOpenAIConnections(true);
        }
      }
    } catch {
      // Aborted on plugin unload.
    }
  })();

  // Intercept OpenAI HTTP requests without touching prompts, tools, models, or zstd bodies.
  await ctx.session.hook(
    "http.request",
    async (event) => {
      await syncOpenAIConnections(false);

      // Leave OpenAI API key / env-var connections completely untouched.
      if (activeIsApiKey) return;

      // Only manage the pool when at least one OAuth account is known.
      if (accountManager.getAccountCount() === 0) return;

      const req = event.request;
      const headers = new Headers(req.headers);

      // If OpenCode somehow attached a raw sk-... API key header, do not intercept.
      const authHeader = headers.get("authorization") ?? "";
      if (/^Bearer\s+sk-/i.test(authHeader)) return;

      // Read raw request bytes ONCE so failover retries send byte-for-byte identical payloads.
      let bodyBytes: Uint8Array | undefined;
      if (req.body && req.method.toUpperCase() !== "GET" && req.method.toUpperCase() !== "HEAD") {
        const buffer = await req.clone().arrayBuffer();
        bodyBytes = new Uint8Array(buffer);
      }

      // Resolve session affinity ID (matches OpenCode's SessionAffinity: parentID ?? fork.sessionID ?? id).
      const affinityId = await affinityCache
        .getOrLoad(event.sessionID, async () => {
          const session = await ctx.session.get({ sessionID: event.sessionID });
          const s = session as {
            id?: string;
            parentID?: string;
            fork?: { sessionID?: string };
          };
          return s.parentID ?? s.fork?.sessionID ?? event.sessionID;
        })
        .catch(() => event.sessionID);

      const model =
        event.model?.id ??
        extractModelFromBytes(
          bodyBytes,
          headers.get("content-type"),
          headers.get("content-encoding"),
        );

      event.response = await dispatcher.dispatch({
        url: req.url,
        method: req.method,
        headers,
        bodyBytes,
        model,
        sessionId: event.sessionID,
        affinityId,
        nativeResolver,
        events: dispatchEvents,
      });
    },
    { providerID: PROVIDER_ID },
  );

  // Stop retry loops immediately when ALL accounts in the pool are genuinely exhausted.
  await ctx.session.hook(
    "retry",
    (event) => {
      const body = event.error?.response?.body ?? "";
      if (
        body.includes("all_accounts_exhausted") ||
        body.includes("subscription_sharing_unsupported_capability") ||
        body.includes("subscription_sharing_route_not_supported")
      ) {
        event.decision = { retry: false };
      }
    },
    { providerID: PROVIDER_ID },
  );

  // Register tools (`chatgpt-status`, `codex-status` alias, `chatgpt-switch`, `chatgpt-strategy`).
  await ctx.tool.transform((tools) => {
    const statusExecute = async () => {
      await syncOpenAIConnections(true);
      const snap = getStatus();
      return { content: snap.formatted };
    };

    tools.add({
      name: "chatgpt-status",
      description:
        "Show all connected ChatGPT accounts, quota bars, fill-first reserve state, and prompt-cache hit ratios.",
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: statusExecute,
    });

    tools.add({
      name: "codex-status",
      description:
        "Alias for chatgpt-status. Show connected ChatGPT accounts and usage status.",
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: statusExecute,
    });

    tools.add({
      name: "chatgpt-switch",
      description:
        "Switch the active ChatGPT account or reset temporary cooldowns.",
      input: {
        type: "object",
        properties: {
          target: {
            type: "string",
            description: "Account number (1-based), email, label, ID, or 'reset' to clear cooldowns.",
          },
        },
        required: ["target"],
        additionalProperties: false,
      },
      execute: async (input) => {
        const target = String((input as { target?: unknown }).target ?? "").trim();
        if (target.toLowerCase() === "reset") {
          const res = await performResetCooldowns();
          return { content: res.message };
        }
        const res = await performSwitch(target);
        return { content: res.message };
      },
    });

    tools.add({
      name: "chatgpt-strategy",
      description:
        "View or change the multi-account selection strategy (fill-first, sticky, round-robin, hybrid) and reserve quota %.",
      input: {
        type: "object",
        properties: {
          strategy: {
            type: "string",
            description: "One of: fill-first, sticky, round-robin, hybrid.",
          },
          reserveQuotaPercent: {
            type: "number",
            description: "Percentage of quota to leave before switching (default 3, range 0-50).",
          },
        },
        additionalProperties: false,
      },
      execute: async (input) => {
        const raw = input as { strategy?: string; reserveQuotaPercent?: number };
        if (!raw.strategy && raw.reserveQuotaPercent === undefined) {
          const current = accountManager.getConfig();
          return {
            content: `Current strategy: ${current.accountSelectionStrategy} (${current.reserveQuotaPercent}% reserve)`,
          };
        }
        const res = await performSetStrategy(
          raw.strategy ?? accountManager.getConfig().accountSelectionStrategy,
          raw.reserveQuotaPercent,
        );
        return { content: res.message };
      },
    });
  });

  // Register slash commands for non-TUI clients as well.
  await ctx.command.transform((commands) => {
    const showStatus = async (invocation: { sessionID: Parameters<typeof ctx.session.synthetic>[0]["sessionID"] }) => {
      await syncOpenAIConnections(true);
      const snap = getStatus();
      await ctx.session.synthetic({
        sessionID: invocation.sessionID,
        text: snap.formatted,
        description: "ChatGPT account pool status",
        resume: false,
      });
    };

    commands.add({
      name: "chatgpt-status",
      description: "Show connected ChatGPT accounts, quota bars, and cache hit ratios.",
      execute: showStatus,
    });

    commands.add({
      name: "codex-status",
      description: "Alias for /chatgpt-status.",
      execute: showStatus,
    });

    commands.add({
      name: "chatgpt-switch",
      description: "Switch active ChatGPT account or reset cooldowns (/chatgpt-switch <#|email|reset>).",
      execute: async (invocation) => {
        const arg = extractCommandText(invocation.prompt);
        const message =
          !arg
            ? `${getStatus().formatted}\n\nUsage: /chatgpt-switch <number|email|reset>`
            : arg.toLowerCase() === "reset"
              ? (await performResetCooldowns()).message
              : (await performSwitch(arg)).message;
        await ctx.session.synthetic({
          sessionID: invocation.sessionID,
          text: message,
          description: "ChatGPT switch account",
          resume: false,
        });
      },
    });

    commands.add({
      name: "chatgpt-strategy",
      description: "View or change selection strategy (/chatgpt-strategy <fill-first|sticky|round-robin|hybrid> [reserve%]).",
      execute: async (invocation) => {
        const arg = extractCommandText(invocation.prompt);
        const parts = arg.split(/\s+/).filter(Boolean);
        let message: string;
        if (parts.length === 0) {
          const current = accountManager.getConfig();
          message = `Current strategy: ${current.accountSelectionStrategy} · ${current.reserveQuotaPercent}% reserve\nUsage: /chatgpt-strategy <fill-first|sticky|round-robin|hybrid> [reserve%]`;
        } else {
          const reserve = parts[1] !== undefined ? Number(parts[1]) : undefined;
          const res = await performSetStrategy(
            parts[0],
            Number.isFinite(reserve) ? reserve : undefined,
          );
          message = res.message;
        }
        await ctx.session.synthetic({
          sessionID: invocation.sessionID,
          text: message,
          description: "ChatGPT strategy",
          resume: false,
        });
      },
    });
  });

  // Clean teardown on plugin reload/unload.
  return async () => {
    eventAbort.abort();
    await rpcRegistration.dispose().catch(() => {});
    quotaTracker.dispose();
    sessionBindings.dispose();
  };
}

/**
 * OpenCode V1 legacy plugin compatibility entrypoint (`server()`).
 * Upgraded to use the new official "Sign in with ChatGPT" (`chatgpt-token-sharing`)
 * flow, `fill-first` (3% reserve), and zero-degradation request forwarding.
 */
export const OpenAIAuthPlugin: V1Plugin = async ({ client }: PluginInput) => {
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
  const dispatcher = new RequestDispatcher({
    accountManager,
    quotaTracker,
    sessionBindings,
  });

  await accountManager.loadFromDisk();
  await accountManager.importFromOpenCodeAuth();
  sessionBindings.loadFromDisk();
  quotaTracker.ensureLoaded();

  let lastToastAt = 0;
  let lastToastKey = "";
  const toast = async (
    message: string,
    variant: "info" | "warning" | "error" | "success" = "info",
    key = message,
  ) => {
    if (cfg.quietMode) return;
    const now = Date.now();
    if (key === lastToastKey && now - lastToastAt < 5_000) return;
    lastToastKey = key;
    lastToastAt = now;
    try {
      await client.tui.showToast({ body: { message, variant } });
    } catch {
      // Ignore toast errors in headless runs.
    }
  };

  const dispatchEvents: DispatchEvents = {
    onAccountSwitched: ({ from, to, reason }) => {
      void toast(`Switched ${from} → ${to} (${reason})`, "info", `sw:${to}`);
    },
    onQuotaWarning: ({ account, remainingPercent, reservePercent }) => {
      void toast(
        `${account} down to ${remainingPercent.toFixed(0)}% (≤${reservePercent}% reserve)`,
        "warning",
        `qw:${account}`,
      );
    },
    onRateLimited: ({ account, retryAfterMs, switchedTo }) => {
      const mins = Math.max(1, Math.ceil(retryAfterMs / 60_000));
      const suffix = switchedTo ? ` → ${switchedTo}` : "";
      void toast(`${account} limited (${mins}m)${suffix}`, "warning", `rl:${account}`);
    },
    onReauthRequired: ({ account }) => {
      void toast(`${account} needs sign-in again.`, "error", `re:${account}`);
    },
  };

  const startV1OAuth = async (manualOnly: boolean) => {
    const pkce = await generatePkce();
    const state = generateRandomToken();
    const nonce = generateRandomToken();
    const hostId = accountManager.getHostId();
    const reconnect = accountManager.findReconnectTarget();
    const savedClientId = reconnect?.clientId;

    const completeExchange = async (
      code: string,
      returnedClientId: string | undefined,
      redirectUri: string,
    ) => {
      if (savedClientId && returnedClientId && returnedClientId !== savedClientId) {
        throw new Error(ERROR_MESSAGES.CLIENT_ID_MISMATCH);
      }
      const clientId = savedClientId ?? returnedClientId;
      if (!clientId) {
        throw new Error(ERROR_MESSAGES.MISSING_CLIENT_ID);
      }
      const tokens = await exchangeChatGPTAuthorizationCode({
        code,
        clientId,
        codeVerifier: pkce.verifier,
        redirectUri,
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
      return {
        type: "success" as const,
        access: tokens.access,
        refresh: tokens.refresh,
        expires: tokens.expires,
        email: verified.email,
      };
    };

    const server = await startEphemeralLoopbackServer({ state });
    const url = buildChatGPTAuthorizeUrl({
      redirectUri: server.redirectUri,
      pkce,
      state,
      nonce,
      hostId,
      savedClientId,
      loginHint: reconnect?.email,
    });

    if (manualOnly) {
      server.close();
      return {
        url,
        method: "code" as const,
        instructions: AUTH_LABELS.INSTRUCTIONS_MANUAL,
        callback: async (input: string) => {
          const parsed = parseChatGPTRedirectInput(input);
          if (!parsed.code || parsed.state !== state) {
            return { type: "failed" as const };
          }
          try {
            const result = await completeExchange(
              parsed.code,
              parsed.clientId,
              server.redirectUri,
            );
            return {
              type: "success" as const,
              access: result.access,
              refresh: result.refresh,
              expires: result.expires,
            };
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
            const result = await completeExchange(
              cb.code,
              cb.clientId,
              server.redirectUri,
            );
            cb.respond(undefined, result.email);
            return {
              type: "success" as const,
              access: result.access,
              refresh: result.refresh,
              expires: result.expires,
            };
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

  return {
    auth: {
      provider: PROVIDER_ID,
      async loader(getAuth: () => Promise<Auth>) {
        const auth = await getAuth();
        if (auth.type !== "oauth") return {};

        if (accountManager.getAccountCount() === 0) {
          const decoded = decodeJWT(auth.access);
          const profile = decoded?.["https://api.openai.com/profile"];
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
            const req = input instanceof Request ? input : new Request(String(input), init);
            const headers = new Headers(init?.headers ?? req.headers);
            let bodyBytes: Uint8Array | undefined;
            let bodyText: string | undefined;

            if (typeof init?.body === "string") {
              bodyText = init.body;
              bodyBytes = new TextEncoder().encode(init.body);
            } else if (init?.body instanceof Uint8Array) {
              bodyBytes = init.body;
            } else if (req.body && req.method.toUpperCase() !== "GET") {
              bodyBytes = new Uint8Array(await req.clone().arrayBuffer());
            }

            const sessionKey =
              extractPromptCacheKeyFromBody(bodyText) ??
              headers.get("session-id") ??
              undefined;
            const model = extractModelFromBytes(
              bodyBytes,
              headers.get("content-type"),
              headers.get("content-encoding"),
            );

            return dispatcher.dispatch({
              url: req.url,
              method: req.method,
              headers,
              bodyBytes,
              model,
              sessionId: sessionKey,
              affinityId: sessionKey,
              events: dispatchEvents,
            });
          },
        };
      },
      methods: [
        {
          label: AUTH_LABELS.OAUTH,
          type: "oauth" as const,
          authorize: () => startV1OAuth(false),
        },
        {
          label: AUTH_LABELS.OAUTH_ADD,
          type: "oauth" as const,
          authorize: () => startV1OAuth(false),
        },
        {
          label: AUTH_LABELS.OAUTH_MANUAL,
          type: "oauth" as const,
          authorize: () => startV1OAuth(true),
        },
        {
          label: AUTH_LABELS.API_KEY,
          type: "api" as const,
        },
      ],
    },
    tool: {
      "chatgpt-status": v1Tool({
        description: "List all connected ChatGPT accounts and quota status.",
        args: {},
        async execute() {
          return buildPoolStatusSnapshot(accountManager, quotaTracker, sessionBindings).formatted;
        },
      }),
      "codex-status": v1Tool({
        description: "Alias for chatgpt-status.",
        args: {},
        async execute() {
          return buildPoolStatusSnapshot(accountManager, quotaTracker, sessionBindings).formatted;
        },
      }),
    },
  };
};

export default {
  ...V2Plugin.define({
    id: PLUGIN_ID,
    setup: setupV2,
  }),
  server: OpenAIAuthPlugin,
};
