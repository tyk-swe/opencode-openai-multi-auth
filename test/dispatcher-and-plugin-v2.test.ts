import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AccountManager } from "../lib/accounts/manager.js";
import { QuotaTracker } from "../lib/quota/tracker.js";
import { RequestDispatcher } from "../lib/request/dispatcher.js";
import { SessionBindingStore } from "../lib/session-bindings.js";
import v2Plugin from "../index.js";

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
});

describe("OpenCode V2 plugin setup()", () => {
  const prevHome = process.env.HOME;
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "opencode-v2-plugin-test-"));
    process.env.HOME = tempHome;
  });

  afterEach(() => {
    process.env.HOME = prevHome;
    rmSync(tempHome, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("registers hooks, tools, commands, RPC, leaves API key requests untouched, and cleans up", async () => {
    const hooks = new Map<string, (event: Record<string, unknown>) => Promise<void> | void>();
    const toolsAdded: string[] = [];
    const commandsAdded: string[] = [];
    let rpcHandlers: Record<string, (input: unknown) => Promise<unknown>> = {};
    let rpcDisposed = false;

    const ctx = {
      options: { strategy: "fill-first", reserveQuotaPercent: 3 },
      integration: {
        get: async () => ({
          data: {
            connections: [
              {
                type: "credential",
                id: "cred_key",
                label: "OpenAI API Key",
                method: "key",
              },
            ],
          },
        }),
        connection: {
          active: async () => ({
            type: "credential",
            id: "cred_key",
            label: "OpenAI API Key",
            method: "key",
          }),
          resolve: async () => undefined,
        },
      },
      credential: { activate: async () => {} },
      session: {
        hook: async (name: string, cb: (event: Record<string, unknown>) => Promise<void> | void) => {
          hooks.set(name, cb);
        },
        get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID }),
        synthetic: async () => {},
      },
      rpc: {
        register: async (_def: unknown, handlers: typeof rpcHandlers) => {
          rpcHandlers = handlers;
          return {
            dispose: async () => {
              rpcDisposed = true;
            },
            events: { emit: async () => {} },
          };
        },
      },
      event: {
        subscribe: async function* ({ signal }: { signal: AbortSignal }) {
          await new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      },
      tool: {
        transform: async (cb: (editor: { add: (t: { name: string }) => void }) => void) => {
          cb({ add: (t) => toolsAdded.push(t.name) });
        },
      },
      command: {
        transform: async (cb: (editor: { add: (c: { name: string }) => void }) => void) => {
          cb({ add: (c) => commandsAdded.push(c.name) });
        },
      },
    };

    const cleanup = await v2Plugin.setup(ctx as never);

    expect(toolsAdded).toContain("chatgpt-status");
    expect(toolsAdded).toContain("codex-status");
    expect(toolsAdded).toContain("chatgpt-switch");
    expect(toolsAdded).toContain("chatgpt-strategy");
    expect(commandsAdded).toContain("chatgpt-status");
    expect(commandsAdded).toContain("chatgpt-switch");
    expect(commandsAdded).toContain("chatgpt-strategy");

    // API key request passes straight through untouched.
    const httpEvent: Record<string, unknown> = {
      sessionID: "ses_api",
      model: { id: "gpt-5.5" },
      request: new Request("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { Authorization: "Bearer sk-test-key" },
        body: "{}",
      }),
      response: undefined,
    };
    await hooks.get("http.request")!(httpEvent);
    expect(httpEvent.response).toBeUndefined();

    // RPC status reflects default fill-first 3% reserve.
    const status = (await rpcHandlers.status({})) as {
      strategy: string;
      reserveQuotaPercent: number;
    };
    expect(status.strategy).toBe("fill-first");
    expect(status.reserveQuotaPercent).toBe(3);

    // Cleanup disposes RPC registration cleanly.
    if (typeof cleanup === "function") await cleanup();
    expect(rpcDisposed).toBe(true);
  });
});
