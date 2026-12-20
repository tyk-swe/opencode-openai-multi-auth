/**
 * Zero-degradation multi-account request dispatcher.
 *
 * Guarantees:
 * - Request body bytes (including `Content-Encoding: zstd`) are forwarded verbatim,
 *   buffered ONCE only so retries/failovers send identical bytes.
 * - System prompts, developer instructions, tools, and reasoning options are NEVER modified.
 * - Requested `model` is NEVER silently downgraded to an older model.
 * - Session affinity (`session-id`) keeps prompt-cache hits warm across turns while
 *   automatically failing over to the next account when quota hits <= reserve% or errors occur.
 */

import {
  AUTH_INELIGIBLE_SHARING_CODES,
  HTTP_STATUS,
  NON_ACCOUNT_SHARING_CODES,
  USAGE_LIMIT_SHARING_CODES,
} from "../constants.js";
import type {
  AccountManager,
  ManagedAccount,
  NativeTokenResolver,
} from "../accounts/index.js";
import { logDebug, logRequest } from "../logger.js";
import { LOG_STAGES } from "../constants.js";
import { tapResponseUsage } from "../quota/sse-meter.js";
import { parseRetryAfterMs, type QuotaTracker } from "../quota/tracker.js";
import type { SessionBindingStore } from "../session-bindings.js";
import { buildAccountHeaders, resolveTargetUrl } from "./fetch-helpers.js";

export interface DispatchEvents {
  onAccountSwitched?: (info: {
    from: string;
    to: string;
    reason: string;
    remainingPercent?: number | null;
  }) => void;
  onQuotaWarning?: (info: {
    account: string;
    remainingPercent: number;
    reservePercent: number;
  }) => void;
  onRateLimited?: (info: {
    account: string;
    retryAfterMs: number;
    switchedTo?: string;
  }) => void;
  onReauthRequired?: (info: { account: string; message: string }) => void;
  onPoolExhausted?: (info: {
    totalAccounts: number;
    earliestResetMs?: number | null;
  }) => void;
}

export interface DispatchRequestInput {
  url: string;
  method: string;
  headers: Headers;
  bodyBytes?: Uint8Array;
  model?: string;
  sessionId?: string;
  affinityId?: string;
  fetchImpl?: typeof fetch;
  nativeResolver?: NativeTokenResolver;
  events?: DispatchEvents;
}

export interface DispatcherDeps {
  accountManager: AccountManager;
  quotaTracker: QuotaTracker;
  sessionBindings: SessionBindingStore;
}

function isBodylessMethod(method: string): boolean {
  const m = method.toUpperCase();
  return m === "GET" || m === "HEAD";
}

function extractModelUnsupported(status: number, bodyText: string): boolean {
  if (status !== HTTP_STATUS.BAD_REQUEST && status !== HTTP_STATUS.NOT_FOUND) {
    return false;
  }
  const lower = bodyText.toLowerCase();
  return (
    lower.includes("model is not supported") ||
    lower.includes("not supported when using codex") ||
    lower.includes("model_not_found") ||
    lower.includes("does not exist or you do not have access")
  );
}

function extractUsageLimitFromBody(bodyText: string): {
  isUsageLimit: boolean;
  resetAtMs?: number;
} {
  const lower = bodyText.toLowerCase();
  const matched =
    USAGE_LIMIT_SHARING_CODES.some((code) => lower.includes(code)) ||
    /usage_limit_reached|usage_not_included|rate_limit_exceeded|usage limit/.test(lower);

  if (!matched) return { isUsageLimit: false };

  try {
    const parsed = JSON.parse(bodyText) as {
      resets_at?: string | number;
      error?: { resets_at?: string | number; details?: { resets_at?: string | number } };
    };
    const rawReset =
      parsed?.error?.details?.resets_at ??
      parsed?.error?.resets_at ??
      parsed?.resets_at;
    if (typeof rawReset === "number" && Number.isFinite(rawReset)) {
      const ms = rawReset < 2_000_000_000 ? rawReset * 1000 : rawReset;
      return { isUsageLimit: true, resetAtMs: ms };
    }
    if (typeof rawReset === "string") {
      const ms = Date.parse(rawReset);
      if (!Number.isNaN(ms)) return { isUsageLimit: true, resetAtMs: ms };
    }
  } catch {
    // Non-JSON body; still recognized as usage limit.
  }

  return { isUsageLimit: true };
}

function formatDurationShort(ms: number): string {
  const totalMinutes = Math.max(1, Math.ceil(ms / 60_000));
  if (totalMinutes >= 60) {
    const hours = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  return `${totalMinutes}m`;
}

export class RequestDispatcher {
  private readonly quotaWarnedAt = new Map<string, number>();

  constructor(private readonly deps: DispatcherDeps) {}

  private maybeEmitQuotaWarning(
    account: ManagedAccount,
    remainingPercent: number,
    reservePercent: number,
    events?: DispatchEvents,
  ): void {
    const now = Date.now();
    const last = this.quotaWarnedAt.get(account.id) ?? 0;
    // Debounce warning per account to once every 2 minutes.
    if (now - last < 120_000) return;
    this.quotaWarnedAt.set(account.id, now);
    events?.onQuotaWarning?.({
      account: this.deps.accountManager.formatLabel(account),
      remainingPercent,
      reservePercent,
    });
  }

  private buildExhaustedResponse(
    exhaustion: {
      earliestResetAt: number | null;
      needsReauthCount: number;
      totalCount: number;
    },
    events?: DispatchEvents,
  ): Response {
    const now = Date.now();
    const waitMs =
      exhaustion.earliestResetAt && exhaustion.earliestResetAt > now
        ? exhaustion.earliestResetAt - now
        : null;

    events?.onPoolExhausted?.({
      totalAccounts: exhaustion.totalCount,
      earliestResetMs: waitMs,
    });

    const parts: string[] = [
      `All ${exhaustion.totalCount} connected ChatGPT account(s) are currently unavailable.`,
    ];
    if (waitMs !== null) {
      parts.push(`Earliest reset in ${formatDurationShort(waitMs)}.`);
    }
    if (exhaustion.needsReauthCount > 0) {
      parts.push(
        `${exhaustion.needsReauthCount} account(s) need re-authentication via /connect.`,
      );
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (waitMs !== null) {
      headers["Retry-After"] = String(Math.max(1, Math.ceil(waitMs / 1000)));
    }

    return new Response(
      JSON.stringify({
        error: {
          message: parts.join(" "),
          type: "rate_limit_error",
          code: "all_accounts_exhausted",
        },
      }),
      { status: HTTP_STATUS.TOO_MANY_REQUESTS, headers },
    );
  }

  async dispatch(input: DispatchRequestInput): Promise<Response> {
    const { accountManager, quotaTracker, sessionBindings } = this.deps;
    const fetchFn = input.fetchImpl ?? fetch;
    const sessionKey = input.affinityId || input.sessionId;
    const triedIds = new Set<string>();
    const refreshedIds = new Set<string>();

    const initialBoundId = sessionKey ? sessionBindings.get(sessionKey) : undefined;
    let previousAccount: ManagedAccount | null = null;
    let lastExhaustion = {
      earliestResetAt: null as number | null,
      needsReauthCount: 0,
      totalCount: accountManager.getAccountCount(),
    };
    let lastErrorResponse: Response | null = null;

    const maxAttempts = Math.max(1, accountManager.getAccountCount() + 1);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const selection = accountManager.selectBestAccount(
        (acc, now) => quotaTracker.getEffectiveQuota(acc.id, now),
        {
          sessionBoundAccountId: initialBoundId,
          model: input.model,
          excludeIds: triedIds,
          isNewSession: Boolean(sessionKey && !initialBoundId),
        },
      );

      if (!selection.account) {
        if (selection.exhaustion) {
          lastExhaustion = selection.exhaustion;
        }
        // If we captured a model-unsupported or server error from the last account,
        // return it verbatim instead of masking it with a generic 429.
        if (lastErrorResponse) {
          return lastErrorResponse;
        }
        return this.buildExhaustedResponse(lastExhaustion, input.events);
      }

      const account = selection.account;
      triedIds.add(account.id);

      // Update session binding when selected (and notify on account switch).
      if (sessionKey && initialBoundId && initialBoundId !== account.id && !previousAccount) {
        const old = accountManager.getAccountById(initialBoundId);
        if (old) {
          input.events?.onAccountSwitched?.({
            from: accountManager.formatLabel(old),
            to: accountManager.formatLabel(account),
            reason: selection.reason,
            remainingPercent: quotaTracker.getEffectiveQuota(account.id).remainingPercent,
          });
        }
      } else if (previousAccount && previousAccount.id !== account.id) {
        input.events?.onAccountSwitched?.({
          from: accountManager.formatLabel(previousAccount),
          to: accountManager.formatLabel(account),
          reason: selection.reason,
          remainingPercent: quotaTracker.getEffectiveQuota(account.id).remainingPercent,
        });
      }
      if (sessionKey) {
        sessionBindings.set(sessionKey, account.id);
      }

      // Ensure token is valid (single-flight deduplicated).
      const valid = await accountManager.ensureValidToken(account, {
        nativeResolver: input.nativeResolver,
      });
      if (!valid || !account.access) {
        input.events?.onReauthRequired?.({
          account: accountManager.formatLabel(account),
          message: account.lastRefreshError ?? "Token refresh failed. Reconnect account.",
        });
        previousAccount = account;
        continue;
      }

      let targetUrl: string;
      try {
        targetUrl = resolveTargetUrl(input.url, account.authMode);
      } catch (err) {
        return new Response(
          JSON.stringify({
            error: {
              message: err instanceof Error ? err.message : "Invalid target URL",
              type: "invalid_request_error",
            },
          }),
          {
            status: HTTP_STATUS.BAD_REQUEST,
            headers: { "Content-Type": "application/json" },
          },
        );
      }

      const headers = buildAccountHeaders(input.headers, {
        accessToken: account.access,
        authMode: account.authMode,
        accountId: account.accountId,
        sessionId: input.sessionId,
        affinityId: input.affinityId ?? input.sessionId,
      });

      const body =
        !isBodylessMethod(input.method) && input.bodyBytes
          ? (input.bodyBytes as unknown as RequestInit["body"])
          : undefined;

      let response: Response;
      try {
        response = await fetchFn(targetUrl, {
          method: input.method,
          headers,
          body,
        });
      } catch (err) {
        accountManager.recordTransientFailure(
          account,
          err instanceof Error ? err.message : String(err),
        );
        logDebug("Request network error, attempting failover", {
          account: accountManager.formatLabel(account),
          error: err instanceof Error ? err.message : String(err),
        });
        previousAccount = account;
        continue;
      }

      // Always parse quota/rate-limit headers opportunistically.
      quotaTracker.updateFromHeaders(account.id, response.headers, {
        email: account.email,
        plan: account.planType,
      });

      logRequest(LOG_STAGES.RESPONSE, {
        status: response.status,
        accountId: account.id,
        authMode: account.authMode,
        model: input.model,
      });

      // 2xx Success path — tap usage passively and return untouched!
      if (response.ok) {
        accountManager.recordSuccess(account);

        const cfg = accountManager.getConfig();
        const quota = quotaTracker.getEffectiveQuota(account.id);
        if (
          quota.remainingPercent !== null &&
          quota.remainingPercent <= cfg.reserveQuotaPercent
        ) {
          this.maybeEmitQuotaWarning(
            account,
            quota.remainingPercent,
            cfg.reserveQuotaPercent,
            input.events,
          );
        }

        return tapResponseUsage(response, (sample) => {
          quotaTracker.recordTokenUsage(account.id, sample, {
            email: account.email,
            plan: account.planType,
          });
        });
      }

      // Clone error text for classification (only small error payloads).
      const errorText = await response
        .clone()
        .text()
        .catch(() => "");
      const lowerError = errorText.toLowerCase();

      // Non-account capability/route errors must NOT rotate across other accounts.
      if (NON_ACCOUNT_SHARING_CODES.some((code) => lowerError.includes(code))) {
        return response;
      }

      // 429 or usage-limit 404 / subscription_sharing_usage_limit_exceeded
      const usageCheck = extractUsageLimitFromBody(errorText);
      if (response.status === HTTP_STATUS.TOO_MANY_REQUESTS || usageCheck.isUsageLimit) {
        const retryHeaderMs = parseRetryAfterMs(
          response.headers.get("retry-after") ?? undefined,
        );
        const resetAtMs = usageCheck.resetAtMs;
        const rawWaitMs =
          retryHeaderMs ??
          (resetAtMs && resetAtMs > Date.now() ? resetAtMs - Date.now() : undefined);

        const appliedMs = accountManager.recordRateLimit(account, {
          retryAfterMs: rawWaitMs,
          model: input.model,
        });
        quotaTracker.recordQuotaExhaustion(account.id, {
          resetAt: resetAtMs,
          retryAfterMs: appliedMs,
        });

        // Peek next account so the toast can tell the user cleanly.
        const nextPreview = accountManager.selectBestAccount(
          (acc, now) => quotaTracker.getEffectiveQuota(acc.id, now),
          {
            model: input.model,
            excludeIds: triedIds,
          },
        );
        input.events?.onRateLimited?.({
          account: accountManager.formatLabel(account),
          retryAfterMs: appliedMs,
          switchedTo: nextPreview.account
            ? accountManager.formatLabel(nextPreview.account)
            : undefined,
        });

        lastErrorResponse = response;
        previousAccount = account;
        continue;
      }

      // 401 Unauthorized -> try a single forced refresh on this account before failing over.
      if (response.status === HTTP_STATUS.UNAUTHORIZED) {
        if (!refreshedIds.has(account.id)) {
          refreshedIds.add(account.id);
          const refreshed = await accountManager.ensureValidToken(account, {
            forceRefresh: true,
            nativeResolver: input.nativeResolver,
          });
          if (refreshed && account.access) {
            triedIds.delete(account.id);
            continue;
          }
        }
        accountManager.recordExpired(
          account,
          "Authentication rejected (401). Please reconnect this account.",
        );
        input.events?.onReauthRequired?.({
          account: accountManager.formatLabel(account),
          message: "Authentication rejected (401). Please reconnect this account.",
        });
        lastErrorResponse = response;
        previousAccount = account;
        continue;
      }

      // 403 / ineligible sharing codes -> mark account expired/unavailable and try next account.
      if (
        response.status === HTTP_STATUS.FORBIDDEN ||
        AUTH_INELIGIBLE_SHARING_CODES.some((code) => lowerError.includes(code))
      ) {
        accountManager.recordExpired(
          account,
          `Account not eligible or forbidden (${response.status}). Check ChatGPT plan or reconnect.`,
        );
        input.events?.onReauthRequired?.({
          account: accountManager.formatLabel(account),
          message: `Account not eligible or forbidden (${response.status}).`,
        });
        lastErrorResponse = response;
        previousAccount = account;
        continue;
      }

      // Per-account model not supported -> remember for 30m and try other accounts.
      // NEVER silently downgrade the requested model!
      if (input.model && extractModelUnsupported(response.status, errorText)) {
        accountManager.recordUnsupportedModel(account, input.model);
        lastErrorResponse = response;
        previousAccount = account;
        continue;
      }

      // Transient upstream 502/503/504 -> fail over once to another healthy account.
      if (
        response.status === HTTP_STATUS.BAD_GATEWAY ||
        response.status === HTTP_STATUS.SERVICE_UNAVAILABLE ||
        response.status === HTTP_STATUS.GATEWAY_TIMEOUT
      ) {
        accountManager.recordTransientFailure(
          account,
          `Upstream error ${response.status}`,
        );
        lastErrorResponse = response;
        previousAccount = account;
        continue;
      }

      // Any other 4xx/5xx error (e.g., invalid request schema) -> return verbatim.
      return response;
    }

    return lastErrorResponse ?? this.buildExhaustedResponse(lastExhaustion, input.events);
  }
}
