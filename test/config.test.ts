import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clampReservePercent, loadPluginConfig, savePluginConfigPatch } from "../lib/config.js";

describe("loadPluginConfig (precedence: env > options > file > defaults)", () => {
  let tempDir: string;
  let configFile: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "cfg-test-"));
    configFile = join(tempDir, "config.json");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("defaults to fill-first with 3% reserve", () => {
    const cfg = loadPluginConfig({}, { OPENCODE_OPENAI_CONFIG: configFile });
    expect(cfg.accountSelectionStrategy).toBe("fill-first");
    expect(cfg.reserveQuotaPercent).toBe(3);
  });

  it("applies precedence env > options > file", () => {
    writeFileSync(configFile, JSON.stringify({ strategy: "round-robin", reserveQuotaPercent: 10 }));

    const fromFile = loadPluginConfig({}, { OPENCODE_OPENAI_CONFIG: configFile });
    expect(fromFile.accountSelectionStrategy).toBe("round-robin");
    expect(fromFile.reserveQuotaPercent).toBe(10);

    const fromOpts = loadPluginConfig(
      { strategy: "hybrid", reserveQuotaPercent: 5 },
      { OPENCODE_OPENAI_CONFIG: configFile },
    );
    expect(fromOpts.accountSelectionStrategy).toBe("hybrid");
    expect(fromOpts.reserveQuotaPercent).toBe(5);

    const fromEnv = loadPluginConfig(
      { strategy: "hybrid", reserveQuotaPercent: 5 },
      {
        OPENCODE_OPENAI_CONFIG: configFile,
        OPENCODE_OPENAI_STRATEGY: "sticky",
        OPENCODE_OPENAI_RESERVE_PERCENT: "2",
      },
    );
    expect(fromEnv.accountSelectionStrategy).toBe("sticky");
    expect(fromEnv.reserveQuotaPercent).toBe(2);
  });

  it("clamps reserve percent to [0, 50] and persists patches", () => {
    expect(clampReservePercent(-5)).toBe(0);
    expect(clampReservePercent(99)).toBe(50);
    savePluginConfigPatch(configFile, { strategy: "fill-first", reserveQuotaPercent: 4 });
    const saved = JSON.parse(readFileSync(configFile, "utf-8"));
    expect(saved).toEqual({ strategy: "fill-first", reserveQuotaPercent: 4 });
  });
});
