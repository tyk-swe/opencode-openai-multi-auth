import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export function ensureSecureDir(path: string): void {
  if (!existsSync(path)) {
    mkdirSync(path, { recursive: true, mode: DIR_MODE });
  }
  try {
    chmodSync(path, DIR_MODE);
  } catch {
    // Best effort; keep runtime resilient on filesystems without POSIX chmod.
  }
}

export function ensureSecureFile(path: string): void {
  if (!existsSync(path)) return;
  try {
    chmodSync(path, FILE_MODE);
  } catch {
    // Best effort.
  }
}

export function writeJsonSecure(path: string, data: unknown): void {
  const parent = dirname(path);
  ensureSecureDir(parent);

  const suffix = `${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`;
  const tempPath = `${path}.tmp-${suffix}`;
  writeFileSync(tempPath, JSON.stringify(data, null, 2), { encoding: "utf8", mode: FILE_MODE });
  try {
    chmodSync(tempPath, FILE_MODE);
  } catch {
    // Best effort.
  }
  renameSync(tempPath, path);
  ensureSecureFile(path);
}

export interface FileLockOptions {
  timeoutMs?: number;
  staleMs?: number;
  retryDelayMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Lightweight cross-process mutual exclusion using atomic directory creation.
 * Detects and clears stale locks left behind by crashed processes.
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T> | T,
  options: FileLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const staleMs = options.staleMs ?? 30_000;
  const retryDelayMs = options.retryDelayMs ?? 25;
  const deadline = Date.now() + timeoutMs;

  ensureSecureDir(dirname(lockPath));

  let acquired = false;
  while (!acquired) {
    try {
      mkdirSync(lockPath, { mode: DIR_MODE });
      acquired = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        throw error;
      }

      // Check for stale lock from a crashed process.
      try {
        const stats = statSync(lockPath);
        if (Date.now() - stats.mtimeMs > staleMs) {
          rmSync(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        // Lock disappeared between mkdir and stat; retry immediately.
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for file lock: ${lockPath}`);
      }

      await sleep(retryDelayMs);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      rmSync(lockPath, { recursive: true, force: true });
    } catch {
      // Best effort cleanup.
    }
  }
}
