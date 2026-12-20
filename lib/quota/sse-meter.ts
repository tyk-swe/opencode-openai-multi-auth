/**
 * Zero-latency passive SSE & JSON token usage meter.
 * Forwards every byte downstream immediately without buffering or mutating responses.
 */

import type { TokenUsageSample } from "../types.js";

function toFiniteNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

/**
 * Extract normalized token usage from an OpenAI Responses API or Chat Completions
 * `usage` object.
 */
export function parseUsageObject(usage: unknown): TokenUsageSample | null {
  if (!usage || typeof usage !== "object") return null;
  const u = usage as Record<string, unknown>;

  const inputTokens = toFiniteNonNegative(u.input_tokens ?? u.prompt_tokens);
  const outputTokens = toFiniteNonNegative(u.output_tokens ?? u.completion_tokens);

  const inputDetails = (u.input_tokens_details ?? u.prompt_tokens_details) as
    | Record<string, unknown>
    | undefined;
  const cachedTokens = toFiniteNonNegative(
    inputDetails?.cached_tokens ?? u.cached_tokens,
  );

  const outputDetails = (u.output_tokens_details ?? u.completion_tokens_details) as
    | Record<string, unknown>
    | undefined;
  const reasoningTokens = toFiniteNonNegative(
    outputDetails?.reasoning_tokens ?? u.reasoning_tokens,
  );

  if (inputTokens === 0 && outputTokens === 0 && cachedTokens === 0 && reasoningTokens === 0) {
    return null;
  }

  return { inputTokens, cachedTokens, outputTokens, reasoningTokens };
}

function extractUsageFromEventData(payload: string): TokenUsageSample | null {
  // Fast pre-check avoids JSON.parse on 99% of streaming delta chunks.
  if (!payload.includes('"usage"')) return null;

  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    const responseObj = parsed.response as Record<string, unknown> | undefined;
    const usage = responseObj?.usage ?? parsed.usage;
    return parseUsageObject(usage);
  } catch {
    return null;
  }
}

/**
 * Tap a Response stream passively to capture token usage & prompt-cache hit telemetry.
 * Never buffers, rewrites, or delays streaming chunks.
 */
export function tapResponseUsage(
  response: Response,
  onUsage: (sample: TokenUsageSample) => void,
): Response {
  if (!response.body) return response;

  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  const contentEncoding = (response.headers.get("content-encoding") || "").toLowerCase();

  // Do not inspect compressed bodies directly; never decompress or alter encoding.
  if (contentEncoding && contentEncoding !== "identity") {
    return response;
  }

  if (contentType.includes("application/json")) {
    try {
      const cloned = response.clone();
      void cloned
        .json()
        .then((body) => {
          const sample = parseUsageObject(
            (body as Record<string, unknown> | null)?.usage,
          );
          if (sample) onUsage(sample);
        })
        .catch(() => {
          // Best-effort telemetry only.
        });
    } catch {
      // Ignore clone errors.
    }
    return response;
  }

  if (!contentType.includes("text/event-stream")) {
    return response;
  }

  const decoder = new TextDecoder();
  let lineBuffer = "";
  let reported = false;
  const MAX_LINE_BUFFER = 512 * 1024; // Safety cap so a pathological line can't grow memory unbounded.

  const scanLine = (line: string): void => {
    if (reported) return;
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    const sample = extractUsageFromEventData(data);
    if (sample) {
      reported = true;
      try {
        onUsage(sample);
      } catch {
        // Never let telemetry exceptions break the stream.
      }
    }
  };

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      // Pass bytes downstream immediately for zero added latency.
      controller.enqueue(chunk);
      if (reported) return;

      try {
        const text = decoder.decode(chunk, { stream: true });
        if (!text) return;
        lineBuffer += text;

        let newlineIndex = lineBuffer.indexOf("\n");
        while (newlineIndex !== -1) {
          const line = lineBuffer.slice(0, newlineIndex).trim();
          lineBuffer = lineBuffer.slice(newlineIndex + 1);
          scanLine(line);
          newlineIndex = lineBuffer.indexOf("\n");
        }

        if (lineBuffer.length > MAX_LINE_BUFFER) {
          lineBuffer = lineBuffer.slice(-MAX_LINE_BUFFER / 4);
        }
      } catch {
        // Never interfere with the live response stream.
      }
    },
    flush() {
      if (reported) return;
      try {
        const tail = lineBuffer + decoder.decode();
        if (tail.trim()) {
          for (const line of tail.split(/\r?\n/)) {
            scanLine(line.trim());
          }
        }
      } catch {
        // Ignore flush parse errors.
      } finally {
        lineBuffer = "";
      }
    },
  });

  const body = response.body.pipeThrough(transform);
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
