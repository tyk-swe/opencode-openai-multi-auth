/**
 * OpenCode V2 TUI companion plugin (pure TS, no JSX transform required).
 * Provides debounced RPC toast notifications and `/chatgpt-status`, `/codex-status`,
 * `/chatgpt-switch`, and `/chatgpt-strategy` interactive dialogs.
 */

import type { Plugin } from "@opencode/plugin/tui";
import { formatDurationShort, formatStateBadge } from "./lib/format.js";
import {
  ChatGPTMultiAuthRpc,
  type RpcAccountSwitchedEvent,
  type RpcPoolExhaustedEvent,
  type RpcQuotaWarningEvent,
  type RpcRateLimitedEvent,
  type RpcReauthRequiredEvent,
  type RpcResetCooldownsResult,
  type RpcSetStrategyResult,
  type RpcStatusResult,
  type RpcSwitchResult,
} from "./rpc.js";

const TOAST_DEBOUNCE_MS = 5_000;

const tuiPlugin: Plugin.Definition = {
  id: "opencode-openai-multi-auth.tui",
  setup(context) {
    const quietMode = context.options.quiet === true;
    const rpc = context.client.rpc(ChatGPTMultiAuthRpc);
    let lastKey = "";
    let lastTime = 0;

    const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info", key = message, force = false) => {
      if (quietMode && !force) return;
      const now = Date.now();
      if (!force && key === lastKey && now - lastTime < TOAST_DEBOUNCE_MS) return;
      lastKey = key;
      lastTime = now;
      context.ui.toast.show({ message, variant });
    };

    const failToast = (label: string, err: unknown) =>
      toast(`${label}: ${err instanceof Error ? err.message : String(err)}`, "error", label, true);

    const stops = [
      rpc.events.on("accountSwitched", (e) => {
        const d = e.data as unknown as RpcAccountSwitchedEvent;
        const pct = typeof d.remainingPercent === "number" ? ` · ${d.remainingPercent.toFixed(0)}% left` : "";
        toast(`ChatGPT: ${d.from} → ${d.to} (${d.reason}${pct})`, "info", `sw:${d.to}`);
      }),
      rpc.events.on("quotaWarning", (e) => {
        const d = e.data as unknown as RpcQuotaWarningEvent;
        toast(`ChatGPT: ${d.account} at ${d.remainingPercent.toFixed(0)}% (≤${d.reservePercent}% reserve)`, "warning", `qw:${d.account}`);
      }),
      rpc.events.on("rateLimited", (e) => {
        const d = e.data as unknown as RpcRateLimitedEvent;
        const tail = d.switchedTo ? ` → ${d.switchedTo}` : "";
        toast(`ChatGPT: ${d.account} limited (${formatDurationShort(d.retryAfterMs)})${tail}`, "warning", `rl:${d.account}`);
      }),
      rpc.events.on("reauthRequired", (e) => {
        const d = e.data as unknown as RpcReauthRequiredEvent;
        toast(`ChatGPT: ${d.account} needs sign-in again (/connect)`, "error", `re:${d.account}`);
      }),
      rpc.events.on("poolExhausted", (e) => {
        const d = e.data as unknown as RpcPoolExhaustedEvent;
        const eta = typeof d.earliestResetMs === "number" ? ` · reset in ${formatDurationShort(d.earliestResetMs)}` : "";
        toast(`ChatGPT: all ${d.totalAccounts} account(s) unavailable${eta}`, "error", "exhausted");
      }),
    ];

    const openStatus = async () => {
      try {
        const status = (await rpc.status({})) as RpcStatusResult;
        await context.ui.dialog.alert({ title: "ChatGPT Multi-Account Pool", message: status.formatted });
      } catch (err) {
        failToast("Failed to load ChatGPT status", err);
      }
    };

    const openSwitch = async () => {
      try {
        const status = (await rpc.status({})) as RpcStatusResult;
        if (status.accounts.length === 0) {
          await context.ui.dialog.alert({
            title: "Switch ChatGPT Account",
            message: "No accounts connected yet. Run /connect → OpenAI → Sign in with ChatGPT.",
          });
          return;
        }
        const chosen = await context.ui.dialog.select({
          title: `Switch ChatGPT Account (${status.strategy} · ${status.reserveQuotaPercent}% reserve)`,
          placeholder: "Filter accounts...",
          current: status.accounts.find((a) => a.state === "active")?.id,
          options: [
            ...status.accounts.map((acc) => {
              const quota = acc.remainingPercent !== null ? `${acc.remainingPercent.toFixed(0)}% left${acc.isEstimated ? " ~est" : ""}` : "quota unknown";
              const cache = acc.cacheHitRatio5h !== null ? ` · ${Math.round(acc.cacheHitRatio5h * 100)}% cache` : "";
              return {
                title: `${acc.index + 1}. ${acc.label}`,
                value: acc.id,
                description: `${formatStateBadge(acc.state)} · ${quota}${cache}`,
                footer: acc.source === "opencode-native" ? "OpenCode" : "Plugin",
                category: "Accounts",
              };
            }),
            { title: "Reset all cooldowns", value: "__reset__", description: "Clear temporary rate-limit and circuit-breaker flags", category: "Actions" },
          ],
        });
        if (!chosen) return;
        const res =
          chosen === "__reset__"
            ? ((await rpc.resetCooldowns({})) as RpcResetCooldownsResult)
            : ((await rpc.switchAccount({ target: chosen })) as RpcSwitchResult);
        toast(res.message, res.ok ? "success" : "warning", `act:${chosen}`, true);
      } catch (err) {
        failToast("Failed to switch account", err);
      }
    };

    const openStrategy = async () => {
      try {
        const status = (await rpc.status({})) as RpcStatusResult;
        const choice = await context.ui.dialog.select({
          title: `Selection Strategy (current: ${status.strategy} · ${status.reserveQuotaPercent}% reserve)`,
          current: status.strategy === "fill-first" && status.reserveQuotaPercent === 3 ? "fill-first:3" : status.strategy,
          options: [
            { title: "fill-first (3% reserve)", value: "fill-first:3", description: "Drain one account down to 3% remaining, keep cache affinity, then switch" },
            { title: "fill-first (custom reserve %)", value: "fill-first:custom", description: "Choose a custom reserve percentage (0–50%)" },
            { title: "sticky", value: "sticky", description: "Stay on the active account until limited or reserve reached" },
            { title: "hybrid", value: "hybrid", description: "Sticky within a session, rotate across new sessions" },
            { title: "round-robin", value: "round-robin", description: "Rotate across healthy accounts on each request" },
          ],
        });
        if (!choice) return;
        let strategy = choice;
        let reserve: number | undefined;
        if (choice === "fill-first:3") {
          strategy = "fill-first";
          reserve = 3;
        } else if (choice === "fill-first:custom") {
          strategy = "fill-first";
          const raw = await context.ui.dialog.prompt({
            title: "Reserve Quota Percentage",
            description: "Switch when remaining quota reaches or falls below this % (0–50).",
            placeholder: String(status.reserveQuotaPercent),
            value: String(status.reserveQuotaPercent),
          });
          if (raw === undefined) return;
          const n = Number(raw.trim());
          if (!Number.isFinite(n) || n < 0 || n > 50) {
            toast("Enter a number between 0 and 50.", "warning", "bad-reserve", true);
            return;
          }
          reserve = n;
        }
        const res = (await rpc.setStrategy({ strategy, ...(reserve !== undefined ? { reserveQuotaPercent: reserve } : {}) })) as RpcSetStrategyResult;
        toast(res.message, res.ok ? "success" : "error", "strategy", true);
      } catch (err) {
        failToast("Failed to update strategy", err);
      }
    };

    context.keymap.layer(() => ({
      commands: [
        { id: "chatgpt-multi-auth.status", title: "ChatGPT Account Status", description: "Show connected accounts, quota bars, and cache hit ratios", group: "ChatGPT Multi-Auth", palette: true, slash: { name: "chatgpt-status", aliases: ["codex-status"] }, run: () => void openStatus() },
        { id: "chatgpt-multi-auth.switch", title: "Switch ChatGPT Account", description: "Pick the active account or reset cooldowns", group: "ChatGPT Multi-Auth", palette: true, slash: { name: "chatgpt-switch" }, run: () => void openSwitch() },
        { id: "chatgpt-multi-auth.strategy", title: "ChatGPT Selection Strategy", description: "Configure fill-first reserve %, sticky, hybrid, or round-robin", group: "ChatGPT Multi-Auth", palette: true, slash: { name: "chatgpt-strategy" }, run: () => void openStrategy() },
      ],
    }));

    return () => {
      for (const stop of stops) {
        try {
          stop();
        } catch {
          // Ignore teardown errors.
        }
      }
    };
  },
};

export default tuiPlugin;
