import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionBindingStore } from "../lib/session-bindings.js";

describe("SessionBindingStore (V2 LRU + V1 migration)", () => {
  let tempDir: string;
  let filePath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "bindings-test-"));
    filePath = join(tempDir, "bindings.json");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("persists, reloads, counts, and deletes bindings by account", () => {
    const store = new SessionBindingStore(filePath);
    store.set("ses_1", "acc_a");
    store.set("ses_2", "acc_a");
    store.set("ses_3", "acc_b");
    store.saveToDisk();

    const reloaded = new SessionBindingStore(filePath);
    reloaded.loadFromDisk();
    expect(reloaded.get("ses_1")).toBe("acc_a");
    expect(reloaded.countByAccount("acc_a")).toBe(2);
    expect(reloaded.deleteByAccount("acc_a")).toBe(2);
    expect(reloaded.get("ses_1")).toBeUndefined();
    expect(reloaded.get("ses_3")).toBe("acc_b");
    reloaded.dispose();
    store.dispose();
  });

  it("migrates legacy v1 numeric bindings cleanly", () => {
    writeFileSync(
      filePath,
      JSON.stringify({ version: 1, bindings: { ses_old: 1 } }),
    );
    const store = new SessionBindingStore(filePath);
    store.loadFromDisk(Date.now(), ["acct:a", "acct:b"]);
    expect(store.get("ses_old")).toBe("acct:b");
    store.dispose();
  });
});
