import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";

describe("OpenCode connection UI and transparent HTTP hook", () => {
  let home: string;
  let cleanup: (() => void) | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "opencode-native-"));
    vi.stubEnv("HOME", home);
    vi.resetModules();
  });
  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  async function setup() {
    const { default: plugin } = await import("../index.js");
    const credentials = ["A", "B"].map((id) => ({ id, type: "credential", method: "oauth", label: id }));
    let active = credentials[0];
    let profile: Record<string, unknown> | undefined;
    let form: any;
    let transform: any;
    const hooks = new Map<string, (event: any) => Promise<void>>();
    const selections: string[] = [];
    const methods: string[] = [];
    const records = new Map<string, unknown>();
    let wake: ((event: unknown) => void) | undefined;
    const editor = {
      update: (id: string, cb: any) => { expect(id).toBe("chatgpt-accounts"); cb({}); },
      method: { update: (entry: any) => {
        methods.push(entry.integrationID);
        form = entry.method.form;
      } },
    };
    // There is deliberately no tool, command, model, RPC, TUI, or prompt API.
    cleanup = await plugin.setup({
      options: {},
      storage: {
        get: async (k: string) => records.get(k),
        set: async (k: string, v: unknown) => records.set(k, v),
      },
      integration: {
        transform: async (cb: any) => { transform = cb; cb(editor); },
        reload: async () => transform(editor),
        get: async () => ({ data: { connections: credentials } }),
        connection: {
          active: async (id: string) => id === "openai" ? active : profile && { type: "credential", id: "rotation", method: "external" },
          resolve: async ({ id }: { id: string }) => id === "rotation"
            ? { type: "external", methodID: "rotation", metadata: profile }
            : { type: "oauth", methodID: "chatgpt-token-sharing", access: "fake-" + id, refresh: "secret-" + id,
              expires: Date.now() + 3600_000, metadata: { email: id + "@example.invalid" } },
        },
      },
      event: { subscribe: async function* ({ signal }: { signal: AbortSignal }) {
        while (!signal.aborted) {
          const event = await new Promise((resolve) => {
            wake = resolve;
            signal.addEventListener("abort", () => resolve(null), { once: true });
          });
          if (event) yield event;
        }
      } },
      session: { hook: async (name: string, cb: any) => { hooks.set(name, cb); } },
    } as never);
    const send = async (options: { url?: string; auth?: string; body?: Uint8Array; response?: Response } = {}) => {
      const request = new Request(options.url ?? "https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          authorization: options.auth ?? "Bearer fake-" + active.id,
          "session-id": "root",
          "thread-id": "child",
          "x-client-request-id": "original",
          "content-type": "application/json",
          ...(options.body ? { "content-encoding": "zstd" } : {}),
        },
        body: options.body ?? "{}",
      });
      const event = { sessionID: "child", model: { id: "example" }, request, response: options.response };
      await hooks.get("http.request")!(event);
      if (!event.response && hooks.has("http.response") && request.url === "https://api.openai.com/v1/responses" &&
          !options.auth && active.method === "oauth") {
        expect(request.bodyUsed).toBe(false);
        event.response = await fetch(request.url, {
          method: request.method, headers: request.headers, signal: request.signal,
          body: new Uint8Array(await request.clone().arrayBuffer()),
        });
        await hooks.get("http.response")!(event);
      }
      return event;
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      selections.push(new Headers(init?.headers).get("authorization")!);
      return new Response("ok");
    });
    return {
      hooks, methods, send, fetchSpy, selections, credentials,
      get form() { return form; },
      select: (index: number) => { active = credentials[index]; },
      profile: (settings: Record<string, unknown>) => {
        profile = settings;
        wake!({ type: "credential.switched", data: { integrationID: "chatgpt-accounts" } });
      },
    };
  }

  it("uses a separate auth profile with read-only stats and no model-facing registrations", async () => {
    const app = await setup();
    expect([...app.hooks.keys()]).toEqual(["http.request", "http.response", "retry"]);
    expect(app.methods).toEqual(["chatgpt-accounts"]);
    expect(app.form[0].description).toContain("2/2 ready");
    expect(app.form[0].description).toContain("A@example.invalid");
    expect(JSON.stringify(app.form)).not.toMatch(/secret-|fake-|chatgpt-switch/);
    expect(app.form.map((field: any) => field.key)).toEqual(["reserve", "strategy", "reset"]);
    expect(existsSync(join(home, ".config/opencode/openai-accounts.json"))).toBe(false);
    app.profile({ strategy: "round-robin", reserve: 8, reset: "none" });
    await vi.waitFor(() => expect(app.form[0].description).toContain("round-robin · 8%"), { timeout: 2000 });
    await app.send();
    await app.send();
    expect(app.selections).toEqual(["Bearer fake-A", "Bearer fake-B"]);
  });

  it("respects native account switching in a previously bound session", async () => {
    const app = await setup();
    await app.send();
    app.select(1);
    await app.send();
    app.select(0);
    await app.send();
    expect(app.selections).toEqual(["Bearer fake-A", "Bearer fake-B", "Bearer fake-A"]);
  });

  it("leaves API keys, foreign credentials, custom bases and completed requests untouched", async () => {
    const app = await setup();
    for (const options of [
      { auth: "Bearer sk-example" }, { auth: "Bearer another-plugin" },
      { url: "https://proxy.example.invalid/v1/responses" },
      { url: "http://api.openai.com/v1/responses" },
      { url: "https://api.openai.com:8443/v1/responses" },
      { url: "https://chatgpt.com/backend-api/codex/responses" },
    ]) {
      const e = await app.send(options);
      expect(e.request.bodyUsed).toBe(false);
      expect(e.response).toBeUndefined();
    }
    const response = new Response("already handled");
    expect((await app.send({ response })).response).toBe(response);
    app.credentials[0].method = "key";
    expect((await app.send()).response).toBeUndefined();
    expect(app.fetchSpy).not.toHaveBeenCalled();
  });

  it("retains model, reasoning, tools, body bytes, affinity and the cancellation signal on failover", async () => {
    const app = await setup();
    const raw = Buffer.from(JSON.stringify({ model: "example", reasoning: { effort: "high" },
      input: [{ role: "developer", content: "exact instructions" }], tools: [{ type: "function", name: "read" }] }));
    const body = zlib.zstdCompressSync ? zlib.zstdCompressSync(raw) : Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x11]);
    app.fetchSpy.mockResolvedValueOnce(new Response("{}", { status: 429 }));
    const event = await app.send({ body });
    expect(app.fetchSpy).toHaveBeenCalledTimes(2);
    for (const [i, [url, init]] of app.fetchSpy.mock.calls.entries()) {
      expect(url).toBe(event.request.url);
      expect(init?.signal).toBe(event.request.signal);
      expect(Buffer.from(init!.body as Uint8Array)).toEqual(body);
      const expected = new Headers(event.request.headers);
      expected.set("authorization", "Bearer fake-" + (i ? "B" : "A"));
      expect(Object.fromEntries(new Headers(init?.headers))).toEqual(Object.fromEntries(expected));
    }
  });
});
