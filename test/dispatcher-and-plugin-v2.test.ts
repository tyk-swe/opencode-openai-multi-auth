import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AccountManager } from "../lib/accounts/manager.js";
import { QuotaTracker } from "../lib/quota/tracker.js";
import { RequestDispatcher } from "../lib/request/dispatcher.js";
import { SessionBindingStore } from "../lib/session-bindings.js";

describe("RequestDispatcher (zero-degradation failover)", () => {
  let tempDir: string;
  let accountManager: AccountManager;
  let quotaTracker: QuotaTracker;
  let sessionBindings: SessionBindingStore;
  let dispatcher: RequestDispatcher;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "dispatcher-test-"));
    accountManager = new AccountManager(
      { accountSelectionStrategy: "fill-first", reserveQuotaPercent: 3 },
      { accountsFile: join(tempDir, "accounts.json") },
    );
    quotaTracker = new QuotaTracker(join(tempDir, "quota.json"));
    sessionBindings = new SessionBindingStore(join(tempDir, "bindings.json"));
    dispatcher = new RequestDispatcher({ accountManager, quotaTracker, sessionBindings });
  });

  afterEach(() => {
    quotaTracker.dispose();
    sessionBindings.dispose();
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("preserves binary/zstd bodies byte-for-byte across failover retries", async () => {
    await accountManager.addAccount({
      authMode: "chatgpt-token-sharing",
      clientId: "c1",
      email: "a1@example.com",
      refreshToken: "r1",
      accessToken: "token_1",
      expires: Date.now() + 3600_000,
    });
    await accountManager.addAccount({
      authMode: "chatgpt-token-sharing",
      clientId: "c2",
      email: "a2@example.com",
      refreshToken: "r2",
      accessToken: "token_2",
      expires: Date.now() + 3600_000,
    });

    const zstdPayload = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x58, 0x11, 0x22, 0x33]);
    const captured: Array<{ auth: string | null; encoding: string | null; bytes: number[] }> = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      const h = new Headers(init?.headers);
      const b = init?.body as Uint8Array;
      captured.push({
        auth: h.get("authorization"),
        encoding: h.get("content-encoding"),
        bytes: Array.from(b),
      });
      if (captured.length === 1) {
        return new Response(
          JSON.stringify({ error: { code: "subscription_sharing_usage_limit_exceeded" } }),
          { status: 429, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ id: "resp_ok" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const res = await dispatcher.dispatch({
      url: "https://api.openai.com/v1/responses",
      method: "POST",
      headers: new Headers({
        "Content-Type": "application/json",
        "Content-Encoding": "zstd",
      }),
      bodyBytes: zstdPayload,
      sessionId: "ses_1",
      affinityId: "root_1",
      fetchImpl: mockFetch,
    });

    expect(res.status).toBe(200);
    expect(captured).toHaveLength(2);
    expect(captured[0].auth).toBe("Bearer token_1");
    expect(captured[1].auth).toBe("Bearer token_2");
    expect(captured[0].encoding).toBe("zstd");
    expect(captured[1].encoding).toBe("zstd");
    expect(captured[0].bytes).toEqual(Array.from(zstdPayload));
    expect(captured[1].bytes).toEqual(Array.from(zstdPayload));
  });

  it("tries other accounts on model-unsupported without silently downgrading the model", async () => {
    await accountManager.addAccount({
      authMode: "chatgpt-token-sharing",
      clientId: "c1",
      email: "free@example.com",
      refreshToken: "r1",
      accessToken: "t1",
      expires: Date.now() + 3600_000,
    });
    await accountManager.addAccount({
      authMode: "chatgpt-token-sharing",
      clientId: "c2",
      email: "pro@example.com",
      refreshToken: "r2",
      accessToken: "t2",
      expires: Date.now() + 3600_000,
    });

    const modelsSent: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array));
      modelsSent.push(body.model);
      return new Response(
        JSON.stringify({ error: { code: "model_not_found", message: "model is not supported" } }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    };

    const res = await dispatcher.dispatch({
      url: "https://api.openai.com/v1/responses",
      method: "POST",
      headers: new Headers({ "Content-Type": "application/json" }),
      bodyBytes: new TextEncoder().encode(JSON.stringify({ model: "gpt-6.3-astra" })),
      model: "gpt-6.3-astra",
      fetchImpl: mockFetch,
    });

    // Original error returned verbatim; model NEVER downgraded.
    expect(res.status).toBe(400);
    expect(modelsSent).toEqual(["gpt-6.3-astra", "gpt-6.3-astra"]);
  });

  it("does NOT rotate accounts on non-account sharing capability errors", async () => {
    await accountManager.addAccount({
      authMode: "chatgpt-token-sharing",
      clientId: "c1",
      email: "a1@example.com",
      refreshToken: "r1",
      accessToken: "t1",
      expires: Date.now() + 3600_000,
    });
    await accountManager.addAccount({
      authMode: "chatgpt-token-sharing",
      clientId: "c2",
      email: "a2@example.com",
      refreshToken: "r2",
      accessToken: "t2",
      expires: Date.now() + 3600_000,
    });

    let calls = 0;
    const res = await dispatcher.dispatch({
      url: "https://api.openai.com/v1/responses",
      method: "POST",
      headers: new Headers({ "Content-Type": "application/json" }),
      bodyBytes: new TextEncoder().encode("{}"),
      fetchImpl: async () => {
        calls++;
        return new Response(
          JSON.stringify({ error: { code: "subscription_sharing_unsupported_capability" } }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    expect(res.status).toBe(400);
    expect(calls).toBe(1);
  });

  it("proactively switches on next turn once response brings active account to <=3% remaining", async () => {
    await accountManager.addAccount({
      authMode: "chatgpt-token-sharing",
      clientId: "c1",
      email: "a1@example.com",
      refreshToken: "r1",
      accessToken: "t1",
      expires: Date.now() + 3600_000,
    });
    await accountManager.addAccount({
      authMode: "chatgpt-token-sharing",
      clientId: "c2",
      email: "a2@example.com",
      refreshToken: "r2",
      accessToken: "t2",
      expires: Date.now() + 3600_000,
    });

    const warnings: Array<{ account: string; remainingPercent: number }> = [];
    const switches: Array<{ from: string; to: string }> = [];
    const usedTokens: string[] = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      usedTokens.push(auth);
      if (usedTokens.length === 1) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "x-codex-primary-used-percent": "97",
            "x-codex-primary-reset-at": String(Math.floor((Date.now() + 3600_000) / 1000)),
          },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const events = {
      onQuotaWarning: (info: { account: string; remainingPercent: number; reservePercent: number }) =>
        warnings.push(info),
      onAccountSwitched: (info: { from: string; to: string; reason: string }) =>
        switches.push(info),
    };

    await dispatcher.dispatch({
      url: "https://api.openai.com/v1/responses",
      method: "POST",
      headers: new Headers({ "Content-Type": "application/json" }),
      sessionId: "ses_affinity",
      affinityId: "ses_affinity",
      fetchImpl: mockFetch,
      events,
    });

    await dispatcher.dispatch({
      url: "https://api.openai.com/v1/responses",
      method: "POST",
      headers: new Headers({ "Content-Type": "application/json" }),
      sessionId: "ses_affinity",
      affinityId: "ses_affinity",
      fetchImpl: mockFetch,
      events,
    });

    expect(usedTokens).toEqual(["Bearer t1", "Bearer t2"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].remainingPercent).toBe(3);
    expect(switches).toHaveLength(1);
    expect(switches[0].from).toBe("a1@example.com");
    expect(switches[0].to).toBe("a2@example.com");
  });
  const input = () => ({
    url: "https://api.openai.com/v1/responses",
    method: "POST",
    model: "model-a",
    headers: new Headers(),
    sessionId: "s",
  });
  function addNative(...ids: string[]) {
    accountManager.syncNativeConnections(ids.map((id) => ({
      credentialId: id, label: id, access: id, authMode: "chatgpt-token-sharing",
      expires: Date.now() + 3600_000,
    })));
  }

  it("tries every account even when each of the first two needs a refresh", async () => {
    addNative("a", "b", "c");
    const calls: string[] = [];
    const result = await dispatcher.dispatch({
      ...input(),
      nativeResolver: async (id) => ({ access: id + "-refreshed" }),
      fetchImpl: async (_url, init) => {
        const token = new Headers(init?.headers).get("authorization")!.slice(7);
        calls.push(token);
        return new Response("{}", { status: token === "c" ? 200 : 401 });
      },
    });
    expect(calls).toEqual(["a", "a-refreshed", "b", "b-refreshed", "c"]);
    expect(result.status).toBe(200);
    expect(sessionBindings.get("s")).toBe("native:c");
  });

  it("does not retry a rejected token when native resolution returns it unchanged", async () => {
    addNative("a", "b");
    const calls: string[] = [];
    await dispatcher.dispatch({
      ...input(),
      nativeResolver: async (id) => ({ access: id }),
      fetchImpl: async (_url, init) => {
        calls.push(new Headers(init?.headers).get("authorization")!);
        return new Response("{}", { status: calls.at(-1) === "Bearer a" ? 401 : 200 });
      },
    });
    expect(calls).toEqual(["Bearer a", "Bearer b"]);
  });

  it("honors abort during fetch without retrying or binding a failed request", async () => {
    addNative("a", "b");
    const controller = new AbortController();
    const fetchImpl = vi.fn(async (_url, init) => {
      expect(init.signal).toBe(controller.signal);
      controller.abort();
      throw controller.signal.reason;
    });
    await expect(dispatcher.dispatch({ ...input(), signal: controller.signal, fetchImpl })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(accountManager.getAllAccounts()[0].consecutiveFailures).toBe(0);
    expect(sessionBindings.get("s")).toBeUndefined();
  });

  it("does not turn a network failure into a quota error", async () => {
    addNative("a");
    await expect(dispatcher.dispatch({ ...input(), fetchImpl: async () => { throw new Error("offline"); } })).rejects.toThrow("offline");
  });

  it("preserves the round-robin order across failover and scopes throughput limits to the model", async () => {
    addNative("a", "b", "c");
    accountManager.setStrategy("round-robin");
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls.push(new Headers(init?.headers).get("authorization")!);
      return calls.length === 1
        ? new Response('{"error":{"code":"rate_limit_exceeded"}}', { status: 429, headers: { "retry-after": "60" } })
        : new Response("{}");
    };
    await dispatcher.dispatch({ ...input(), fetchImpl });
    await dispatcher.dispatch({ ...input(), fetchImpl });
    await dispatcher.dispatch({ ...input(), model: "model-b", fetchImpl });
    expect(calls).toEqual(["Bearer a", "Bearer b", "Bearer c", "Bearer a"]);
    expect(quotaTracker.getEffectiveQuota("native:a").remainingPercent).toBeNull();
  });

  it("does not route a native sign-in through a different backend", async () => {
    addNative("a", "b");
    accountManager.getAllAccounts()[0].authMode = "codex-legacy";
    const fetchImpl = vi.fn(async () => new Response("{}"));
    await dispatcher.dispatch({ ...input(), authMode: "chatgpt-token-sharing", fetchImpl });
    expect(fetchImpl).toHaveBeenCalledWith(input().url, expect.objectContaining({
      headers: expect.any(Headers),
    }));
    expect(sessionBindings.get("s")).toBe("native:b");
  });

  it("does not invalidate credentials for a generic 403", async () => {
    addNative("a", "b");
    const fetchImpl = vi.fn(async () => new Response("Forbidden", { status: 403 }));
    expect((await dispatcher.dispatch({ ...input(), fetchImpl })).status).toBe(403);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(accountManager.getAllAccounts().some((a) => a.expired)).toBe(false);
  });
});
