/**
 * Multi-account request dispatcher.
 *
 * Only buffers native request bytes if a retry is required. Replays identical payloads
 * (including `Content-Encoding: zstd`). Never alters prompts, tools, or models.
 */

import {
  AUTH_INELIGIBLE_SHARING_CODES,
  HTTP_STATUS,
  LOG_STAGES,
  NON_ACCOUNT_SHARING_CODES,
  USAGE_LIMIT_SHARING_CODES,
} from "../constants.js";
import type { AccountManager, ManagedAccount, NativeTokenResolver, SelectionResult } from "../accounts/index.js";
import type { AuthMode } from "../types.js";
import { formatDurationShort } from "../format.js";
import { logDebug, logRequest } from "../logger.js";
import { tapResponseUsage } from "../quota/sse-meter.js";
import { parseRetryAfterMs, type QuotaTracker } from "../quota/tracker.js";
import type { SessionBindingStore } from "../session-bindings.js";
import { buildAccountHeaders, resolveTargetUrl } from "./fetch-helpers.js";

export interface DispatchEvents {
  onAccountSwitched?: (info: { from: string; to: string; reason: string; remainingPercent?: number | null }) => void;
  onQuotaWarning?: (info: { account: string; remainingPercent: number; reservePercent: number }) => void;
  onRateLimited?: (info: { account: string; retryAfterMs: number; switchedTo?: string }) => void;
  onReauthRequired?: (info: { account: string; message: string }) => void;
  onPoolExhausted?: (info: { totalAccounts: number; earliestResetMs?: number | null }) => void;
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
  authMode?: AuthMode;
  signal?: AbortSignal;
  onUsage?: () => void;
  events?: DispatchEvents;
}

export interface DispatcherDeps {
  accountManager: AccountManager;
  quotaTracker: QuotaTracker;
  sessionBindings: SessionBindingStore;
}

type ErrorAction =
  | { kind: "passthrough" }
  | { kind: "rate-limit"; accountWide: boolean; resetAtMs?: number; retryHeaderMs?: number }
  | { kind: "unauthorized" }
  | { kind: "forbidden" }
  | { kind: "model-unsupported" }
  | { kind: "transient" };

function parseResetAtMs(bodyText: string): number | undefined {
  try {
    const p = JSON.parse(bodyText) as {
      resets_at?: string | number;
      error?: { resets_at?: string | number; details?: { resets_at?: string | number } };
    };
    const raw = p?.error?.details?.resets_at ?? p?.error?.resets_at ?? p?.resets_at;
    if (typeof raw === "number" && Number.isFinite(raw)) return raw < 1_000_000_000_000 ? raw * 1000 : raw;
    if (typeof raw === "string") {
      if (/^\d+$/.test(raw)) return Number(raw) * (raw.length <= 10 ? 1000 : 1);
      const ms = Date.parse(raw);
      return Number.isNaN(ms) ? undefined : ms;
    }
  } catch {
    // Non-JSON body.
  }
  return undefined;
}

function classifyError(status: number, bodyText: string, headers: Headers, model?: string): ErrorAction {
  const lower = bodyText.toLowerCase();
  if (NON_ACCOUNT_SHARING_CODES.some((code) => lower.includes(code))) return { kind: "passthrough" };

  const isUsageLimit =
    USAGE_LIMIT_SHARING_CODES.some((code) => lower.includes(code)) ||
    /usage_limit_reached|usage_not_included|rate_limit_exceeded|usage limit/.test(lower);
  if (status === HTTP_STATUS.TOO_MANY_REQUESTS || isUsageLimit) {
    return {
      kind: "rate-limit",
      accountWide: isUsageLimit && !lower.includes("rate_limit_exceeded"),
      resetAtMs: parseResetAtMs(bodyText),
      retryHeaderMs: parseRetryAfterMs(headers.get("retry-after") ?? undefined) ?? undefined,
    };
  }
  if (status === HTTP_STATUS.UNAUTHORIZED) return { kind: "unauthorized" };
  if (AUTH_INELIGIBLE_SHARING_CODES.some((c) => lower.includes(c))) {
    return { kind: "forbidden" };
  }
  if (
    model &&
    (status === HTTP_STATUS.BAD_REQUEST || status === HTTP_STATUS.NOT_FOUND) &&
    /model is not supported|not supported when using codex|model_not_found|does not exist or you do not have access/.test(lower)
  ) {
    return { kind: "model-unsupported" };
  }
  if (
    status === HTTP_STATUS.BAD_GATEWAY ||
    status === HTTP_STATUS.SERVICE_UNAVAILABLE ||
    status === HTTP_STATUS.GATEWAY_TIMEOUT
  ) {
    return { kind: "transient" };
  }
  return { kind: "passthrough" };
}

export class RequestDispatcher {
  private readonly quotaWarnedAt = new Map<string, number>();

  constructor(private readonly deps: DispatcherDeps) {}

  private maybeWarnQuota(account: ManagedAccount, events?: DispatchEvents): void {
    const cfg = this.deps.accountManager.getConfig();
    const rem = this.deps.quotaTracker.getEffectiveQuota(account.id).remainingPercent;
    if (rem === null || rem > cfg.reserveQuotaPercent) return;
    const now = Date.now();
    if (now - (this.quotaWarnedAt.get(account.id) ?? 0) < 120_000) return;
    this.quotaWarnedAt.set(account.id, now);
    events?.onQuotaWarning?.({
      account: this.deps.accountManager.formatLabel(account),
      remainingPercent: rem,
      reservePercent: cfg.reserveQuotaPercent,
    });
  }

  private buildExhaustedResponse(
    exhaustion: { earliestResetAt: number | null; needsReauthCount: number; totalCount: number },
    events?: DispatchEvents,
  ): Response {
    const waitMs =
      exhaustion.earliestResetAt && exhaustion.earliestResetAt > Date.now()
        ? exhaustion.earliestResetAt - Date.now()
        : null;
    events?.onPoolExhausted?.({ totalAccounts: exhaustion.totalCount, earliestResetMs: waitMs });

    const parts = [`All ${exhaustion.totalCount} connected ChatGPT account(s) are currently unavailable.`];
    if (waitMs !== null) parts.push(`Earliest reset in ${formatDurationShort(waitMs)}.`);
    if (exhaustion.needsReauthCount > 0) {
      parts.push(`${exhaustion.needsReauthCount} account(s) need re-authentication via /connect.`);
    }

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (waitMs !== null) headers["Retry-After"] = String(Math.max(1, Math.ceil(waitMs / 1000)));
    return new Response(
      JSON.stringify({
        error: { message: parts.join(" "), type: "rate_limit_error", code: "all_accounts_exhausted" },
      }),
      { status: HTTP_STATUS.TOO_MANY_REQUESTS, headers },
    );
  }

  private select(input: DispatchRequestInput, excludeIds: Set<string>): SelectionResult {
    const key = input.affinityId || input.sessionId;
    const bound = key ? this.deps.sessionBindings.get(key) : undefined;
    return this.deps.accountManager.selectBestAccount(
      (acc, now) => this.deps.quotaTracker.getEffectiveQuota(acc.id, now),
      {
        sessionBoundAccountId: bound,
        authMode: input.authMode,
        model: input.model,
        excludeIds,
        isNewSession: Boolean(key && !bound),
      },
    );
  }

  // Let OpenCode send the first request with its own transport, timeouts and
  // original body. Only the selected account's credentials may change.
  async prepareNative(input: DispatchRequestInput): Promise<ManagedAccount | Response> {
    const excluded = new Set<string>();
    while (true) {
      input.signal?.throwIfAborted();
      const result = this.select(input, excluded);
      const account = result.account;
      if (!account) return this.buildExhaustedResponse(result.exhaustion!);
      if (await this.deps.accountManager.ensureValidToken(account, { nativeResolver: input.nativeResolver }) && account.access) {
        input.headers.set("authorization", `Bearer ${account.access}`);
        if (account.authMode === "codex-legacy") {
          if (account.accountId) input.headers.set("chatgpt-account-id", account.accountId);
          else input.headers.delete("chatgpt-account-id");
        }
        return account;
      }
      excluded.add(account.id);
    }
  }

  async dispatch(
    input: DispatchRequestInput,
    native?: { account: ManagedAccount; request: Request; response: Response },
  ): Promise<Response> {
    const { accountManager, quotaTracker, sessionBindings } = this.deps;
    const fetchFn = input.fetchImpl ?? fetch;
    const sessionKey = input.affinityId || input.sessionId;
    const initialBoundId = sessionKey ? sessionBindings.get(sessionKey) : undefined;
    const triedIds = new Set<string>();
    const refreshedIds = new Set<string>();
    const bodyless = ["GET", "HEAD"].includes(input.method.toUpperCase());
    let bytes = input.bodyBytes;
    let previousAccount: ManagedAccount | null = null;
    let lastErrorResponse: Response | null = null;
    let lastNetworkError: unknown;
    const maxAttempts = Math.max(1, accountManager.getAccountCount() * 2);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      input.signal?.throwIfAborted();
      const first = attempt === 0 ? native : undefined;
      const selection = first ? undefined : this.select(input, triedIds);
      const account = first?.account ?? selection?.account;
      if (!account) {
        if (lastErrorResponse) return lastErrorResponse;
        if (lastNetworkError) throw lastNetworkError;
        return this.buildExhaustedResponse(selection!.exhaustion!, input.events);
      }
      triedIds.add(account.id);
      const switchedFrom =
        previousAccount && previousAccount.id !== account.id
          ? previousAccount
          : !previousAccount && sessionKey && initialBoundId && initialBoundId !== account.id
            ? accountManager.getAccountById(initialBoundId)
            : undefined;
      if (switchedFrom) {
        input.events?.onAccountSwitched?.({
          from: accountManager.formatLabel(switchedFrom),
          to: accountManager.formatLabel(account),
          reason: selection?.reason ?? "native",
          remainingPercent: quotaTracker.getEffectiveQuota(account.id).remainingPercent,
        });
      }

      let response: Response;
      if (first) {
        response = first.response;
      } else {
        if (!(await accountManager.ensureValidToken(account, { nativeResolver: input.nativeResolver })) || !account.access) {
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
              error: { message: err instanceof Error ? err.message : "Invalid target URL", type: "invalid_request_error" },
            }),
            { status: HTTP_STATUS.BAD_REQUEST, headers: { "Content-Type": "application/json" } },
          );
        }

        if (!bodyless && !bytes && native?.request.body) {
          if (native.request.bodyUsed) return lastErrorResponse ?? native.response;
          bytes = new Uint8Array(await native.request.clone().arrayBuffer());
        }
        input.signal?.throwIfAborted();
        try {
          response = await fetchFn(targetUrl, {
            method: input.method,
            signal: input.signal,
            redirect: "error",
            headers: buildAccountHeaders(input.headers, {
              accessToken: account.access,
              authMode: account.authMode,
              accountId: account.accountId,
              // Native OpenCode has already set all of its affinity headers.
              sessionId: input.nativeResolver ? undefined : input.sessionId,
              affinityId: input.nativeResolver ? undefined : input.affinityId ?? input.sessionId,
            }),
            body: bodyless ? undefined : bytes as RequestInit["body"],
          });
        } catch (err) {
          input.signal?.throwIfAborted();
          if (err instanceof Error && err.name === "AbortError") throw err;
          lastNetworkError = err;
          accountManager.recordTransientFailure(account, err instanceof Error ? err.message : String(err));
          logDebug("Request network error, failing over", { account: accountManager.formatLabel(account) });
          previousAccount = account;
          continue;
        }
      }

      quotaTracker.updateFromHeaders(account.id, response.headers, { email: account.email, plan: account.planType });
      logRequest(LOG_STAGES.RESPONSE, { status: response.status, accountId: account.id, model: input.model });

      if (response.ok) {
        if (sessionKey) sessionBindings.set(sessionKey, account.id);
        accountManager.recordSuccess(account);
        this.maybeWarnQuota(account, input.events);
        return tapResponseUsage(response, (sample) => {
          quotaTracker.recordTokenUsage(account.id, sample, { email: account.email, plan: account.planType });
          input.onUsage?.();
        });
      }

      const errorText = await response.clone().text().catch(() => "");
      const action = classifyError(response.status, errorText, response.headers, input.model);
      if (action.kind === "passthrough") return response;

      if (action.kind === "rate-limit") {
        const rawWaitMs =
          action.retryHeaderMs ??
          (action.resetAtMs && action.resetAtMs > Date.now() ? action.resetAtMs - Date.now() : undefined);
        const global = action.accountWide || !input.model || !accountManager.getConfig().perModelRateLimits;
        const retryAfterMs = accountManager.recordRateLimit(account, {
          retryAfterMs: rawWaitMs, model: global ? undefined : input.model,
        });
        // A short per-model throughput limit is not a five-hour plan ceiling.
        if (global) quotaTracker.recordQuotaExhaustion(account.id, {
          resetAt: action.resetAtMs, retryAfterMs, calibrate: action.accountWide,
        });
        input.events?.onRateLimited?.({
          account: accountManager.formatLabel(account),
          retryAfterMs,
        });
      } else if (action.kind === "unauthorized") {
        if (!refreshedIds.has(account.id)) {
          refreshedIds.add(account.id);
          const rejectedToken = first ? first.request.headers.get("authorization")?.slice(7) : account.access;
          if (
            (await accountManager.ensureValidToken(account, { forceRefresh: true, nativeResolver: input.nativeResolver })) &&
            account.access && account.access !== rejectedToken
          ) {
            lastErrorResponse = response;
            triedIds.delete(account.id);
            continue;
          }
        }
        const message = "Authentication rejected (401). Please reconnect this account.";
        accountManager.recordExpired(account, message);
        input.events?.onReauthRequired?.({ account: accountManager.formatLabel(account), message });
      } else if (action.kind === "forbidden") {
        const message = `Account not eligible or forbidden (${response.status}).`;
        accountManager.recordExpired(account, `${message} Check ChatGPT plan or reconnect.`);
        input.events?.onReauthRequired?.({ account: accountManager.formatLabel(account), message });
      } else if (action.kind === "model-unsupported" && input.model) {
        accountManager.recordUnsupportedModel(account, input.model);
      } else {
        accountManager.recordTransientFailure(account, `Upstream error ${response.status}`);
      }

      lastErrorResponse = response;
      previousAccount = account;
    }

    if (lastErrorResponse) return lastErrorResponse;
    if (lastNetworkError) throw lastNetworkError;
    return this.buildExhaustedResponse({ earliestResetAt: null, needsReauthCount: 0, totalCount: accountManager.getAccountCount() }, input.events);
  }
}
