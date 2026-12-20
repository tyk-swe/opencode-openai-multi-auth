/**
 * Browser utilities for OAuth flow.
 * Validates URL scheme strictly before spawning platform openers.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PLATFORM_OPENERS } from "../constants.js";

/**
 * Gets the platform-specific command to open a URL in the default browser.
 */
export function getBrowserOpener(): string {
  const platform = process.platform;
  if (platform === "darwin") return PLATFORM_OPENERS.darwin;
  if (platform === "win32") return PLATFORM_OPENERS.win32;
  return PLATFORM_OPENERS.linux;
}

function commandExists(command: string): boolean {
  if (!command) return false;

  if (process.platform === "win32" && command.toLowerCase() === "start") {
    return true;
  }

  const pathValue = process.env.PATH || "";
  const entries = pathValue.split(path.delimiter).filter(Boolean);
  if (entries.length === 0) return false;

  if (process.platform === "win32") {
    const pathext = (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
      .split(";")
      .filter(Boolean);
    for (const entry of entries) {
      for (const ext of pathext) {
        const candidate = path.join(entry, `${command}${ext}`);
        if (fs.existsSync(candidate)) return true;
      }
    }
    return false;
  }

  for (const entry of entries) {
    const candidate = path.join(entry, command);
    if (fs.existsSync(candidate)) return true;
  }
  return false;
}

/**
 * Opens an https:// URL in the default browser without using a shell on POSIX.
 * Silently returns false if URL is invalid or browser cannot be launched.
 */
export function openBrowserUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    const opener = getBrowserOpener();
    if (!commandExists(opener)) {
      return false;
    }
    const safeUrl = parsed.toString();
    const child = spawn(opener, [safeUrl], {
      stdio: "ignore",
      shell: false,
      detached: true,
    });
    child.unref?.();
    child.on("error", () => {});
    return true;
  } catch {
    return false;
  }
}
