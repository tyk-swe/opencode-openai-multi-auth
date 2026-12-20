/** OpenCode owns the credentials, model catalog and all model-facing context. */
import type { Plugin } from "@opencode/plugin";
import { AccountManager, type ManagedAccount, type NativeConnectionSnapshot, type NativeTokenResolver } from "./accounts/index.js";
import { loadPluginConfig, normalizeStrategy } from "./config.js";
import { CHATGPT_METHOD_ID, INTEGRATION_ID, LEGACY_BROWSER_METHOD_ID, LEGACY_HEADLESS_METHOD_ID, PROVIDER_ID } from "./constants.js";
import { withTimeout } from "./format.js";
import { logDebug } from "./logger.js";
import { QuotaTracker } from "./quota/tracker.js";
import { RequestDispatcher, type DispatchRequestInput } from "./request/dispatcher.js";
import { requestAuthMode } from "./request/fetch-helpers.js";
import { SessionBindingStore } from "./session-bindings.js";
import { POOL_ID, PROFILE_METHOD, rotationProfile } from "./ui/connection.js";
import { buildPoolStatusSnapshot } from "./ui/status-formatter.js";

type Context = Plugin.Context;
type Connection = Awaited<ReturnType<Context["integration"]["get"]>>["data"]["connections"][number];
type Credential = Extract<Connection, { type: "credential" }>;

const isOAuth = (c?: Connection): c is Credential =>
  c?.type === "credential" && c.method === "oauth" && !c.experimental?.identity;

async function snapshot(ctx: Context, conn: Credential): Promise<NativeConnectionSnapshot | undefined> {
  const value = await withTimeout(ctx.integration.connection.resolve(conn), 15_000, "Credential resolve");
  if (value?.type !== "oauth") return;
  const sharing = value.methodID === CHATGPT_METHOD_ID;
  if (!sharing && value.methodID !== LEGACY_BROWSER_METHOD_ID && value.methodID !== LEGACY_HEADLESS_METHOD_ID) return;
  const meta = value.metadata;
  return {
    credentialId: conn.id,
    label: conn.label,
    authMode: sharing ? "chatgpt-token-sharing" : "codex-legacy",
    access: value.access,
    expires: value.expires,
    email: typeof meta?.email === "string" ? meta.email : undefined,
    clientId: typeof meta?.clientID === "string" ? meta.clientID : undefined,
    accountId: typeof meta?.accountID === "string" ? meta.accountID : undefined,
    needsAuth: !value.access || conn.status?.status === "needs_auth",
  };
}

export async function setupV2(ctx: Context) {
  const options = ctx.options as Record<string, unknown>;
  const cfg = loadPluginConfig(options);
  // Never import a stale V1 token into an OpenCode-managed pool. V2 only
  // stores quota and affinity locally. Credentials always come from the host.
  const manager = new AccountManager(cfg);
  const bindings = new SessionBindingStore();
  bindings.loadFromDisk();
  const tracker = new QuotaTracker();
  tracker.ensureLoaded();
  const dispatcher = new RequestDispatcher({ accountManager: manager, quotaTracker: tracker, sessionBindings: bindings });
  const connections = new Map<string, Credential>();
  let nativeID: string | undefined;
  let lastSync = 0;
  let syncing: Promise<void> | undefined;
  let disposed = false;
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  const status = () => {
    const view = buildPoolStatusSnapshot(manager, tracker, bindings);
    if (!nativeID && view.accounts.length) view.formatted += "\nRotation paused. Select an OpenAI OAuth account.";
    if (options.strategy !== undefined || options.reserveQuotaPercent !== undefined ||
        process.env.OPENCODE_OPENAI_STRATEGY || process.env.OPENCODE_OPENAI_RESERVE_PERCENT) {
      view.formatted += "\nExplicit plugin options and environment variables override profile settings.";
    }
    return view;
  };
  let displayed = "";
  const updateDisplay = () => {
    if (disposed || reloadTimer) return;
    reloadTimer = setTimeout(() => {
      reloadTimer = undefined;
      if (!disposed && status().formatted !== displayed) {
        void ctx.integration.reload().catch((error) => logDebug("Could not update account stats", error));
      }
    }, 350);
    reloadTimer.unref?.();
  };

  const readProfile = async () => {
    const profile = await ctx.integration.connection.active(POOL_ID);
    const value = profile?.type === "credential" && profile.method === "external"
      ? await ctx.integration.connection.resolve(profile) : undefined;
    const metadata = value?.type === "external" && value.methodID === PROFILE_METHOD ? value.metadata : undefined;
    const settings = loadPluginConfig({
      strategy: normalizeStrategy(metadata?.strategy),
      reserveQuotaPercent: typeof metadata?.reserve === "number" ? metadata.reserve : undefined,
      ...options,
    });
    manager.setStrategy(settings.accountSelectionStrategy, settings.reserveQuotaPercent);
    const target = metadata?.reset;
    if (profile?.type !== "credential" || typeof target !== "string" || target === "none") return;
    // Reset is an action, not a standing instruction to ignore rate limits.
    const key = "reset:" + profile.id;
    if (await ctx.storage.get(key)) return;
    for (const account of manager.getAllAccounts()) {
      if (target !== "all" && account.id !== target) continue;
      manager.clearCooldowns(account.id);
      tracker.clearCooldown(account.id);
    }
    tracker.flushSync();
    await ctx.storage.set(key, true);
  };

  const sync = async () => {
    const { data } = await ctx.integration.get({ integrationID: INTEGRATION_ID });
    const active = await ctx.integration.connection.active(INTEGRATION_ID);
    const oauth = data.connections.filter(isOAuth);
    const results = await Promise.all(oauth.map(async (conn): Promise<NativeConnectionSnapshot | undefined> => {
      try {
        return await snapshot(ctx, conn);
      } catch {
        // An unavailable account must not block the others or trigger a second refresh.
        const previous = manager.getAllAccounts().find((a) => a.nativeCredentialId === conn.id);
        return { credentialId: conn.id, label: conn.label, authMode: previous?.authMode ?? "chatgpt-token-sharing", needsAuth: true } as const;
      }
    }));
    connections.clear();
    for (const c of oauth) connections.set(c.id, c);
    manager.syncNativeConnections(results.filter((s): s is NativeConnectionSnapshot => !!s));
    const selected = isOAuth(active) ? active.id : undefined;
    if (selected !== nativeID) {
      nativeID = selected;
      const account = manager.getAllAccounts().find((a) => a.nativeCredentialId === selected);
      if (account && selected) {
        bindings.selectNative(selected);
        manager.setActiveAccount(account.id);
      }
    }
    await readProfile();
    lastSync = Date.now();
  };

  const syncConnections = async (force = false) => {
    if (syncing) {
      await syncing;
      if (!force) return;
    }
    if (!force && Date.now() - lastSync < 10_000) return;
    syncing ??= sync().finally(() => { syncing = undefined; });
    await syncing;
  };

  const nativeResolver: NativeTokenResolver = async (id) => {
    const conn = connections.get(id);
    if (!conn) return null;
    const resolved = await snapshot(ctx, conn);
    return resolved?.access && !resolved.needsAuth ? { ...resolved, access: resolved.access } : null;
  };

  await syncConnections(true).catch((error) => logDebug("Initial OpenAI sync failed", error));
  await ctx.integration.transform((editor) => {
    const view = status();
    displayed = view.formatted;
    editor.update(POOL_ID, (entry) => { entry.name = "ChatGPT Accounts"; });
    editor.method.update({ integrationID: POOL_ID, method: rotationProfile(view) });
  });

  // Reflect rolling windows and cooldown expiry even while no requests are made.
  const refreshDisplay = setInterval(updateDisplay, 60_000);
  refreshDisplay.unref?.();
  const abort = new AbortController();
  void (async () => {
    for await (const event of ctx.event.subscribe({
      signal: abort.signal,
      types: ["credential.updated", "credential.switched"],
    })) {
      if (event.data.integrationID !== INTEGRATION_ID && event.data.integrationID !== POOL_ID) continue;
      lastSync = 0;
      await syncConnections(true).then(updateDisplay).catch((error) => logDebug("Account sync failed", error));
    }
  })().catch((error) => { if (!disposed) logDebug("Account subscription ended", error); });

  const pending = new WeakMap<Request, { input: DispatchRequestInput; account: ManagedAccount }>();
  await ctx.session.hook("http.request", async (event) => {
    const { request } = event;
    const mode = requestAuthMode(request.url);
    if (event.response || !mode || request.headers.has("x-api-key")) return;
    const authorization = request.headers.get("authorization");
    if (!authorization || /^Bearer\s+sk-/i.test(authorization)) return;
    // Leave API keys, proxies, custom providers and already handled requests to OpenCode.
    try {
      const current = await ctx.integration.connection.active(INTEGRATION_ID);
      if (!isOAuth(current)) return;
      const known = manager.getAllAccounts().find((a) => a.nativeCredentialId === current.id);
      await syncConnections(current.id !== nativeID || authorization !== `Bearer ${known?.access}`);
      const active = manager.getAllAccounts().find((a) => a.nativeCredentialId === current.id);
      if (!active || active.authMode !== mode || authorization !== `Bearer ${active.access}`) return;
    } catch (error) {
      logDebug("Leaving request to OpenCode after sync failure", error);
      return;
    }
    request.signal.throwIfAborted();
    const input: DispatchRequestInput = {
      url: request.url,
      method: request.method,
      headers: request.headers,
      signal: request.signal,
      model: event.model.id,
      sessionId: event.sessionID,
      affinityId: request.headers.get("session-id") || event.sessionID,
      nativeResolver,
      authMode: mode,
      onUsage: updateDisplay,
    };
    const selected = await dispatcher.prepareNative(input);
    if (selected instanceof Response) event.response = selected;
    else pending.set(request, { input, account: selected });
  }, { providerID: PROVIDER_ID });

  await ctx.session.hook("http.response", async (event) => {
    const entry = pending.get(event.request);
    if (!entry) return;
    pending.delete(event.request);
    event.response = await dispatcher.dispatch(entry.input, {
      account: entry.account, request: event.request, response: event.response,
    });
    updateDisplay();
  }, { providerID: PROVIDER_ID });

  await ctx.session.hook("retry", (event) => {
    if (event.error?.response?.body?.includes("all_accounts_exhausted")) event.decision = { retry: false };
  }, { providerID: PROVIDER_ID });

  return () => {
    disposed = true;
    abort.abort();
    clearInterval(refreshDisplay);
    if (reloadTimer) clearTimeout(reloadTimer);
    tracker.dispose();
    bindings.dispose();
  };
}
