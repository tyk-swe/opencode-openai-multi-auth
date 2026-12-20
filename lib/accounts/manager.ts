/**
 * Unified Multi-Account Manager (V2 storage with automatic V1 migration).
 *
 * Features:
 * - Cross-process safe persistence via `withFileLock` + atomic rename + merge-on-write
 * - Syncs OpenCode V2 native `"openai"` OAuth connections without duplicating tokens
 * - Single-flight per-account token refresh deduplication
 * - Re-reads disk under lock before refreshing so sibling processes don't burn rotating refresh tokens
 * - Tracks expired client IDs for seamless reconnect (`savedClientId` + `login_hint`)
 * - Fill-first (3% reserve) default selection delegated to pure `selectAccount()` engine
 * - Smart cooldowns & circuit breakers with automatic half-open recovery
 */

import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  decodeJWT,
  extractAccountIdFromClaims,
  getOrCreateHostId,
  refreshChatGPTToken,
  refreshLegacyCodexToken,
  revokeChatGPTToken,
} from "../auth/auth.js";
import {
  LEGACY_BROWSER_METHOD_ID,
  LEGACY_HEADLESS_METHOD_ID,
  CHATGPT_METHOD_ID,
} from "../constants.js";
import type { EffectiveQuota } from "../quota/tracker.js";
import { ensureSecureFile, withFileLock, writeJsonSecure } from "../secure-file.js";
import type { AuthMode, SelectionStrategy } from "../types.js";
import {
  selectAccount,
  type QuotaLookup,
  type SelectionResult,
} from "./selector.js";
import {
  DEFAULT_MULTI_ACCOUNT_CONFIG,
  type AccountsStorageV2,
  type ManagedAccount,
  type MultiAccountConfig,
  type NativeConnectionSnapshot,
} from "./types.js";

export const DEFAULT_ACCOUNTS_FILE = join(
  homedir(),
  ".config",
  "opencode",
  "openai-accounts.json",
);

const OPENCODE_LEGACY_AUTH_FILE = join(
  homedir(),
  ".local",
  "share",
  "opencode",
  "auth.json",
);

const CIRCUIT_BREAKER_THRESHOLD = 3;
const CIRCUIT_BREAKER_DURATIONS_MS = [30_000, 60_000, 120_000];
const MISSING_RESET_BACKOFF_MS = [
  15 * 60_000,
  30 * 60_000,
  60 * 60_000,
  3 * 60 * 60_000,
];
const MODEL_UNSUPPORTED_TTL_MS = 30 * 60_000;

export type NativeTokenResolver = (
  credentialId: string,
) => Promise<{
  access: string;
  refresh?: string;
  expires?: number;
  clientId?: string;
  email?: string;
  accountId?: string;
  scopes?: string[];
} | null>;

function makeStablePluginId(input: {
  clientId?: string;
  subject?: string;
  userId?: string;
  accountId?: string;
  refreshToken: string;
}): string {
  if (input.clientId) return `client:${input.clientId}`;
  if (input.subject) return `sub:${input.subject}`;
  if (input.userId && input.accountId) return `legacy:${input.userId}:${input.accountId}`;
  if (input.accountId) return `acct:${input.accountId}`;
  const hash = createHash("sha256").update(input.refreshToken).digest("hex").slice(0, 16);
  return `tok:${hash}`;
}

export class AccountManager {
  private accounts: ManagedAccount[] = [];
  private activeAccountId: string | undefined;
  private roundRobinCursor = 0;
  private hostId: string | undefined;
  private expiredClientIds = new Set<string>();
  private strategyInitialized = false;
  private config: MultiAccountConfig;
  private readonly accountsFile: string;
  private readonly lockPath: string;
  private readonly inflightRefreshes = new Map<string, Promise<boolean>>();

  constructor(
    config: Partial<MultiAccountConfig> = {},
    options: { accountsFile?: string } = {},
  ) {
    this.config = { ...DEFAULT_MULTI_ACCOUNT_CONFIG, ...config };
    this.accountsFile = options.accountsFile ?? DEFAULT_ACCOUNTS_FILE;
    this.lockPath = `${this.accountsFile}.lock`;
  }

  getConfig(): MultiAccountConfig {
    return { ...this.config };
  }

  updateConfig(patch: Partial<MultiAccountConfig>): void {
    this.config = { ...this.config, ...patch };
  }

  getHostId(): string {
    if (!this.hostId) {
      this.hostId = getOrCreateHostId();
    }
    return this.hostId;
  }

  getExpiredClientIds(): string[] {
    return Array.from(this.expiredClientIds);
  }

  /** Find an expired account matching an email (or the active expired account) for reconnect. */
  findReconnectTarget(email?: string): ManagedAccount | undefined {
    const expired = this.accounts.filter(
      (a) => a.expired && a.authMode === "chatgpt-token-sharing" && a.clientId,
    );
    if (email) {
      const target = expired.find(
        (a) => a.email?.toLowerCase() === email.toLowerCase(),
      );
      if (target) return target;
    }
    if (this.activeAccountId) {
      const active = expired.find((a) => a.id === this.activeAccountId);
      if (active) return active;
    }
    return expired[0];
  }

  async loadFromDisk(): Promise<void> {
    if (!existsSync(this.accountsFile)) return;
    ensureSecureFile(this.accountsFile);

    try {
      const raw = JSON.parse(readFileSync(this.accountsFile, "utf-8")) as
        | AccountsStorageV2
        | {
            version: 1;
            accounts?: Array<Record<string, unknown>>;
            activeAccountIndex?: number;
            roundRobinCursor?: number;
          };

      if (raw?.version === 2 && Array.isArray(raw.accounts)) {
        this.hostId = raw.hostId;
        this.accounts = raw.accounts.map((acc, idx) => this.normalizeAccount(acc, idx));
        this.reindex();
        this.activeAccountId =
          raw.activeAccountId && this.accounts.some((a) => a.id === raw.activeAccountId)
            ? raw.activeAccountId
            : this.accounts[raw.activeAccountIndex ?? 0]?.id;
        this.roundRobinCursor = raw.roundRobinCursor ?? 0;
        this.expiredClientIds = new Set(
          Array.isArray(raw.expiredClientIds) ? raw.expiredClientIds : [],
        );
        this.strategyInitialized = false;
        return;
      }

      // Migrate V1 storage cleanly without losing accounts.
      if (raw?.version === 1 && Array.isArray(raw.accounts)) {
        this.accounts = raw.accounts.map((entry, idx) => {
          const parts = (entry.parts as { refreshToken?: string } | undefined) ?? {};
          const refreshToken = typeof parts.refreshToken === "string" ? parts.refreshToken : "";
          const access = typeof entry.access === "string" ? entry.access : undefined;
          const claims = access ? decodeJWT(access) : null;
          const authClaims = claims?.["https://api.openai.com/auth"];
          const profile = claims?.["https://api.openai.com/profile"];
          const accountId =
            (typeof entry.accountId === "string" ? entry.accountId : undefined) ??
            extractAccountIdFromClaims(claims);
          const userId =
            (typeof entry.userId === "string" ? entry.userId : undefined) ??
            (typeof authClaims?.chatgpt_user_id === "string"
              ? authClaims.chatgpt_user_id
              : undefined);
          const email =
            (typeof entry.email === "string" ? entry.email : undefined) ??
            (typeof profile?.email === "string" ? profile.email : undefined);
          const planType =
            (typeof entry.planType === "string" ? entry.planType : undefined) ??
            (typeof authClaims?.chatgpt_plan_type === "string"
              ? authClaims.chatgpt_plan_type
              : undefined);

          return {
            id: makeStablePluginId({ userId, accountId, refreshToken }),
            index: idx,
            source: "plugin-store",
            authMode: "codex-legacy" as AuthMode,
            accountId,
            userId,
            email,
            planType,
            addedAt: typeof entry.addedAt === "number" ? entry.addedAt : Date.now(),
            lastUsed: typeof entry.lastUsed === "number" ? entry.lastUsed : undefined,
            parts: { refreshToken },
            access,
            expires: typeof entry.expires === "number" ? entry.expires : undefined,
            rateLimitResets:
              entry.rateLimitResets && typeof entry.rateLimitResets === "object"
                ? (entry.rateLimitResets as Record<string, number>)
                : {},
            globalRateLimitReset:
              typeof entry.globalRateLimitReset === "number"
                ? entry.globalRateLimitReset
                : undefined,
            consecutiveFailures:
              typeof entry.consecutiveFailures === "number"
                ? entry.consecutiveFailures
                : 0,
            lastRefreshError:
              typeof entry.lastRefreshError === "string"
                ? entry.lastRefreshError
                : undefined,
          };
        });
        this.reindex();
        const activeIdx =
          typeof raw.activeAccountIndex === "number" ? raw.activeAccountIndex : 0;
        this.activeAccountId = this.accounts[activeIdx]?.id ?? this.accounts[0]?.id;
        this.roundRobinCursor =
          typeof raw.roundRobinCursor === "number" ? raw.roundRobinCursor : activeIdx;
        this.strategyInitialized = false;
        await this.saveToDisk();
      }
    } catch {
      this.accounts = [];
      this.activeAccountId = undefined;
      this.roundRobinCursor = 0;
      this.strategyInitialized = false;
    }
  }

  private normalizeAccount(acc: ManagedAccount, fallbackIdx: number): ManagedAccount {
    return {
      ...acc,
      id:
        acc.id ||
        makeStablePluginId({
          clientId: acc.clientId,
          subject: acc.subject,
          userId: acc.userId,
          accountId: acc.accountId,
          refreshToken: acc.parts?.refreshToken ?? String(fallbackIdx),
        }),
      index: fallbackIdx,
      source: acc.source === "opencode-native" ? "opencode-native" : "plugin-store",
      authMode:
        acc.authMode === "chatgpt-token-sharing"
          ? "chatgpt-token-sharing"
          : "codex-legacy",
      parts: { refreshToken: acc.parts?.refreshToken ?? "" },
      rateLimitResets: acc.rateLimitResets ?? {},
      consecutiveFailures: acc.consecutiveFailures ?? 0,
    };
  }

  private reindex(): void {
    this.accounts.forEach((acc, i) => {
      acc.index = i;
    });
  }

  private buildStoragePayload(): AccountsStorageV2 {
    // Only persist `plugin-store` credentials with full refresh tokens;
    // for `opencode-native` accounts, persist metadata/cooldowns without duplicating secrets.
    const serialized = this.accounts.map((acc) =>
      acc.source === "opencode-native"
        ? {
            ...acc,
            parts: { refreshToken: "" },
            access: undefined,
          }
        : { ...acc },
    );

    const activeIdx = this.accounts.findIndex((a) => a.id === this.activeAccountId);
    return {
      version: 2,
      hostId: this.hostId,
      accounts: serialized,
      activeAccountId: this.activeAccountId,
      activeAccountIndex: activeIdx >= 0 ? activeIdx : 0,
      roundRobinCursor: this.roundRobinCursor,
      expiredClientIds: Array.from(this.expiredClientIds),
    };
  }

  async saveToDisk(): Promise<void> {
    try {
      await withFileLock(this.lockPath, async () => {
        // Merge fresher tokens/cooldowns from disk when sibling processes also wrote.
        if (existsSync(this.accountsFile)) {
          try {
            const disk = JSON.parse(
              readFileSync(this.accountsFile, "utf-8"),
            ) as Partial<AccountsStorageV2>;
            if (disk?.version === 2 && Array.isArray(disk.accounts)) {
              for (const diskAcc of disk.accounts) {
                const mem = this.accounts.find((a) => a.id === diskAcc.id);
                if (!mem) continue;
                if (
                  mem.source === "plugin-store" &&
                  diskAcc.expires &&
                  (!mem.expires || diskAcc.expires > mem.expires) &&
                  diskAcc.access &&
                  diskAcc.parts?.refreshToken
                ) {
                  mem.access = diskAcc.access;
                  mem.parts.refreshToken = diskAcc.parts.refreshToken;
                  mem.expires = diskAcc.expires;
                }
              }
              if (Array.isArray(disk.expiredClientIds)) {
                for (const id of disk.expiredClientIds) {
                  if (!this.accounts.some((a) => a.clientId === id && !a.expired)) {
                    this.expiredClientIds.add(id);
                  }
                }
              }
            }
          } catch {
            // Ignore unreadable disk state during merge.
          }
        }
        writeJsonSecure(this.accountsFile, this.buildStoragePayload());
      });
    } catch {
      // Fallback atomic write without lock if lock directory cannot be acquired.
      writeJsonSecure(this.accountsFile, this.buildStoragePayload());
    }
  }

  /** Import legacy V1 `~/.local/share/opencode/auth.json` OAuth token if present. */
  async importFromOpenCodeAuth(
    authFilePath = OPENCODE_LEGACY_AUTH_FILE,
  ): Promise<void> {
    if (!existsSync(authFilePath)) return;
    try {
      const authData = JSON.parse(readFileSync(authFilePath, "utf-8")) as {
        openai?: {
          type?: string;
          refresh?: string;
          access?: string;
          expires?: number;
          methodID?: string;
          metadata?: {
            clientID?: string;
            email?: string;
            scopes?: string[];
            accountID?: string;
          };
        };
      };
      const entry = authData?.openai;
      if (entry?.type !== "oauth" || !entry?.refresh) return;

      const isTokenSharing =
        entry.methodID === CHATGPT_METHOD_ID || Boolean(entry.metadata?.clientID);
      const authMode: AuthMode = isTokenSharing
        ? "chatgpt-token-sharing"
        : entry.methodID === LEGACY_BROWSER_METHOD_ID ||
            entry.methodID === LEGACY_HEADLESS_METHOD_ID
          ? "codex-legacy"
          : "codex-legacy";

      const exists = this.accounts.some(
        (a) =>
          (entry.metadata?.clientID && a.clientId === entry.metadata.clientID) ||
          a.parts.refreshToken === entry.refresh,
      );
      if (exists) return;

      await this.addAccount({
        authMode,
        clientId: entry.metadata?.clientID,
        email: entry.metadata?.email,
        accountId: entry.metadata?.accountID,
        scopes: entry.metadata?.scopes,
        refreshToken: entry.refresh,
        accessToken: entry.access,
        expires: entry.expires,
      });
    } catch {
      // Best effort.
    }
  }

  /**
   * Synchronize OpenCode V2 native `"openai"` OAuth connections into the pool.
   * Deduplicates cleanly by `nativeCredentialId`, `clientId`, or `email`.
   */
  syncNativeConnections(connections: readonly NativeConnectionSnapshot[]): boolean {
    let changed = false;
    const seenIds = new Set<string>();

    for (const conn of connections) {
      let existing = this.accounts.find(
        (a) =>
          a.nativeCredentialId === conn.credentialId ||
          (conn.clientId && a.clientId === conn.clientId),
      );

      if (!existing && conn.email) {
        existing = this.accounts.find(
          (a) =>
            a.source === "plugin-store" &&
            a.authMode === conn.authMode &&
            a.email?.toLowerCase() === conn.email!.toLowerCase(),
        );
      }

      if (existing) {
        seenIds.add(existing.id);
        if (existing.source !== "opencode-native") {
          existing.source = "opencode-native";
          existing.nativeCredentialId = conn.credentialId;
          changed = true;
        }
        if (existing.nativeCredentialId !== conn.credentialId) {
          existing.nativeCredentialId = conn.credentialId;
          changed = true;
        }
        if (existing.authMode !== conn.authMode) {
          existing.authMode = conn.authMode;
          changed = true;
        }
        if (conn.label && existing.label !== conn.label) {
          existing.label = conn.label;
          changed = true;
        }
        if (conn.clientId && existing.clientId !== conn.clientId) {
          existing.clientId = conn.clientId;
          changed = true;
        }
        if (conn.email && existing.email !== conn.email) {
          existing.email = conn.email;
          changed = true;
        }
        if (conn.accountId && existing.accountId !== conn.accountId) {
          existing.accountId = conn.accountId;
          changed = true;
        }
        if (conn.scopes && conn.scopes.length > 0) {
          existing.scopes = conn.scopes;
        }
        if (conn.access) existing.access = conn.access;
        if (conn.expires) existing.expires = conn.expires;
        if (conn.needsAuth !== undefined && existing.expired !== conn.needsAuth) {
          existing.expired = conn.needsAuth;
          changed = true;
        }
      } else {
        const id = `native:${conn.credentialId}`;
        seenIds.add(id);
        const created: ManagedAccount = {
          id,
          index: this.accounts.length,
          source: "opencode-native",
          nativeCredentialId: conn.credentialId,
          authMode: conn.authMode,
          clientId: conn.clientId,
          email: conn.email,
          label: conn.label,
          accountId: conn.accountId,
          scopes: conn.scopes,
          addedAt: Date.now(),
          parts: { refreshToken: "" },
          access: conn.access,
          expires: conn.expires,
          expired: conn.needsAuth,
          rateLimitResets: {},
          consecutiveFailures: 0,
        };
        this.accounts.push(created);
        changed = true;
      }
    }

    // Drop native entries whose credentials were deleted from OpenCode.
    const beforeLen = this.accounts.length;
    this.accounts = this.accounts.filter(
      (a) => a.source !== "opencode-native" || seenIds.has(a.id),
    );
    if (this.accounts.length !== beforeLen) {
      changed = true;
    }

    if (changed) {
      this.reindex();
      if (
        !this.activeAccountId ||
        !this.accounts.some((a) => a.id === this.activeAccountId)
      ) {
        this.activeAccountId = this.accounts[0]?.id;
      }
    }

    return changed;
  }

  /**
   * Add or update a plugin-managed OAuth account.
   */
  async addAccount(input: {
    authMode: AuthMode;
    clientId?: string;
    subject?: string;
    email?: string;
    label?: string;
    accountId?: string;
    scopes?: string[];
    refreshToken: string;
    accessToken?: string;
    expires?: number;
  }): Promise<ManagedAccount> {
    let accountId = input.accountId;
    let userId: string | undefined;
    let email = input.email;
    let planType: string | undefined;

    if (input.authMode === "codex-legacy" && input.accessToken) {
      const decoded = decodeJWT(input.accessToken);
      if (decoded) {
        accountId = accountId ?? extractAccountIdFromClaims(decoded);
        const authClaims = decoded["https://api.openai.com/auth"];
        userId =
          typeof authClaims?.chatgpt_user_id === "string"
            ? authClaims.chatgpt_user_id
            : undefined;
        planType =
          typeof authClaims?.chatgpt_plan_type === "string"
            ? authClaims.chatgpt_plan_type
            : undefined;
        const profile = decoded["https://api.openai.com/profile"];
        if (!email && typeof profile?.email === "string") {
          email = profile.email;
        }
      }
    }

    const existing = this.accounts.find((a) => {
      if (input.clientId && a.clientId === input.clientId) return true;
      if (input.subject && a.subject === input.subject && a.authMode === input.authMode) {
        return true;
      }
      if (userId && a.userId === userId && a.accountId === accountId) return true;
      if (input.refreshToken && a.parts.refreshToken === input.refreshToken) return true;
      return false;
    });

    if (existing) {
      existing.authMode = input.authMode;
      if (input.clientId) {
        existing.clientId = input.clientId;
        this.expiredClientIds.delete(input.clientId);
      }
      if (input.subject) existing.subject = input.subject;
      if (email) existing.email = email;
      if (input.label) existing.label = input.label;
      if (accountId) existing.accountId = accountId;
      if (userId) existing.userId = userId;
      if (planType) existing.planType = planType;
      if (input.scopes) existing.scopes = input.scopes;
      if (input.accessToken) existing.access = input.accessToken;
      if (input.refreshToken) existing.parts.refreshToken = input.refreshToken;
      if (input.expires) existing.expires = input.expires;
      existing.expired = false;
      existing.consecutiveFailures = 0;
      existing.circuitOpenUntil = undefined;
      existing.cooldownUntil = undefined;
      existing.lastRefreshError = undefined;
      existing.lastError = undefined;
      this.strategyInitialized = false;
      await this.saveToDisk();
      return existing;
    }

    const account: ManagedAccount = {
      id: makeStablePluginId({
        clientId: input.clientId,
        subject: input.subject,
        userId,
        accountId,
        refreshToken: input.refreshToken,
      }),
      index: this.accounts.length,
      source: "plugin-store",
      authMode: input.authMode,
      clientId: input.clientId,
      subject: input.subject,
      email,
      label: input.label,
      accountId,
      userId,
      planType,
      scopes: input.scopes,
      addedAt: Date.now(),
      parts: { refreshToken: input.refreshToken },
      access: input.accessToken,
      expires: input.expires,
      expired: false,
      rateLimitResets: {},
      consecutiveFailures: 0,
    };

    if (input.clientId) {
      this.expiredClientIds.delete(input.clientId);
    }

    this.accounts.push(account);
    this.reindex();
    if (!this.activeAccountId) {
      this.activeAccountId = account.id;
    }
    this.strategyInitialized = false;
    await this.saveToDisk();
    return account;
  }

  /**
   * Remove a plugin-store account and best-effort revoke its refresh token with OpenAI.
   */
  async removeAndRevokeAccount(accountId: string): Promise<boolean> {
    const idx = this.accounts.findIndex((a) => a.id === accountId);
    if (idx === -1) return false;
    const target = this.accounts[idx];

    if (
      target.source === "plugin-store" &&
      target.authMode === "chatgpt-token-sharing" &&
      target.clientId &&
      target.parts.refreshToken
    ) {
      try {
        await revokeChatGPTToken({
          refreshToken: target.parts.refreshToken,
          clientId: target.clientId,
        });
      } catch {
        // Best effort revocation; still remove locally.
      }
    }

    this.accounts.splice(idx, 1);
    this.reindex();
    if (this.activeAccountId === accountId) {
      this.activeAccountId = this.accounts[0]?.id;
    }
    await this.saveToDisk();
    return true;
  }

  getAllAccounts(): ManagedAccount[] {
    return this.accounts;
  }

  getAccountCount(): number {
    return this.accounts.length;
  }

  getAccountById(id: string): ManagedAccount | undefined {
    return this.accounts.find((a) => a.id === id);
  }

  /** Find account by 1-based display index, 0-based index, ID, email, or label substring. */
  findAccount(target: string): ManagedAccount | undefined {
    const trimmed = target.trim();
    if (!trimmed) return undefined;

    const exactId = this.accounts.find((a) => a.id === trimmed);
    if (exactId) return exactId;

    const byNative = this.accounts.find((a) => a.nativeCredentialId === trimmed);
    if (byNative) return byNative;

    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      // Treat 1-based index first to match `/chatgpt-status` display numbering.
      if (n >= 1 && n <= this.accounts.length) {
        return this.accounts[n - 1];
      }
      if (n === 0 && this.accounts[0]) return this.accounts[0];
    }

    const lower = trimmed.toLowerCase();
    return (
      this.accounts.find((a) => a.email?.toLowerCase() === lower) ??
      this.accounts.find((a) => a.label?.toLowerCase() === lower) ??
      this.accounts.find(
        (a) =>
          a.email?.toLowerCase().includes(lower) ||
          a.label?.toLowerCase().includes(lower),
      )
    );
  }

  getActiveAccount(): ManagedAccount | null {
    if (this.accounts.length === 0) return null;
    if (this.activeAccountId) {
      const match = this.accounts.find((a) => a.id === this.activeAccountId);
      if (match) return match;
    }
    return this.accounts[0];
  }

  setActiveAccount(accountId: string): boolean {
    const match = this.accounts.find((a) => a.id === accountId);
    if (!match) return false;
    this.activeAccountId = match.id;
    match.lastUsed = Date.now();
    return true;
  }

  private ensureStrategyInitialized(): void {
    if (this.strategyInitialized) return;
    if (this.accounts.length === 0) {
      this.activeAccountId = undefined;
      this.roundRobinCursor = 0;
      this.strategyInitialized = true;
      return;
    }

    if (
      !this.activeAccountId ||
      !this.accounts.some((a) => a.id === this.activeAccountId)
    ) {
      this.activeAccountId = this.accounts[0].id;
    }

    if (this.config.pidOffsetEnabled && this.accounts.length > 1) {
      const offset = Math.abs(process.pid) % this.accounts.length;
      const idx =
        (this.accounts.findIndex((a) => a.id === this.activeAccountId) + offset) %
        this.accounts.length;
      this.activeAccountId = this.accounts[idx].id;
      this.roundRobinCursor = idx;
    }

    this.strategyInitialized = true;
  }

  /**
   * Select the next account using the configured strategy (default `fill-first`, 3% reserve).
   */
  selectBestAccount(
    quotaLookup: QuotaLookup,
    context: {
      sessionBoundAccountId?: string;
      model?: string;
      excludeIds?: ReadonlySet<string>;
      isNewSession?: boolean;
      now?: number;
    } = {},
  ): SelectionResult {
    this.ensureStrategyInitialized();
    const now = context.now ?? Date.now();

    const result = selectAccount(
      this.accounts,
      quotaLookup,
      {
        accountSelectionStrategy: this.config.accountSelectionStrategy,
        reserveQuotaPercent: this.config.reserveQuotaPercent,
        perModelRateLimits: this.config.perModelRateLimits,
      },
      {
        sessionBoundAccountId: context.sessionBoundAccountId,
        activeAccountId: this.activeAccountId,
        roundRobinCursor: this.roundRobinCursor,
        model: context.model,
        excludeIds: context.excludeIds,
        isNewSession: context.isNewSession,
        now,
      },
    );

    if (result.account) {
      this.activeAccountId = result.account.id;
      this.roundRobinCursor = result.nextCursor;
      result.account.lastUsed = now;
    }
    return result;
  }

  /** Mark a successful 2xx response on an account, clearing transient failure/backoff counters. */
  recordSuccess(account: ManagedAccount): void {
    account.consecutiveFailures = 0;
    account.circuitOpenUntil = undefined;
    account.rateLimitBackoffStep = 0;
    account.lastError = undefined;
    account.lastUsed = Date.now();
  }

  /**
   * Mark an account as rate-limited (global or per-model).
   * Uses escalating backoff when the upstream response omits a reset timestamp.
   */
  recordRateLimit(
    account: ManagedAccount,
    options: { retryAfterMs?: number; model?: string; now?: number } = {},
  ): number {
    const now = options.now ?? Date.now();
    let durationMs = options.retryAfterMs;

    if (!durationMs || !Number.isFinite(durationMs) || durationMs <= 0) {
      const step = Math.min(
        account.rateLimitBackoffStep ?? 0,
        MISSING_RESET_BACKOFF_MS.length - 1,
      );
      durationMs = MISSING_RESET_BACKOFF_MS[step];
      account.rateLimitBackoffStep = step + 1;
    } else {
      // Clamp extreme or tiny values sensibly (10s minimum, 7 days maximum).
      durationMs = Math.max(10_000, Math.min(7 * 24 * 60 * 60_000, Math.round(durationMs)));
    }

    const resetAt = now + durationMs;
    if (options.model && this.config.perModelRateLimits) {
      account.rateLimitResets[options.model] = resetAt;
    } else {
      account.globalRateLimitReset = resetAt;
    }
    account.lastError = `Rate limited until ${new Date(resetAt).toISOString()}`;
    return durationMs;
  }

  /** Mark a transient server/network failure; opens circuit breaker after threshold hits. */
  recordTransientFailure(account: ManagedAccount, error: string, now = Date.now()): void {
    account.consecutiveFailures = (account.consecutiveFailures ?? 0) + 1;
    account.lastError = error;
    if (account.consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
      const idx = Math.min(
        account.consecutiveFailures - CIRCUIT_BREAKER_THRESHOLD,
        CIRCUIT_BREAKER_DURATIONS_MS.length - 1,
      );
      account.circuitOpenUntil = now + CIRCUIT_BREAKER_DURATIONS_MS[idx];
    }
  }

  /** Mark an account temporarily unsupported for a specific model (no global penalty). */
  recordUnsupportedModel(account: ManagedAccount, model: string, now = Date.now()): void {
    if (!account.unsupportedModels) account.unsupportedModels = {};
    account.unsupportedModels[model] = now + MODEL_UNSUPPORTED_TTL_MS;
  }

  /** Mark an account as expired / needing re-authentication. */
  recordExpired(account: ManagedAccount, message: string): void {
    account.expired = true;
    account.lastRefreshError = message;
    account.lastError = message;
    if (account.clientId) {
      this.expiredClientIds.add(account.clientId);
    }
  }

  /** Clear temporary cooldowns, rate limits, circuit breakers, and unsupported-model cache. */
  clearCooldowns(targetAccountId?: string): number {
    let cleared = 0;
    for (const acc of this.accounts) {
      if (targetAccountId && acc.id !== targetAccountId) continue;
      acc.rateLimitResets = {};
      acc.globalRateLimitReset = undefined;
      acc.cooldownUntil = undefined;
      acc.circuitOpenUntil = undefined;
      acc.unsupportedModels = {};
      acc.consecutiveFailures = 0;
      acc.rateLimitBackoffStep = 0;
      acc.lastError = undefined;
      cleared++;
    }
    return cleared;
  }

  /**
   * Ensure the account has a valid, non-expiring access token.
   * Deduplicates concurrent refreshes with single-flight promises.
   */
  async ensureValidToken(
    account: ManagedAccount,
    options: {
      forceRefresh?: boolean;
      nativeResolver?: NativeTokenResolver;
      now?: number;
    } = {},
  ): Promise<boolean> {
    const now = options.now ?? Date.now();

    if (account.expired && !options.forceRefresh) {
      return false;
    }

    const threshold = this.config.proactiveRefreshThresholdMs;
    const isFresh =
      !options.forceRefresh &&
      Boolean(account.access) &&
      (!account.expires || account.expires === 0 || account.expires > now + threshold);

    if (isFresh) {
      return true;
    }

    const inflight = this.inflightRefreshes.get(account.id);
    if (inflight) {
      return inflight;
    }

    const promise = (async () => {
      try {
        if (account.source === "opencode-native") {
          if (!options.nativeResolver || !account.nativeCredentialId) {
            return Boolean(account.access);
          }
          const resolved = await options.nativeResolver(account.nativeCredentialId);
          if (!resolved?.access) {
            this.recordExpired(account, "OpenCode could not resolve this credential. Reconnect.");
            return false;
          }
          account.access = resolved.access;
          if (resolved.expires !== undefined) account.expires = resolved.expires;
          if (resolved.clientId) account.clientId = resolved.clientId;
          if (resolved.email) account.email = resolved.email;
          if (resolved.accountId) account.accountId = resolved.accountId;
          if (resolved.scopes) account.scopes = resolved.scopes;
          account.expired = false;
          account.lastRefreshError = undefined;
          return true;
        }

        // Plugin-store token: re-read disk under lock first so sibling refreshes win.
        if (existsSync(this.accountsFile) && !options.forceRefresh) {
          try {
            const disk = JSON.parse(
              readFileSync(this.accountsFile, "utf-8"),
            ) as Partial<AccountsStorageV2>;
            const freshOnDisk = disk.accounts?.find((a) => a.id === account.id);
            if (
              freshOnDisk?.access &&
              freshOnDisk.parts?.refreshToken &&
              freshOnDisk.expires &&
              freshOnDisk.expires > Date.now() + threshold
            ) {
              account.access = freshOnDisk.access;
              account.parts.refreshToken = freshOnDisk.parts.refreshToken;
              account.expires = freshOnDisk.expires;
              account.expired = false;
              return true;
            }
          } catch {
            // Proceed to remote refresh.
          }
        }

        if (!account.parts.refreshToken) {
          this.recordExpired(account, "Missing refresh token. Connect again.");
          return false;
        }

        if (account.authMode === "chatgpt-token-sharing") {
          if (!account.clientId) {
            this.recordExpired(
              account,
              "This ChatGPT connection has no registered client ID. Connect again.",
            );
            return false;
          }
          const result = await refreshChatGPTToken({
            refreshToken: account.parts.refreshToken,
            clientId: account.clientId,
          });
          if (result.type === "success") {
            account.access = result.access;
            account.parts.refreshToken = result.refresh;
            account.expires = result.expires;
            if (result.scopes) account.scopes = result.scopes;
            account.expired = false;
            account.consecutiveFailures = 0;
            account.lastRefreshError = undefined;
            this.expiredClientIds.delete(account.clientId);
            await this.saveToDisk();
            return true;
          }
          if (result.type === "expired") {
            this.recordExpired(account, result.message);
            await this.saveToDisk();
            return false;
          }
          this.recordTransientFailure(account, result.message);
          return false;
        }

        // Legacy Codex token refresh.
        const legacy = await refreshLegacyCodexToken(account.parts.refreshToken);
        if (legacy.type === "success") {
          account.access = legacy.access;
          account.parts.refreshToken = legacy.refresh;
          account.expires = legacy.expires;
          account.expired = false;
          account.consecutiveFailures = 0;
          account.lastRefreshError = undefined;
          const decoded = decodeJWT(legacy.access);
          if (decoded) {
            account.accountId = extractAccountIdFromClaims(decoded) ?? account.accountId;
          }
          await this.saveToDisk();
          return true;
        }
        if (legacy.code === "invalid_grant" || legacy.code === "refresh_token_reused") {
          this.recordExpired(account, `Token invalid (${legacy.code}). Connect again.`);
          await this.saveToDisk();
          return false;
        }
        this.recordTransientFailure(account, "Legacy Codex token refresh failed");
        return false;
      } catch (err) {
        this.recordTransientFailure(
          account,
          err instanceof Error ? err.message : String(err),
        );
        return false;
      } finally {
        this.inflightRefreshes.delete(account.id);
      }
    })();

    this.inflightRefreshes.set(account.id, promise);
    return promise;
  }

  /** Helper returning display label for any account. */
  formatLabel(account: ManagedAccount): string {
    return account.email || account.label || `Account ${account.index + 1}`;
  }

  /** Helper returning summary snapshot for strategy updates. */
  setStrategy(strategy: SelectionStrategy, reserveQuotaPercent?: number): void {
    this.config.accountSelectionStrategy = strategy;
    if (reserveQuotaPercent !== undefined) {
      this.config.reserveQuotaPercent = Math.max(0, Math.min(50, reserveQuotaPercent));
    }
  }
}

export type { EffectiveQuota };
