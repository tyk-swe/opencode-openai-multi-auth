/**
 * OpenCode V2 Promise Plugin (`setup(ctx)`) for multi-account Sign in with ChatGPT.
 */

import type { Plugin as V2Plugin } from "@opencode/plugin";
import { AccountManager, type NativeConnectionSnapshot, type NativeTokenResolver } from "./accounts/index.js";
import { TtlCache } from "./cache/ttl-cache.js";
import { clampReservePercent, loadPluginConfig, normalizeStrategy, savePluginConfigPatch } from "./config.js";
import { CHATGPT_METHOD_ID, INTEGRATION_ID, LEGACY_BROWSER_METHOD_ID, LEGACY_HEADLESS_METHOD_ID, PROVIDER_ID } from "./constants.js";
import { withTimeout } from "./format.js";
import { logDebug } from "./logger.js";
import { QuotaTracker } from "./quota/tracker.js";
import { RequestDispatcher, type DispatchEvents } from "./request/dispatcher.js";
import { SessionBindingStore } from "./session-bindings.js";
import type { AuthMode } from "./types.js";
import { buildPoolStatusSnapshot } from "./ui/status-formatter.js";
import { ChatGPTMultiAuthRpc } from "../rpc.js";

type V2Context = V2Plugin.Context;
type ConnectionInfo = Awaited<ReturnType<V2Context["integration"]["get"]>>["data"]["connections"][number];
type CredConn = Extract<ConnectionInfo, { type: "credential" }>;

const SYNC_TTL_MS = 10_000;
const AFFINITY_TTL_MS = 5 * 60_000;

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

const isApiKeyConnection = (conn: ConnectionInfo | undefined): boolean =>
  Boolean(conn && (conn.type === "env" || (conn.type === "credential" && conn.method !== "oauth")));

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function extractOAuthFields(resolved: { access: string; refresh: string; expires: number; metadata?: unknown; methodID?: unknown }) {
  const meta = (resolved.metadata ?? {}) as Record<string, unknown>;
  const methodID = String(resolved.methodID ?? "");
  const isLegacy = methodID === LEGACY_BROWSER_METHOD_ID || methodID === LEGACY_HEADLESS_METHOD_ID;
  const authMode: AuthMode =
    !isLegacy && (methodID === CHATGPT_METHOD_ID || typeof meta.clientID === "string")
      ? "chatgpt-token-sharing"
      : "codex-legacy";
  return {
    authMode,
    access: resolved.access,
    refresh: resolved.refresh,
    expires: resolved.expires,
    clientId: str(meta.clientID),
    email: str(meta.email),
    accountId: str(meta.accountID),
    scopes: Array.isArray(meta.scopes) ? meta.scopes.filter((s): s is string => typeof s === "string") : undefined,
  };
}

async function resolveNativeSnapshot(ctx: V2Context, conn: CredConn): Promise<NativeConnectionSnapshot | null> {
  if (conn.method !== "oauth") return null;
  try {
    const resolved = await withTimeout(ctx.integration.connection.resolve(conn), 15_000, "Credential resolve");
    if (!resolved || resolved.type !== "oauth") return null;
    const f = extractOAuthFields(resolved);
    return { credentialId: conn.id, label: conn.label, ...f, needsAuth: conn.status?.status === "needs_auth" };
  } catch {
    return { credentialId: conn.id, label: conn.label, authMode: "chatgpt-token-sharing", needsAuth: true };
  }
}

export async function setupV2(ctx: V2Context) {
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
  const dispatcher = new RequestDispatcher({ accountManager, quotaTracker, sessionBindings });

  await accountManager.loadFromDisk();
  await accountManager.importFromOpenCodeAuth();
  sessionBindings.loadFromDisk();
  quotaTracker.ensureLoaded();

  const affinityCache = new TtlCache<string, string>({ maxEntries: 500, ttlMs: AFFINITY_TTL_MS });
  const connectionMap = new Map<string, CredConn>();
  let lastSyncAt = 0;
  let syncInflight: Promise<void> | null = null;
  let activeIsApiKey = false;

  const syncConnections = async (force = false): Promise<void> => {
    if (!force && Date.now() - lastSyncAt < SYNC_TTL_MS) return;
    if (syncInflight) return syncInflight;
    syncInflight = (async () => {
      try {
        activeIsApiKey = isApiKeyConnection(await ctx.integration.connection.active(INTEGRATION_ID));
        const res = await ctx.integration.get({ integrationID: INTEGRATION_ID });
        const oauthConns = res.data.connections.filter((c): c is CredConn => c.type === "credential" && c.method === "oauth");
        connectionMap.clear();
        const snapshots: NativeConnectionSnapshot[] = [];
        for (const conn of oauthConns) {
          connectionMap.set(conn.id, conn);
          const snap = await resolveNativeSnapshot(ctx, conn);
          if (snap) snapshots.push(snap);
        }
        if (accountManager.syncNativeConnections(snapshots)) await accountManager.saveToDisk();
        lastSyncAt = Date.now();
      } catch (err) {
        logDebug("Failed to sync OpenAI connections", err);
      } finally {
        syncInflight = null;
      }
    })();
    return syncInflight;
  };

  const nativeResolver: NativeTokenResolver = async (credentialId) => {
    let conn = connectionMap.get(credentialId);
    if (!conn) {
      await syncConnections(true);
      conn = connectionMap.get(credentialId);
    }
    if (!conn) return null;
    const resolved = await withTimeout(ctx.integration.connection.resolve(conn), 15_000, "Credential resolve");
    return resolved?.type === "oauth" ? extractOAuthFields(resolved) : null;
  };

  await syncConnections(true);

  const getStatus = () => buildPoolStatusSnapshot(accountManager, quotaTracker, sessionBindings);

  const performSwitch = async (target: string) => {
    await syncConnections(true);
    const trimmed = target.trim();
    if (!trimmed) return { ok: false, message: "Provide an account number, email, label, or ID." };
    const account = accountManager.findAccount(trimmed);
    if (!account) return { ok: false, message: `Account "${trimmed}" not found. Run /chatgpt-status to list connected accounts.` };
    accountManager.clearCooldowns(account.id);
    quotaTracker.clearCooldown(account.id);
    accountManager.setActiveAccount(account.id);
    await accountManager.saveToDisk();
    if (account.source === "opencode-native" && account.nativeCredentialId) {
      await ctx.credential.activate({ credentialID: account.nativeCredentialId }).catch(() => {});
    }
    const label = accountManager.formatLabel(account);
    return { ok: true, activeAccountId: account.id, activeLabel: label, message: `Switched active account to ${label}.` };
  };

  const performSetStrategy = async (raw: string, reserveQuotaPercent?: number) => {
    const strategy = normalizeStrategy(raw);
    const cur = accountManager.getConfig();
    if (!strategy) {
      return {
        ok: false,
        strategy: cur.accountSelectionStrategy,
        reserveQuotaPercent: cur.reserveQuotaPercent,
        message: `Invalid strategy "${raw}". Choose: fill-first, sticky, round-robin, hybrid.`,
      };
    }
    const reserve = reserveQuotaPercent !== undefined ? clampReservePercent(reserveQuotaPercent) : cur.reserveQuotaPercent;
    accountManager.setStrategy(strategy, reserve);
    savePluginConfigPatch(cfg.configFilePath, { strategy, reserveQuotaPercent: reserve });
    return { ok: true, strategy, reserveQuotaPercent: reserve, message: `Strategy set to ${strategy} (${reserve}% reserve).` };
  };

  const performResetCooldowns = async (target?: string) => {
    if (target) {
      const account = accountManager.findAccount(target);
      if (!account) return { ok: false, cleared: 0, message: `Account "${target}" not found.` };
      accountManager.clearCooldowns(account.id);
      quotaTracker.clearCooldown(account.id);
      await accountManager.saveToDisk();
      return { ok: true, cleared: 1, message: `Cleared cooldowns for ${accountManager.formatLabel(account)}.` };
    }
    const cleared = accountManager.clearCooldowns();
    for (const acc of accountManager.getAllAccounts()) quotaTracker.clearCooldown(acc.id);
    await accountManager.saveToDisk();
    return { ok: true, cleared, message: `Cleared cooldowns for ${cleared} account(s).` };
  };

  const rpc = await ctx.rpc.register(ChatGPTMultiAuthRpc, {
    status: async () => getStatus(),
    switchAccount: async (input) => performSwitch(String((input as { target?: unknown }).target ?? "")),
    setStrategy: async (input) => {
      const d = input as { strategy?: unknown; reserveQuotaPercent?: unknown };
      return performSetStrategy(String(d.strategy ?? ""), typeof d.reserveQuotaPercent === "number" ? d.reserveQuotaPercent : undefined);
    },
    resetCooldowns: async (input) => {
      const d = input as { target?: unknown };
      return performResetCooldowns(typeof d.target === "string" ? d.target : undefined);
    },
  });

  const emit = <K extends Parameters<typeof rpc.events.emit>[0]>(name: K, payload: Parameters<typeof rpc.events.emit>[1]) => {
    void rpc.events.emit(name, payload).catch(() => {});
  };
  const dispatchEvents: DispatchEvents = {
    onAccountSwitched: (info) => emit("accountSwitched", { ...info, remainingPercent: info.remainingPercent ?? null }),
    onQuotaWarning: (info) => emit("quotaWarning", info),
    onRateLimited: (info) => emit("rateLimited", info),
    onReauthRequired: (info) => emit("reauthRequired", info),
    onPoolExhausted: (info) => emit("poolExhausted", { ...info, earliestResetMs: info.earliestResetMs ?? null }),
  };

  const eventAbort = new AbortController();
  void (async () => {
    try {
      for await (const ev of ctx.event.subscribe({
        signal: eventAbort.signal,
        types: ["integration.updated", "credential.switched"],
      } as Parameters<typeof ctx.event.subscribe>[0])) {
        if (ev.type === "integration.updated" || String(ev.type).startsWith("credential.")) {
          await syncConnections(true);
        }
      }
    } catch {
      // Aborted on unload.
    }
  })();

  await ctx.session.hook(
    "http.request",
    async (event) => {
      await syncConnections(false);
      if (activeIsApiKey || accountManager.getAccountCount() === 0) return;

      const headers = new Headers(event.request.headers);
      if (/^Bearer\s+sk-/i.test(headers.get("authorization") ?? "")) return;

      const hasBody = event.request.body && !["GET", "HEAD"].includes(event.request.method.toUpperCase());
      const bodyBytes = hasBody ? new Uint8Array(await event.request.clone().arrayBuffer()) : undefined;
      const affinityId = await affinityCache
        .getOrLoad(event.sessionID, async () => {
          const s = (await ctx.session.get({ sessionID: event.sessionID })) as { parentID?: string; fork?: { sessionID?: string } };
          return s.parentID ?? s.fork?.sessionID ?? event.sessionID;
        })
        .catch(() => event.sessionID);

      event.response = await dispatcher.dispatch({
        url: event.request.url,
        method: event.request.method,
        headers,
        bodyBytes,
        model: event.model?.id ?? extractModelFromBytes(bodyBytes, headers.get("content-type"), headers.get("content-encoding")),
        sessionId: event.sessionID,
        affinityId,
        nativeResolver,
        events: dispatchEvents,
      });
    },
    { providerID: PROVIDER_ID },
  );

  await ctx.session.hook(
    "retry",
    (event) => {
      const body = event.error?.response?.body ?? "";
      if (/all_accounts_exhausted|subscription_sharing_unsupported_capability|subscription_sharing_route_not_supported/.test(body)) {
        event.decision = { retry: false };
      }
    },
    { providerID: PROVIDER_ID },
  );

  const statusTool = {
    description: "Show connected ChatGPT accounts, quota bars, fill-first reserve state, and cache hit ratios.",
    input: { type: "object" as const, properties: {}, additionalProperties: false },
    execute: async () => {
      await syncConnections(true);
      return { content: getStatus().formatted };
    },
  };

  await ctx.tool.transform((tools) => {
    tools.add({ name: "chatgpt-status", ...statusTool });
    tools.add({ name: "codex-status", ...statusTool, description: "Alias for chatgpt-status." });
    tools.add({
      name: "chatgpt-switch",
      description: "Switch the active ChatGPT account or reset temporary cooldowns.",
      input: {
        type: "object",
        properties: { target: { type: "string", description: "Account number (1-based), email, label, ID, or 'reset'." } },
        required: ["target"],
        additionalProperties: false,
      },
      execute: async (input) => {
        const target = String((input as { target?: unknown }).target ?? "").trim();
        return { content: (target.toLowerCase() === "reset" ? await performResetCooldowns() : await performSwitch(target)).message };
      },
    });
    tools.add({
      name: "chatgpt-strategy",
      description: "View or change selection strategy (fill-first, sticky, round-robin, hybrid) and reserve %.",
      input: {
        type: "object",
        properties: {
          strategy: { type: "string" },
          reserveQuotaPercent: { type: "number" },
        },
        additionalProperties: false,
      },
      execute: async (input) => {
        const d = input as { strategy?: string; reserveQuotaPercent?: number };
        if (!d.strategy && d.reserveQuotaPercent === undefined) {
          const c = accountManager.getConfig();
          return { content: `Current strategy: ${c.accountSelectionStrategy} (${c.reserveQuotaPercent}% reserve)` };
        }
        return { content: (await performSetStrategy(d.strategy ?? accountManager.getConfig().accountSelectionStrategy, d.reserveQuotaPercent)).message };
      },
    });
  });

  await ctx.command.transform((commands) => {
    const reply = (sessionID: Parameters<typeof ctx.session.synthetic>[0]["sessionID"], text: string, description: string) =>
      ctx.session.synthetic({ sessionID, text, description, resume: false });

    const showStatus = async (inv: { sessionID: Parameters<typeof ctx.session.synthetic>[0]["sessionID"] }) => {
      await syncConnections(true);
      await reply(inv.sessionID, getStatus().formatted, "ChatGPT account pool status");
    };

    commands.add({ name: "chatgpt-status", description: "Show connected ChatGPT accounts and quota bars.", execute: showStatus });
    commands.add({ name: "codex-status", description: "Alias for /chatgpt-status.", execute: showStatus });
    commands.add({
      name: "chatgpt-switch",
      description: "Switch active ChatGPT account or reset cooldowns (/chatgpt-switch <#|email|reset>).",
      execute: async (inv) => {
        const arg = typeof inv.prompt?.text === "string" ? inv.prompt.text.trim() : "";
        const text = !arg
          ? `${getStatus().formatted}\n\nUsage: /chatgpt-switch <number|email|reset>`
          : arg.toLowerCase() === "reset"
            ? (await performResetCooldowns()).message
            : (await performSwitch(arg)).message;
        await reply(inv.sessionID, text, "ChatGPT switch account");
      },
    });
    commands.add({
      name: "chatgpt-strategy",
      description: "View or change selection strategy (/chatgpt-strategy <strategy> [reserve%]).",
      execute: async (inv) => {
        const parts = (typeof inv.prompt?.text === "string" ? inv.prompt.text.trim() : "").split(/\s+/).filter(Boolean);
        const cur = accountManager.getConfig();
        const text =
          parts.length === 0
            ? `Current strategy: ${cur.accountSelectionStrategy} · ${cur.reserveQuotaPercent}% reserve\nUsage: /chatgpt-strategy <fill-first|sticky|round-robin|hybrid> [reserve%]`
            : (await performSetStrategy(parts[0], Number.isFinite(Number(parts[1])) ? Number(parts[1]) : undefined)).message;
        await reply(inv.sessionID, text, "ChatGPT strategy");
      },
    });
  });

  return async () => {
    eventAbort.abort();
    await rpc.dispose().catch(() => {});
    quotaTracker.dispose();
    sessionBindings.dispose();
  };
}
