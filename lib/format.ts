/**
 * Shared formatting & async utility helpers used across dispatcher, status UI, and TUI.
 */

export function formatDurationShort(ms: number): string {
  const mins = Math.max(1, Math.ceil(ms / 60_000));
  if (mins >= 24 * 60) {
    const days = Math.floor(mins / (24 * 60));
    const hrs = Math.floor((mins % (24 * 60)) / 60);
    return hrs > 0 ? `${days}d ${hrs}h` : `${days}d`;
  }
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
  }
  return `${mins}m`;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function formatStateBadge(
  state: string,
  opts: { reservePercent?: number; resetAt?: number | null; now?: number } = {},
): string {
  switch (state) {
    case "active":
      return "● ACTIVE";
    case "ready":
      return "○ READY";
    case "reserve":
      return opts.reservePercent !== undefined
        ? `◐ RESERVE (≤${opts.reservePercent}%)`
        : "◐ RESERVE";
    case "cooldown": {
      const now = opts.now ?? Date.now();
      return opts.resetAt && opts.resetAt > now
        ? `◌ COOLDOWN (resets in ${formatDurationShort(opts.resetAt - now)})`
        : "◌ COOLDOWN";
    }
    case "reauth":
      return "✕ REAUTH NEEDED";
    default:
      return state.toUpperCase();
  }
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
