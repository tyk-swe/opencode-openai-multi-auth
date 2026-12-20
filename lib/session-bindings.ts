/**
 * Bounded LRU session -> account binding store for prompt-cache affinity.
 * Persists securely with atomic writes and debouncing.
 * Migrates seamlessly from legacy `{ bindings: { [sessionKey]: number } }`.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensureSecureFile, writeJsonSecure } from "./secure-file.js";

interface BindingEntry {
  accountId: string;
  updatedAt: number;
}

interface PersistedSessionBindingsV2 {
  version: 2;
  nativeSelection?: string;
  bindings: Record<string, BindingEntry>;
}

interface PersistedSessionBindingsV1 {
  version: 1;
  bindings: Record<string, number>;
}

const MAX_BINDINGS = 500;
const BINDING_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const SAVE_DEBOUNCE_MS = 250;

export const DEFAULT_SESSION_BINDINGS_FILE = join(
  homedir(),
  ".config",
  "opencode",
  "openai-multi-auth-session-bindings.json",
);

export class SessionBindingStore {
  private readonly bindings = new Map<string, BindingEntry>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private nativeSelection?: string;

  constructor(private readonly filePath = DEFAULT_SESSION_BINDINGS_FILE) {}

  loadFromDisk(now = Date.now(), accountIds?: readonly string[]): void {
    if (!existsSync(this.filePath)) return;
    ensureSecureFile(this.filePath);

    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf-8")) as
        | PersistedSessionBindingsV2
        | PersistedSessionBindingsV1;
      this.bindings.clear();

      if (raw?.version === 2 && raw.bindings && typeof raw.bindings === "object") {
        this.nativeSelection = raw.nativeSelection;
        const entries = Object.entries(raw.bindings)
          .filter(
            ([, v]) =>
              v &&
              typeof v.accountId === "string" &&
              typeof v.updatedAt === "number" &&
              now - v.updatedAt <= BINDING_TTL_MS,
          )
          .sort((a, b) => a[1].updatedAt - b[1].updatedAt);

        for (const [k, v] of entries) {
          this.bindings.set(k, v);
        }
      } else if (raw?.version === 1 && raw.bindings && typeof raw.bindings === "object") {
        for (const [k, idx] of Object.entries(raw.bindings)) {
          if (typeof idx === "number" && Number.isInteger(idx) && idx >= 0) {
            const accountId = accountIds?.[idx];
            if (accountId) this.bindings.set(k, { accountId, updatedAt: now });
          }
        }
      }

      this.prune(now);
    } catch {
      this.bindings.clear();
    }
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveToDisk();
    }, SAVE_DEBOUNCE_MS);
    this.saveTimer.unref?.();
  }

  saveToDisk(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.dirty = false;
    try {
      const obj: Record<string, BindingEntry> = {};
      for (const [key, entry] of this.bindings) {
        obj[key] = entry;
      }
      const data: PersistedSessionBindingsV2 = {
        version: 2,
        nativeSelection: this.nativeSelection,
        bindings: obj,
      };
      writeJsonSecure(this.filePath, data);
    } catch {
      // Best-effort persistence.
    }
  }

  get(sessionKey: string, now = Date.now()): string | undefined {
    const entry = this.bindings.get(sessionKey);
    if (!entry) return undefined;
    if (now - entry.updatedAt > BINDING_TTL_MS) {
      this.bindings.delete(sessionKey);
      this.scheduleSave();
      return undefined;
    }
    // Refresh LRU order.
    this.bindings.delete(sessionKey);
    entry.updatedAt = now;
    this.bindings.set(sessionKey, entry);
    return entry.accountId;
  }

  set(sessionKey: string, accountId: string, now = Date.now()): void {
    if (!sessionKey) return;
    if (this.bindings.has(sessionKey)) {
      this.bindings.delete(sessionKey);
    }
    this.bindings.set(sessionKey, { accountId, updatedAt: now });
    this.prune(now);
    this.scheduleSave();
  }

  // An explicit choice in OpenCode must override an older session binding.
  selectNative(credentialId: string): void {
    if (this.nativeSelection === credentialId) return;
    if (this.nativeSelection !== undefined) this.clear();
    this.nativeSelection = credentialId;
    this.scheduleSave();
  }

  clear(): void {
    this.bindings.clear();
    this.scheduleSave();
  }

  delete(sessionKey: string): void {
    if (this.bindings.delete(sessionKey)) {
      this.scheduleSave();
    }
  }

  deleteByAccount(accountId: string): number {
    let removed = 0;
    for (const [key, entry] of this.bindings) {
      if (entry.accountId === accountId) {
        this.bindings.delete(key);
        removed++;
      }
    }
    if (removed > 0) this.scheduleSave();
    return removed;
  }

  countByAccount(accountId: string, now = Date.now()): number {
    let count = 0;
    for (const entry of this.bindings.values()) {
      if (entry.accountId === accountId && now - entry.updatedAt <= BINDING_TTL_MS) {
        count++;
      }
    }
    return count;
  }

  prune(now = Date.now()): void {
    for (const [key, entry] of this.bindings) {
      if (now - entry.updatedAt > BINDING_TTL_MS) {
        this.bindings.delete(key);
      }
    }
    while (this.bindings.size > MAX_BINDINGS) {
      const oldest = this.bindings.keys().next().value;
      if (oldest === undefined) break;
      this.bindings.delete(oldest);
    }
  }

  get size(): number {
    return this.bindings.size;
  }

  dispose(): void {
    if (this.dirty) {
      this.saveToDisk();
    } else if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }
}
