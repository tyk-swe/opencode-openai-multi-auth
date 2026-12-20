/**
 * OpenCode V2 TUI companion plugin for opencode-openai-multi-auth.
 * Pure TypeScript (no JSX transform required).
 *
 * Provides:
 * - Debounced live toast notifications for switches, 3% reserve warnings, rate limits, and re-auth
 * - Command palette + slash commands:
 *   - `/chatgpt-status` (alias: `/codex-status`)
 *   - `/chatgpt-switch` (interactive account picker)
 *   - `/chatgpt-strategy` (interactive strategy & reserve selector)
 */

import type { Plugin } from "@opencode/plugin/tui";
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

function formatDurationShort(ms: number): string {
  const mins = Math.max(1, Math.ceil(ms / 60_000));
  if (mins >= 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  return `${mins}m`;
}

function stateBadge(state: string): string {
  switch (state) {
    case "active":
      return "● ACTIVE";
    case "ready":
      return "○ READY";
    case "reserve":
      return "◐ RESERVE";
    case "cooldown":
      return "◌ COOLDOWN";
    case "reauth":
      return "✕ REAUTH";
    default:
      return state.toUpperCase();
  }
}

const tuiPlugin: Plugin.Definition = {
  id: "opencode-openai-multi-auth.tui",
  setup(context) {
    const quietMode = context.options.quiet === true;
    const rpc = context.client.rpc(ChatGPTMultiAuthRpc);

    let lastToastKey = "";
    let lastToastTime = 0;

    const showToast = (
      message: string,
      variant: "info" | "success" | "warning" | "error" = "info",
      key = message,
      force = false,
    ) => {
      if (quietMode && !force) return;
      const now = Date.now();
      if (!force && key === lastToastKey && now - lastToastTime < TOAST_DEBOUNCE_MS) {
        return;
      }
      lastToastKey = key;
      lastToastTime = now;
      context.ui.toast.show({ message, variant });
    };

    const unsubscribers = [
      rpc.events.on("accountSwitched", (event) => {
        const { from, to, reason, remainingPercent } = event.data as unknown as RpcAccountSwitchedEvent;
        const pct =
          typeof remainingPercent === "number"
            ? ` · ${remainingPercent.toFixed(0)}% left`
            : "";
        showToast(
          `ChatGPT: ${from} → ${to} (${reason}${pct})`,
          "info",
          `switch:${to}`,
        );
      }),
      rpc.events.on("quotaWarning", (event) => {
        const { account, remainingPercent, reservePercent } = event.data as unknown as RpcQuotaWarningEvent;
        showToast(
          `ChatGPT: ${account} at ${remainingPercent.toFixed(0)}% (≤${reservePercent}% reserve)`,
          "warning",
          `warn:${account}`,
        );
      }),
      rpc.events.on("rateLimited", (event) => {
        const { account, retryAfterMs, switchedTo } = event.data as unknown as RpcRateLimitedEvent;
        const tail = switchedTo ? ` → ${switchedTo}` : "";
        showToast(
          `ChatGPT: ${account} limited (${formatDurationShort(retryAfterMs)})${tail}`,
          "warning",
          `limit:${account}`,
        );
      }),
      rpc.events.on("reauthRequired", (event) => {
        const data = event.data as unknown as RpcReauthRequiredEvent;
        showToast(
          `ChatGPT: ${data.account} needs sign-in again (/connect)`,
          "error",
          `reauth:${data.account}`,
        );
      }),
      rpc.events.on("poolExhausted", (event) => {
        const data = event.data as unknown as RpcPoolExhaustedEvent;
        const eta =
          typeof data.earliestResetMs === "number"
            ? ` · reset in ${formatDurationShort(data.earliestResetMs)}`
            : "";
        showToast(
          `ChatGPT: all ${data.totalAccounts} account(s) unavailable${eta}`,
          "error",
          "exhausted",
        );
      }),
    ];

    const openStatus = async () => {
      try {
        const status = (await rpc.status({})) as RpcStatusResult;
        await context.ui.dialog.alert({
          title: "ChatGPT Multi-Account Pool",
          message: status.formatted,
        });
      } catch (err) {
        showToast(
          `Failed to load ChatGPT status: ${err instanceof Error ? err.message : String(err)}`,
          "error",
          "status-error",
          true,
        );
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

        const options = [
          ...status.accounts.map((acc) => {
            const quotaText =
              acc.remainingPercent !== null
                ? `${acc.remainingPercent.toFixed(0)}% left${acc.isEstimated ? " ~est" : ""}`
                : "quota unknown";
            const cacheText =
              acc.cacheHitRatio5h !== null
                ? ` · ${Math.round(acc.cacheHitRatio5h * 100)}% cache`
                : "";
            return {
              title: `${acc.index + 1}. ${acc.label}`,
              value: acc.id,
              description: `${stateBadge(acc.state)} · ${quotaText}${cacheText}`,
              footer: acc.source === "opencode-native" ? "OpenCode" : "Plugin",
              category: "Accounts",
            };
          }),
          {
            title: "Reset all cooldowns",
            value: "__reset__",
            description: "Clear temporary rate-limit and circuit-breaker flags",
            category: "Actions",
          },
        ];

        const active = status.accounts.find((a) => a.state === "active");
        const chosen = await context.ui.dialog.select({
          title: `Switch ChatGPT Account (${status.strategy} · ${status.reserveQuotaPercent}% reserve)`,
          placeholder: "Filter accounts...",
          options,
          current: active?.id,
        });

        if (!chosen) return;
        if (chosen === "__reset__") {
          const res = (await rpc.resetCooldowns({})) as RpcResetCooldownsResult;
          showToast(res.message, res.ok ? "success" : "warning", "reset", true);
          return;
        }
        const res = (await rpc.switchAccount({ target: chosen })) as RpcSwitchResult;
        showToast(res.message, res.ok ? "success" : "error", `switched:${chosen}`, true);
      } catch (err) {
        showToast(
          `Failed to switch account: ${err instanceof Error ? err.message : String(err)}`,
          "error",
          "switch-error",
          true,
        );
      }
    };

    const openStrategy = async () => {
      try {
        const status = (await rpc.status({})) as RpcStatusResult;
        const choice = await context.ui.dialog.select({
          title: `Selection Strategy (current: ${status.strategy} · ${status.reserveQuotaPercent}% reserve)`,
          options: [
            {
              title: "fill-first (3% reserve)",
              value: "fill-first:3",
              description: "Drain one account down to 3% remaining, keep cache affinity, then switch",
            },
            {
              title: "fill-first (custom reserve %)",
              value: "fill-first:custom",
              description: "Choose a custom reserve percentage (0–50%)",
            },
            {
              title: "sticky",
              value: "sticky",
              description: "Stay on the active account until limited or reserve reached",
            },
            {
              title: "hybrid",
              value: "hybrid",
              description: "Sticky within a session, rotate across new sessions",
            },
            {
              title: "round-robin",
              value: "round-robin",
              description: "Rotate across healthy accounts on each request",
            },
          ],
          current:
            status.strategy === "fill-first" && status.reserveQuotaPercent === 3
              ? "fill-first:3"
              : status.strategy,
        });

        if (!choice) return;
        let strategy = choice;
        let reserve: number | undefined;

        if (choice === "fill-first:3") {
          strategy = "fill-first";
          reserve = 3;
        } else if (choice === "fill-first:custom") {
          strategy = "fill-first";
          const input = await context.ui.dialog.prompt({
            title: "Reserve Quota Percentage",
            description: "Switch accounts when remaining quota reaches or falls below this % (0–50).",
            placeholder: String(status.reserveQuotaPercent),
            value: String(status.reserveQuotaPercent),
          });
          if (input === undefined) return;
          const parsed = Number(input.trim());
          if (!Number.isFinite(parsed) || parsed < 0 || parsed > 50) {
            showToast("Enter a number between 0 and 50.", "warning", "bad-reserve", true);
            return;
          }
          reserve = parsed;
        }

        const res = (await rpc.setStrategy({
          strategy,
          ...(reserve !== undefined ? { reserveQuotaPercent: reserve } : {}),
        })) as RpcSetStrategyResult;
        showToast(res.message, res.ok ? "success" : "error", "strategy", true);
      } catch (err) {
        showToast(
          `Failed to update strategy: ${err instanceof Error ? err.message : String(err)}`,
          "error",
          "strategy-error",
          true,
        );
      }
    };

    context.keymap.layer(() => ({
      commands: [
        {
          id: "chatgpt-multi-auth.status",
          title: "ChatGPT Account Status",
          description: "Show connected ChatGPT accounts, quota bars, and cache hit ratios",
          group: "ChatGPT Multi-Auth",
          palette: true,
          slash: { name: "chatgpt-status", aliases: ["codex-status"] },
          run: () => void openStatus(),
        },
        {
          id: "chatgpt-multi-auth.switch",
          title: "Switch ChatGPT Account",
          description: "Pick the active ChatGPT account or reset cooldowns",
          group: "ChatGPT Multi-Auth",
          palette: true,
          slash: { name: "chatgpt-switch" },
          run: () => void openSwitch(),
        },
        {
          id: "chatgpt-multi-auth.strategy",
          title: "ChatGPT Selection Strategy",
          description: "Configure fill-first reserve %, sticky, hybrid, or round-robin",
          group: "ChatGPT Multi-Auth",
          palette: true,
          slash: { name: "chatgpt-strategy" },
          run: () => void openStrategy(),
        },
      ],
    }));

    return () => {
      for (const stop of unsubscribers) {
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
