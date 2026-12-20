import { describe, it, expect } from "vitest";
import tuiPlugin from "../tui.js";

describe("OpenCode V2 TUI plugin", () => {
  it("registers keymap slash commands, opens status dialog, and debounces toasts", async () => {
    const commands: Array<{ id?: string; slash?: { name: string }; run: () => unknown }> = [];
    const toasts: Array<{ message: string; variant?: string }> = [];
    const alerts: Array<{ title: string; message: string }> = [];
    const listeners = new Map<string, (e: { data: Record<string, unknown> }) => void>();

    const cleanup = tuiPlugin.setup({
      options: {},
      client: {
        rpc: () => ({
          status: async () => ({
            strategy: "fill-first",
            reserveQuotaPercent: 3,
            totalAccounts: 1,
            readyCount: 1,
            reserveCount: 0,
            cooldownCount: 0,
            reauthCount: 0,
            aggregateCacheHitRatio7d: 0.8,
            aggregateRequests7d: 10,
            formatted: "ChatGPT Multi-Account Pool\nStrategy: fill-first · 3% reserve",
            accounts: [
              {
                index: 0,
                id: "a1",
                label: "alice@example.com",
                source: "opencode-native",
                authMode: "chatgpt-token-sharing",
                state: "active",
                remainingPercent: 80,
                usedPercent: 20,
                isEstimated: false,
                limitingWindow: "primary",
                resetAt: null,
                requests5h: 10,
                inputTokens5h: 1000,
                cachedTokens5h: 800,
                outputTokens5h: 200,
                cacheHitRatio5h: 0.8,
                activeSessions: 1,
              },
            ],
          }),
          switchAccount: async () => ({ ok: true, message: "Switched" }),
          setStrategy: async () => ({ ok: true, strategy: "fill-first", reserveQuotaPercent: 3, message: "Updated" }),
          resetCooldowns: async () => ({ ok: true, cleared: 1, message: "Cleared" }),
          events: {
            on: (name: string, handler: (e: { data: Record<string, unknown> }) => void) => {
              listeners.set(name, handler);
              return () => listeners.delete(name);
            },
          },
        }),
      },
      ui: {
        toast: { show: (t: { message: string; variant?: string }) => toasts.push(t) },
        dialog: {
          alert: async (a: { title: string; message: string }) => {
            alerts.push(a);
          },
          select: async () => undefined,
          prompt: async () => undefined,
        },
      },
      keymap: {
        layer: (factory: () => { commands: typeof commands }) => {
          commands.push(...factory().commands);
        },
      },
    } as never);

    expect(commands.map((c) => c.slash?.name)).toEqual([
      "chatgpt-status",
      "chatgpt-switch",
      "chatgpt-strategy",
    ]);

    // Trigger status command -> shows formatted alert dialog.
    commands[0].run();
    await new Promise((r) => setTimeout(r, 10));
    expect(alerts).toHaveLength(1);
    expect(alerts[0].message).toContain("fill-first");

    // Identical toast events within 5s are debounced.
    listeners.get("accountSwitched")?.({
      data: { from: "a1", to: "a2", reason: "fill-first-next", remainingPercent: 95 },
    });
    listeners.get("accountSwitched")?.({
      data: { from: "a1", to: "a2", reason: "fill-first-next", remainingPercent: 95 },
    });
    expect(toasts).toHaveLength(1);

    if (typeof cleanup === "function") cleanup();
    expect(listeners.size).toBe(0);
  });
});
