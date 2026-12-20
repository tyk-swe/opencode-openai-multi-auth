import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AccountManager } from "../lib/accounts/manager.js";
import { TtlCache } from "../lib/cache/ttl-cache.js";

describe("AccountManager (V2 storage, single-flight refresh, native sync)", () => {
  let tempDir: string;
  let accountsFile: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "acct-mgr-test-"));
    accountsFile = join(tempDir, "openai-accounts.json");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("migrates v1 accounts storage to v2 without losing accounts", async () => {
    writeFileSync(
      accountsFile,
      JSON.stringify({
        version: 1,
        activeAccountIndex: 1,
        accounts: [
          {
            index: 0,
            email: "one@example.com",
            addedAt: 100,
            parts: { refreshToken: "rt_1" },
            rateLimitResets: {},
            consecutiveFailures: 0,
          },
          {
            index: 1,
            email: "two@example.com",
            addedAt: 200,
            parts: { refreshToken: "rt_2" },
            rateLimitResets: {},
            consecutiveFailures: 0,
          },
        ],
      }),
    );

    const mgr = new AccountManager({}, { accountsFile });
    await mgr.loadFromDisk();

    expect(mgr.getAccountCount()).toBe(2);
    expect(mgr.getActiveAccount()?.email).toBe("two@example.com");

    const saved = JSON.parse(readFileSync(accountsFile, "utf-8"));
    expect(saved.version).toBe(2);
    expect(saved.accounts).toHaveLength(2);
  });

  it("deduplicates concurrent token refreshes (single-flight)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return new Response(
        JSON.stringify({
          access_token: "fresh_access",
          refresh_token: "fresh_refresh",
          expires_in: 3600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const mgr = new AccountManager({}, { accountsFile });
    const account = await mgr.addAccount({
      authMode: "chatgpt-token-sharing",
      clientId: "oaiapp_1",
      email: "alice@example.com",
      refreshToken: "old_refresh",
      accessToken: "old_access",
      expires: Date.now() - 10_000,
    });

    const results = await Promise.all([
      mgr.ensureValidToken(account),
      mgr.ensureValidToken(account),
      mgr.ensureValidToken(account),
    ]);

    expect(results).toEqual([true, true, true]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(account.access).toBe("fresh_access");
    expect(account.parts.refreshToken).toBe("fresh_refresh");
  });

  it("serializes rotating refresh tokens between independent managers", async () => {
    const a = new AccountManager({}, { accountsFile });
    const b = new AccountManager({}, { accountsFile });
    const first = await a.addAccount({
      authMode: "chatgpt-token-sharing", clientId: "one", refreshToken: "r1", accessToken: "a1", expires: 1,
    });
    await b.loadFromDisk();
    const second = b.getActiveAccount()!;
    const refresh = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return Response.json({ access_token: "a2", refresh_token: "r2", expires_in: 3600 });
    });
    expect(await Promise.all([a.ensureValidToken(first), b.ensureValidToken(second)])).toEqual([true, true]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(first.access).toBe("a2");
    expect(second.parts.refreshToken).toBe("r2");
    await b.ensureValidToken(second, { forceRefresh: true });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("does not lose concurrent additions or restore a removed account", async () => {
    const a = new AccountManager({}, { accountsFile });
    const b = new AccountManager({}, { accountsFile });
    const one = await a.addAccount({ authMode: "codex-legacy", refreshToken: "first" });
    await b.addAccount({ authMode: "codex-legacy", refreshToken: "second" });
    await a.saveToDisk();
    expect(a.getAccountCount()).toBe(2);
    await a.removeAndRevokeAccount(one.id);
    await b.saveToDisk();
    expect(b.getAccountCount()).toBe(1);
    expect(b.getActiveAccount()?.parts.refreshToken).toBe("second");
  });

  it("keeps different client registrations separate for the same user", async () => {
    const mgr = new AccountManager({}, { accountsFile });
    for (const clientId of ["one", "two"]) {
      await mgr.addAccount({ authMode: "chatgpt-token-sharing", clientId, subject: "same", refreshToken: clientId });
    }
    expect(mgr.getAccountCount()).toBe(2);
  });

  it("keeps an invalid credential out of rotation until the native token changes", () => {
    const mgr = new AccountManager({}, { accountsFile });
    const c = { credentialId: "1", authMode: "chatgpt-token-sharing" as const, label: "test", access: "old", needsAuth: false };
    mgr.syncNativeConnections([c]);
    mgr.recordExpired(mgr.getActiveAccount()!, "rejected");
    mgr.syncNativeConnections([c]);
    expect(mgr.getActiveAccount()?.expired).toBe(true);
    mgr.syncNativeConnections([{ ...c, access: "new" }]);
    expect(mgr.getActiveAccount()?.expired).toBe(false);
  });

  it("syncs native OpenCode connections without writing refresh tokens to disk", async () => {
    const mgr = new AccountManager({}, { accountsFile });
    const changed = mgr.syncNativeConnections([
      {
        credentialId: "cred_1",
        label: "Alice",
        authMode: "chatgpt-token-sharing",
        clientId: "oaiapp_alice",
        email: "alice@example.com",
        access: "secret_access",
        refresh: "secret_refresh",
        expires: Date.now() + 3600_000,
      },
    ]);
    expect(changed).toBe(true);
    await mgr.saveToDisk();

    const diskText = readFileSync(accountsFile, "utf-8");
    expect(diskText).not.toContain("secret_access");
    expect(diskText).not.toContain("secret_refresh");
    expect(mgr.getAccountCount()).toBe(1);
  });

  it("marks account expired on invalid_grant and returns it as reconnect target", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const mgr = new AccountManager({}, { accountsFile });
    const account = await mgr.addAccount({
      authMode: "chatgpt-token-sharing",
      clientId: "oaiapp_expired",
      email: "expired@example.com",
      refreshToken: "rt_dead",
      accessToken: "at_dead",
      expires: 1,
    });

    const ok = await mgr.ensureValidToken(account);
    expect(ok).toBe(false);
    expect(account.expired).toBe(true);
    expect(mgr.getExpiredClientIds()).toContain("oaiapp_expired");
    expect(mgr.findReconnectTarget("expired@example.com")?.clientId).toBe("oaiapp_expired");
  });
});

describe("TtlCache (LRU + TTL + SWR + single-flight)", () => {
  it("evicts least recently used entries and deduplicates inflight loaders", async () => {
    const cache = new TtlCache<string, number>({
      maxEntries: 2,
      ttlMs: 1000,
      staleWhileRevalidateMs: 5000,
    });

    cache.set("a", 1);
    cache.set("b", 2);
    expect(cache.get("a")).toBe(1); // touch a
    cache.set("c", 3); // evicts b
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(1);
    expect(cache.get("c")).toBe(3);

    let calls = 0;
    const loader = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      return 42;
    };
    const [r1, r2] = await Promise.all([
      cache.getOrLoad("k", loader),
      cache.getOrLoad("k", loader),
    ]);
    expect(r1).toBe(42);
    expect(r2).toBe(42);
    expect(calls).toBe(1);
  });
});
