import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  QuotaTracker,
  parseOpenAIDurationMs,
  parseRetryAfterMs,
} from "../lib/quota/tracker.js";
import { tapResponseUsage } from "../lib/quota/sse-meter.js";
import type { TokenUsageSample } from "../lib/types.js";

describe("QuotaTracker & SSE usage meter", () => {
  let tempDir: string;
  let tracker: QuotaTracker;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "quota-tracker-test-"));
    tracker = new QuotaTracker(join(tempDir, "snapshots.json"));
  });

  afterEach(() => {
    tracker.dispose();
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("parses OpenAI duration strings and Retry-After headers", () => {
    expect(parseOpenAIDurationMs("250ms")).toBe(250);
    expect(parseOpenAIDurationMs("6s")).toBe(6000);
    expect(parseOpenAIDurationMs("1m30s")).toBe(90_000);
    expect(parseOpenAIDurationMs("5h12m")).toBe((5 * 60 + 12) * 60_000);
    expect(parseOpenAIDurationMs("invalid")).toBeNull();

    expect(parseRetryAfterMs("45", 1000)).toBe(45_000);
    const future = new Date(61_000).toUTCString();
    expect(parseRetryAfterMs(future, 1000)).toBe(60_000);
  });

  it("parses both x-codex-* and standard x-ratelimit-* headers and picks tightest window", () => {
    const now = 1_700_000_000_000;
    tracker.updateFromHeaders(
      "acc1",
      {
        "x-codex-primary-used-percent": "40",
        "x-codex-primary-window-minutes": "300",
        "x-codex-primary-reset-at": String(Math.floor((now + 3600_000) / 1000)),
        "x-codex-secondary-used-percent": "98",
        "x-codex-secondary-window-minutes": "10080",
        "x-codex-secondary-reset-at": String(Math.floor((now + 86_400_000) / 1000)),
        "x-ratelimit-limit-tokens": "100000",
        "x-ratelimit-remaining-tokens": "90000",
        "x-ratelimit-reset-tokens": "1m",
      },
      { email: "alice@example.com" },
      now,
    );

    const eff = tracker.getEffectiveQuota("acc1", now);
    expect(eff.remainingPercent).toBe(2);
    expect(eff.limitingWindow).toBe("secondary");
  });

  it("clears expired quota windows automatically", () => {
    const now = 1_700_000_000_000;
    tracker.updateFromHeaders(
      "acc1",
      {
        "x-codex-primary-used-percent": "99",
        "x-codex-primary-reset-at": String(Math.floor((now + 10_000) / 1000)),
      },
      undefined,
      now,
    );
    expect(tracker.getEffectiveQuota("acc1", now).remainingPercent).toBe(1);
    expect(tracker.getEffectiveQuota("acc1", now + 20_000).remainingPercent).toBeNull();
  });

  it("calibrates 5h ceiling adaptively after opaque exhaustion", () => {
    const now = 1_700_000_000_000;
    tracker.recordTokenUsage(
      "acc1",
      { inputTokens: 100_000, cachedTokens: 20_000, outputTokens: 5_000, reasoningTokens: 0 },
      undefined,
      now,
    );
    // Weighted = 80k + 2k + 20k = 102k
    tracker.recordQuotaExhaustion("acc1", { retryAfterMs: 1000, now });
    // After reset expires, calibrated ceiling should estimate ~0% remaining until window rolls.
    const est = tracker.getEffectiveQuota("acc1", now + 2000);
    expect(est.isEstimated).toBe(true);
    expect(est.limitingWindow).toBe("calibrated");
    expect(est.remainingPercent).toBe(0);
  });

  it("clears stale estimates and exhausted secondary counters on a manual reset", () => {
    const now = Date.now();
    tracker.recordTokenUsage("acc", { inputTokens: 70_000, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0 });
    tracker.recordQuotaExhaustion("acc", { now });
    tracker.updateFromHeaders("acc", { "x-codex-secondary-used-percent": "100" });
    tracker.clearCooldown("acc");
    expect(tracker.getEffectiveQuota("acc").remainingPercent).toBeNull();
    expect(tracker.getEffectiveQuota("acc").usage.requests5h).toBe(1);
  });

  it("does not lock an account forever when a zero counter has no reset time", () => {
    const now = Date.now();
    tracker.updateFromHeaders("acc", { "x-codex-primary-used-percent": "100" }, undefined, now);
    expect(tracker.getEffectiveQuota("acc", now).remainingPercent).toBe(0);
    expect(tracker.getEffectiveQuota("acc", now + 16 * 60_000).remainingPercent).toBeNull();
  });

  it("never probes wham/usage for chatgpt-token-sharing and circuit-breaks legacy probes on 401", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("unauthorized", { status: 401 }),
    );

    const skipped = await tracker.fetchLegacyUsageIfSupported(
      "tok1",
      "chatgpt-token-sharing",
      "access",
      "acct",
    );
    expect(skipped).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    const first = await tracker.fetchLegacyUsageIfSupported(
      "leg1",
      "codex-legacy",
      "access",
      "acct",
      1000,
    );
    expect(first).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Circuit breaker blocks repeat calls for 6 hours.
    const second = await tracker.fetchLegacyUsageIfSupported(
      "leg1",
      "codex-legacy",
      "access",
      "acct",
      1000 + 10 * 60_000,
    );
    expect(second).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("taps SSE streams passively without mutating chunks", async () => {
    const ssePayload = [
      'data: {"type":"response.output_text.delta","delta":"hi"}\n\n',
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":1200,"input_tokens_details":{"cached_tokens":900},"output_tokens":300,"output_tokens_details":{"reasoning_tokens":50}}}}\n\n',
      "data: [DONE]\n\n",
    ].join("");

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(ssePayload.slice(0, 40)));
        controller.enqueue(encoder.encode(ssePayload.slice(40)));
        controller.close();
      },
    });

    const original = new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });

    let captured: TokenUsageSample | null = null;
    const tapped = tapResponseUsage(original, (sample) => {
      captured = sample;
    });

    const text = await tapped.text();
    expect(text).toBe(ssePayload);
    expect(captured).toEqual({
      inputTokens: 1200,
      cachedTokens: 900,
      outputTokens: 300,
      reasoningTokens: 50,
    });
  });
});
