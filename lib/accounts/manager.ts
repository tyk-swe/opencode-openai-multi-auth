/**
 * Unified Multi-Account Manager (V2 storage with automatic V1 migration).
 *
 * Uses cross-process file locking + atomic rename + merge-on-write, single-flight
 * refresh deduplication, and native OpenCode V2 connection syncing without duplicating secrets.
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
import { CHATGPT_METHOD_ID } from "../constants.js";
import type { EffectiveQuota } from "../quota/tracker.js";
import { ensureSecureFile, withFileLock, writeJsonSecure } from "../secure-file.js";
import type { AuthMode, SelectionStrategy } from "../types.js";
import { selectAccount, type QuotaLookup, type SelectionResult } from "./selector.js";
import {
  DEFAULT_MULTI_ACCOUNT_CONFIG,
  type AccountsStorageV2,
  type ManagedAccount,
  type MultiAccountConfig,
  type NativeConnectionSnapshot,
} from "./types.js";

export const DEFAULT_ACCOUNTS_FILE = join(homedir(), ".config", "opencode", "openai-accounts.json");
const OPENCODE_LEGACY_AUTH_FILE = join(homedir(), ".local", "share", "opencode", "auth.json");

const CIRCUIT_THRESHOLD = 3;
const CIRCUIT_BACKOFF_MS = [30_000, 60_000, 120_000];
const RATE_LIMIT_BACKOFF_MS = [15 * 60_000, 30 * 60_000, 60 * 60_000, 3 * 60 * 60_000];
const MODEL_UNSUPPORTED_TTL_MS = 30 * 60_000;

export type NativeTokenResolver = (credentialId: string) => Promise<{
  access: string;
  refresh?: string;
  expires?: number;
  clientId?: string;
  email?: string;
  accountId?: string;
  scopes?: string[];
} | null>;

type LegacyStorageV1 = {
  version: 1;
  accounts?: Array<Record<string, unknown>>;
  activeAccountIndex?: number;
  roundRobinCursor?: number;
};

function makeStableId(input: {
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
  return `tok:${createHash("sha256").update(input.refreshToken).digest("hex").slice(0, 16)}`;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function migrateV1Account(entry: Record<string, unknown>, idx: number): ManagedAccount {
  const parts = (entry.parts as { refreshToken?: string } | undefined) ?? {};
  const refreshToken = str(parts.refreshToken) ?? "";
  const access = str(entry.access);
  const claims = access ? decodeJWT(access) : null;
  const authClaims = claims?.["https://api.openai.com/auth"];
  const profile = claims?.["https://api.openai.com/profile"];
  const accountId = str(entry.accountId) ?? extractAccountIdFromClaims(claims);
  const userId = str(entry.userId) ?? str(authClaims?.chatgpt_user_id);

  return {
    id: makeStableId({ userId, accountId, refreshToken }),
    index: idx,
    source: "plugin-store",
    authMode: "codex-legacy",
    accountId,
    userId,
    email: str(entry.email) ?? str(profile?.email),
    planType: str(entry.planType) ?? str(authClaims?.chatgpt_plan_type),
    addedAt: typeof entry.addedAt === "number" ? entry.addedAt : Date.now(),
    lastUsed: typeof entry.lastUsed === "number" ? entry.lastUsed : undefined,
    parts: { refreshToken },
    access,
    expires: typeof entry.expires === "number" ? entry.expires : undefined,
    rateLimitResets:
      entry.rateLimitResets && typeof entry.rateLimitResets === "object"
        ? (entry.rateLimitResets as Record<string, number>)
        : {},
    globalRateLimitReset: typeof entry.globalRateLimitReset === "number" ? entry.globalRateLimitReset : undefined,
    consecutiveFailures: typeof entry.consecutiveFailures === "number" ? entry.consecutiveFailures : 0,
    lastRefreshError: str(entry.lastRefreshError),
  };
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
  private knownIds = new Set<string>();
  private readonly inflightRefreshes = new Map<string, Promise<boolean>>();

  constructor(config: Partial<MultiAccountConfig> = {}, options: { accountsFile?: string } = {}) {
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
    return (this.hostId ??= getOrCreateHostId());
  }

  getExpiredClientIds(): string[] {
    return Array.from(this.expiredClientIds);
  }

  findReconnectTarget(email?: string): ManagedAccount | undefined {
    const expired = this.accounts.filter((a) => a.expired && a.authMode === "chatgpt-token-sharing" && a.clientId);
    if (email) {
      const hit = expired.find((a) => a.email?.toLowerCase() === email.toLowerCase());
      if (hit) return hit;
    }
    return (this.activeAccountId ? expired.find((a) => a.id === this.activeAccountId) : undefined) ?? expired[0];
  }

  async loadFromDisk(): Promise<void> {
    if (!existsSync(this.accountsFile)) return;
    ensureSecureFile(this.accountsFile);

    try {
      const raw = JSON.parse(readFileSync(this.accountsFile, "utf-8")) as AccountsStorageV2 | LegacyStorageV1;
      if (raw?.version === 2 && Array.isArray(raw.accounts)) {
        this.hostId = raw.hostId;
        this.accounts = raw.accounts.map((acc, idx) => this.normalizeAccount(acc, idx));
        this.knownIds = new Set(this.accounts.map((a) => a.id));
        this.reindex();
        this.activeAccountId =
          raw.activeAccountId && this.accounts.some((a) => a.id === raw.activeAccountId)
            ? raw.activeAccountId
            : this.accounts[raw.activeAccountIndex ?? 0]?.id;
        this.roundRobinCursor = raw.roundRobinCursor ?? 0;
        this.expiredClientIds = new Set(Array.isArray(raw.expiredClientIds) ? raw.expiredClientIds : []);
        this.strategyInitialized = false;
      } else if (raw?.version === 1 && Array.isArray(raw.accounts)) {
        this.accounts = raw.accounts.map(migrateV1Account);
        this.reindex();
        const activeIdx = raw.activeAccountIndex ?? 0;
        this.activeAccountId = this.accounts[activeIdx]?.id ?? this.accounts[0]?.id;
        this.roundRobinCursor = raw.roundRobinCursor ?? activeIdx;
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

  private normalizeAccount(acc: ManagedAccount, idx: number): ManagedAccount {
    return {
      ...acc,
      id:
        acc.id ||
        makeStableId({
          clientId: acc.clientId,
          subject: acc.subject,
          userId: acc.userId,
          accountId: acc.accountId,
          refreshToken: acc.parts?.refreshToken ?? String(idx),
        }),
      index: idx,
      source: acc.source === "opencode-native" ? "opencode-native" : "plugin-store",
      authMode: acc.authMode === "chatgpt-token-sharing" ? "chatgpt-token-sharing" : "codex-legacy",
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
    const accounts = this.accounts.map((acc) =>
      acc.source === "opencode-native" ? { ...acc, parts: { refreshToken: "" }, access: undefined } : { ...acc },
    );
    const activeIdx = this.accounts.findIndex((a) => a.id === this.activeAccountId);
    return {
      version: 2,
      hostId: this.hostId,
      accounts,
      activeAccountId: this.activeAccountId,
      activeAccountIndex: activeIdx >= 0 ? activeIdx : 0,
      roundRobinCursor: this.roundRobinCursor,
      expiredClientIds: Array.from(this.expiredClientIds),
    };
  }

  async saveToDisk(): Promise<void> {
    await withFileLock(this.lockPath, () => {
      if (existsSync(this.accountsFile)) {
        // Never overwrite unreadable credentials or write around a busy lock.
        const disk = JSON.parse(readFileSync(this.accountsFile, "utf-8")) as AccountsStorageV2 | LegacyStorageV1;
        if (disk.version === 2 && Array.isArray(disk.accounts)) {
          const diskIds = new Set(disk.accounts.map((a) => a.id));
          this.accounts = this.accounts.filter((a) =>
            a.source !== "plugin-store" || !this.knownIds.has(a.id) || diskIds.has(a.id),
          );
          for (const other of disk.accounts) {
            if (other.source !== "plugin-store") continue;
            const local = this.accounts.find((a) => a.id === other.id);
            if (!local && !this.knownIds.has(other.id)) {
              this.accounts.push(this.normalizeAccount(other, this.accounts.length));
            } else if (local?.source === "plugin-store" && other.expires &&
                (!local.expires || other.expires > local.expires) && other.access && other.parts?.refreshToken) {
              local.access = other.access;
              local.parts.refreshToken = other.parts.refreshToken;
              local.expires = other.expires;
              local.expired = other.expired;
            }
          }
          for (const id of disk.expiredClientIds ?? []) {
            if (!this.accounts.some((a) => a.clientId === id && !a.expired)) this.expiredClientIds.add(id);
          }
          this.reindex();
          this.activeAccountId = this.getActiveAccount()?.id;
        } else if (disk.version !== 1 || !Array.isArray(disk.accounts)) {
          throw new Error("Unsupported ChatGPT account file format");
        }
      }
      writeJsonSecure(this.accountsFile, this.buildStoragePayload());
      this.knownIds = new Set(this.accounts.map((a) => a.id));
    });
  }

  async importFromOpenCodeAuth(authFilePath = OPENCODE_LEGACY_AUTH_FILE): Promise<void> {
    if (!existsSync(authFilePath)) return;
    try {
      const entry = JSON.parse(readFileSync(authFilePath, "utf-8"))?.openai as
        | {
            type?: string;
            refresh?: string;
            access?: string;
            expires?: number;
            methodID?: string;
            metadata?: { clientID?: string; email?: string; scopes?: string[]; accountID?: string };
          }
        | undefined;
      if (entry?.type !== "oauth" || !entry.refresh) return;

      const meta = entry.metadata;
      if (this.accounts.some((a) => (meta?.clientID && a.clientId === meta.clientID) || a.parts.refreshToken === entry.refresh)) {
        return;
      }

      const authMode: AuthMode =
        entry.methodID === CHATGPT_METHOD_ID || Boolean(meta?.clientID) ? "chatgpt-token-sharing" : "codex-legacy";
      await this.addAccount({
        authMode,
        clientId: meta?.clientID,
        email: meta?.email,
        accountId: meta?.accountID,
        scopes: meta?.scopes,
        refreshToken: entry.refresh,
        accessToken: entry.access,
        expires: entry.expires,
      });
    } catch {
      // Best effort.
    }
  }

  syncNativeConnections(connections: readonly NativeConnectionSnapshot[]): boolean {
    let changed = false;
    const seenIds = new Set<string>();

    for (const conn of connections) {
      const existing =
        this.accounts.find(
          (a) => a.nativeCredentialId === conn.credentialId || (conn.clientId && a.clientId === conn.clientId),
        ) ??
        (conn.email
          ? this.accounts.find(
              (a) =>
                a.source === "plugin-store" &&
                !a.clientId &&
                a.authMode === conn.authMode &&
                a.email?.toLowerCase() === conn.email!.toLowerCase(),
            )
          : undefined);

      if (existing) {
        seenIds.add(existing.id);
        const before = JSON.stringify([
          existing.source,
          existing.nativeCredentialId,
          existing.authMode,
          existing.label,
          existing.clientId,
          existing.email,
          existing.accountId,
          existing.expired,
        ]);
        existing.source = "opencode-native";
        existing.nativeCredentialId = conn.credentialId;
        existing.authMode = conn.authMode;
        if (conn.label) existing.label = conn.label;
        if (conn.clientId) existing.clientId = conn.clientId;
        if (conn.email) existing.email = conn.email;
        if (conn.accountId) existing.accountId = conn.accountId;
        if (conn.scopes?.length) existing.scopes = conn.scopes;
        const rejected = existing.expired && existing.lastRefreshError && conn.access === existing.access;
        existing.access = conn.access;
        if (conn.expires) existing.expires = conn.expires;
        if (conn.needsAuth !== undefined) existing.expired = conn.needsAuth || Boolean(rejected);
        if (!existing.expired) existing.lastRefreshError = undefined;
        const after = JSON.stringify([
          existing.source,
          existing.nativeCredentialId,
          existing.authMode,
          existing.label,
          existing.clientId,
          existing.email,
          existing.accountId,
          existing.expired,
        ]);
        if (before !== after) changed = true;
      } else {
        const id = `native:${conn.credentialId}`;
        seenIds.add(id);
        this.accounts.push({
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
        });
        changed = true;
      }
    }

    const beforeLen = this.accounts.length;
    this.accounts = this.accounts.filter((a) => a.source !== "opencode-native" || seenIds.has(a.id));
    if (this.accounts.length !== beforeLen) changed = true;

    if (changed) {
      this.reindex();
      if (!this.activeAccountId || !this.accounts.some((a) => a.id === this.activeAccountId)) {
        this.activeAccountId = this.accounts[0]?.id;
      }
    }
    return changed;
  }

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
      const claims = decodeJWT(input.accessToken);
      accountId ??= extractAccountIdFromClaims(claims);
      const authClaims = claims?.["https://api.openai.com/auth"];
      userId = str(authClaims?.chatgpt_user_id);
      planType = str(authClaims?.chatgpt_plan_type);
      email ??= str(claims?.["https://api.openai.com/profile"]?.email);
    }

    const existing = this.accounts.find(
      (a) =>
        (input.clientId && a.clientId === input.clientId) ||
        (!input.clientId && input.subject && a.subject === input.subject && a.authMode === input.authMode) ||
        (userId && a.userId === userId && a.accountId === accountId) ||
        (input.refreshToken && a.parts.refreshToken === input.refreshToken),
    );

    if (existing) {
      Object.assign(existing, {
        authMode: input.authMode,
        ...(input.clientId ? { clientId: input.clientId } : {}),
        ...(input.subject ? { subject: input.subject } : {}),
        ...(email ? { email } : {}),
        ...(input.label ? { label: input.label } : {}),
        ...(accountId ? { accountId } : {}),
        ...(userId ? { userId } : {}),
        ...(planType ? { planType } : {}),
        ...(input.scopes ? { scopes: input.scopes } : {}),
        ...(input.accessToken ? { access: input.accessToken } : {}),
        ...(input.expires ? { expires: input.expires } : {}),
        parts: { refreshToken: input.refreshToken || existing.parts.refreshToken },
        expired: false,
        consecutiveFailures: 0,
        circuitOpenUntil: undefined,
        cooldownUntil: undefined,
        lastRefreshError: undefined,
        lastError: undefined,
      });
      if (input.clientId) this.expiredClientIds.delete(input.clientId);
      this.strategyInitialized = false;
      await this.saveToDisk();
      return existing;
    }

    const account: ManagedAccount = {
      id: makeStableId({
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

    if (input.clientId) this.expiredClientIds.delete(input.clientId);
    this.accounts.push(account);
    this.reindex();
    this.activeAccountId ??= account.id;
    this.strategyInitialized = false;
    await this.saveToDisk();
    return account;
  }

  async removeAndRevokeAccount(accountId: string): Promise<boolean> {
    const idx = this.accounts.findIndex((a) => a.id === accountId);
    if (idx === -1) return false;
    const target = this.accounts[idx];

    if (target.source === "plugin-store" && target.authMode === "chatgpt-token-sharing" && target.clientId && target.parts.refreshToken) {
      await revokeChatGPTToken({ refreshToken: target.parts.refreshToken, clientId: target.clientId }).catch(() => {});
    }

    this.accounts.splice(idx, 1);
    this.reindex();
    if (this.activeAccountId === accountId) this.activeAccountId = this.accounts[0]?.id;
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

  findAccount(target: string): ManagedAccount | undefined {
    const trimmed = target.trim();
    if (!trimmed) return undefined;
    const exact = this.accounts.find((a) => a.id === trimmed || a.nativeCredentialId === trimmed);
    if (exact) return exact;
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (n >= 1 && n <= this.accounts.length) return this.accounts[n - 1];
      if (n === 0 && this.accounts[0]) return this.accounts[0];
    }
    const lower = trimmed.toLowerCase();
    return (
      this.accounts.find((a) => a.email?.toLowerCase() === lower || a.label?.toLowerCase() === lower) ??
      this.accounts.find((a) => a.email?.toLowerCase().includes(lower) || a.label?.toLowerCase().includes(lower))
    );
  }

  getActiveAccount(): ManagedAccount | null {
    if (this.accounts.length === 0) return null;
    return this.accounts.find((a) => a.id === this.activeAccountId) ?? this.accounts[0];
  }

  setActiveAccount(accountId: string): boolean {
    const match = this.accounts.find((a) => a.id === accountId);
    if (!match) return false;
    this.activeAccountId = match.id;
    this.roundRobinCursor = match.index;
    match.lastUsed = Date.now();
    return true;
  }

  private ensureStrategyInitialized(): void {
    if (this.strategyInitialized) return;
    this.strategyInitialized = true;
    if (this.accounts.length === 0) {
      this.activeAccountId = undefined;
      this.roundRobinCursor = 0;
      return;
    }
    if (!this.activeAccountId || !this.accounts.some((a) => a.id === this.activeAccountId)) {
      this.activeAccountId = this.accounts[0].id;
    }
    if (this.config.pidOffsetEnabled && this.accounts.length > 1) {
      const base = this.accounts.findIndex((a) => a.id === this.activeAccountId);
      const idx = (base + (Math.abs(process.pid) % this.accounts.length)) % this.accounts.length;
      this.activeAccountId = this.accounts[idx].id;
      this.roundRobinCursor = idx;
    }
  }

  selectBestAccount(
    quotaLookup: QuotaLookup,
    context: {
      sessionBoundAccountId?: string;
      authMode?: AuthMode;
      model?: string;
      excludeIds?: ReadonlySet<string>;
      isNewSession?: boolean;
      now?: number;
    } = {},
  ): SelectionResult {
    this.ensureStrategyInitialized();
    const now = context.now ?? Date.now();
    const result = selectAccount(
      context.authMode ? this.accounts.filter((a) => a.authMode === context.authMode) : this.accounts,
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

  recordSuccess(account: ManagedAccount): void {
    account.consecutiveFailures = 0;
    account.circuitOpenUntil = undefined;
    account.rateLimitBackoffStep = 0;
    account.lastError = undefined;
    account.lastUsed = Date.now();
  }

  recordRateLimit(
    account: ManagedAccount,
    options: { retryAfterMs?: number; model?: string; now?: number } = {},
  ): number {
    const now = options.now ?? Date.now();
    let ms = options.retryAfterMs;
    if (!ms || !Number.isFinite(ms) || ms <= 0) {
      const step = Math.min(account.rateLimitBackoffStep ?? 0, RATE_LIMIT_BACKOFF_MS.length - 1);
      ms = RATE_LIMIT_BACKOFF_MS[step];
      account.rateLimitBackoffStep = step + 1;
    } else {
      ms = Math.max(10_000, Math.min(7 * 24 * 60 * 60_000, Math.round(ms)));
    }
    const resetAt = now + ms;
    if (options.model && this.config.perModelRateLimits) account.rateLimitResets[options.model] = resetAt;
    else account.globalRateLimitReset = resetAt;
    account.lastError = `Rate limited until ${new Date(resetAt).toISOString()}`;
    return ms;
  }

  recordTransientFailure(account: ManagedAccount, error: string, now = Date.now()): void {
    account.consecutiveFailures = (account.consecutiveFailures ?? 0) + 1;
    account.lastError = error;
    if (account.consecutiveFailures >= CIRCUIT_THRESHOLD) {
      const idx = Math.min(account.consecutiveFailures - CIRCUIT_THRESHOLD, CIRCUIT_BACKOFF_MS.length - 1);
      account.circuitOpenUntil = now + CIRCUIT_BACKOFF_MS[idx];
    }
  }

  recordUnsupportedModel(account: ManagedAccount, model: string, now = Date.now()): void {
    account.unsupportedModels ??= {};
    account.unsupportedModels[model] = now + MODEL_UNSUPPORTED_TTL_MS;
  }

  recordExpired(account: ManagedAccount, message: string): void {
    account.expired = true;
    account.lastRefreshError = message;
    account.lastError = message;
    if (account.clientId) this.expiredClientIds.add(account.clientId);
  }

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

  private async resolveNativeToken(account: ManagedAccount, resolver?: NativeTokenResolver): Promise<boolean> {
    if (!resolver || !account.nativeCredentialId) return Boolean(account.access);
    const resolved = await resolver(account.nativeCredentialId);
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

  private tryLoadFreshFromDisk(account: ManagedAccount): boolean {
    if (!existsSync(this.accountsFile)) return false;
    try {
      const disk = JSON.parse(readFileSync(this.accountsFile, "utf-8")) as Partial<AccountsStorageV2>;
      const fresh = disk.accounts?.find((a) => a.id === account.id);
      if (fresh?.access && fresh.parts?.refreshToken && fresh.expires && fresh.expires > Date.now() + this.config.proactiveRefreshThresholdMs) {
        account.access = fresh.access;
        account.parts.refreshToken = fresh.parts.refreshToken;
        account.expires = fresh.expires;
        account.expired = false;
        return true;
      }
    } catch {
      // Proceed to remote refresh.
    }
    return false;
  }

  private async refreshPluginToken(account: ManagedAccount): Promise<boolean> {
    if (!account.parts.refreshToken) {
      this.recordExpired(account, "Missing refresh token. Connect again.");
      return false;
    }

    if (account.authMode === "chatgpt-token-sharing") {
      if (!account.clientId) {
        this.recordExpired(account, "This ChatGPT connection has no registered client ID. Connect again.");
        return false;
      }
      const res = await refreshChatGPTToken({ refreshToken: account.parts.refreshToken, clientId: account.clientId });
      if (res.type === "success") {
        account.access = res.access;
        account.parts.refreshToken = res.refresh;
        account.expires = res.expires;
        if (res.scopes) account.scopes = res.scopes;
        account.expired = false;
        account.consecutiveFailures = 0;
        account.lastRefreshError = undefined;
        this.expiredClientIds.delete(account.clientId);
        await this.saveToDisk();
        return true;
      }
      if (res.type === "expired") {
        this.recordExpired(account, res.message);
        await this.saveToDisk();
        return false;
      }
      this.recordTransientFailure(account, res.message);
      return false;
    }

    const legacy = await refreshLegacyCodexToken(account.parts.refreshToken);
    if (legacy.type === "success") {
      account.access = legacy.access;
      account.parts.refreshToken = legacy.refresh;
      account.expires = legacy.expires;
      account.expired = false;
      account.consecutiveFailures = 0;
      account.lastRefreshError = undefined;
      account.accountId = extractAccountIdFromClaims(decodeJWT(legacy.access)) ?? account.accountId;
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
  }

  async ensureValidToken(
    account: ManagedAccount,
    options: { forceRefresh?: boolean; nativeResolver?: NativeTokenResolver; now?: number } = {},
  ): Promise<boolean> {
    const now = options.now ?? Date.now();
    if (account.expired && !options.forceRefresh) return false;
    const isFresh =
      !options.forceRefresh &&
      Boolean(account.access) &&
      (!account.expires || account.expires === 0 || account.expires > now + this.config.proactiveRefreshThresholdMs);
    if (isFresh) return true;

    const inflight = this.inflightRefreshes.get(account.id);
    if (inflight) return inflight;

    const promise = (async () => {
      try {
        if (account.source === "opencode-native") return await this.resolveNativeToken(account, options.nativeResolver);
        // Refresh tokens rotate. Serialize redemption, then re-read the result
        // in case another OpenCode process already refreshed the same account.
        const suffix = createHash("sha256").update(account.id).digest("hex").slice(0, 20);
        return await withFileLock(this.lockPath + ".refresh-" + suffix, async () => {
          const rejected = account.access;
          if (this.tryLoadFreshFromDisk(account) && (!options.forceRefresh || account.access !== rejected)) return true;
          return this.refreshPluginToken(account);
        }, { timeoutMs: 30_000, staleMs: 45_000 });
      } catch (err) {
        this.recordTransientFailure(account, err instanceof Error ? err.message : String(err));
        return false;
      }
    })().finally(() => this.inflightRefreshes.delete(account.id));

    this.inflightRefreshes.set(account.id, promise);
    return promise;
  }

  formatLabel(account: ManagedAccount): string {
    return account.email || account.label || `Account ${account.index + 1}`;
  }

  setStrategy(strategy: SelectionStrategy, reserveQuotaPercent?: number): void {
    this.config.accountSelectionStrategy = strategy;
    if (reserveQuotaPercent !== undefined) {
      this.config.reserveQuotaPercent = Math.max(0, Math.min(50, reserveQuotaPercent));
    }
  }
}

export type { EffectiveQuota };
