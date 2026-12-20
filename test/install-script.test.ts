import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const SCRIPT = resolve("scripts/install-opencode-codex-auth.js");

describe("install script (OpenCode V2 default)", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "install-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("writes V2 plugins array and does NOT inject hardcoded provider.openai.models overrides", () => {
    execFileSync(process.execPath, [SCRIPT, "--strategy", "fill-first", "--reserve", "3", "--no-cache-clear"], {
      env: { ...process.env, OPENCODE_CONFIG_DIR: tempDir },
    });

    const configPath = join(tempDir, "opencode.jsonc");
    expect(existsSync(configPath)).toBe(true);
    const parsed = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(Array.isArray(parsed.plugins)).toBe(true);
    expect(parsed.plugins).toHaveLength(1);
    expect(parsed.plugins[0]).toEqual({
      package: "github:tyk-swe/opencode-openai-multi-auth#main::path:lib",
      options: { strategy: "fill-first", reserveQuotaPercent: 3 },
    });
    expect(parsed.provider?.openai?.models).toBeUndefined();
  });

  it("supports --v1 legacy plugin key and --uninstall", () => {
    execFileSync(process.execPath, [SCRIPT, "--v1", "--no-cache-clear"], {
      env: { ...process.env, OPENCODE_CONFIG_DIR: tempDir },
    });

    const configPath = join(tempDir, "opencode.jsonc");
    let parsed = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(parsed.plugin).toEqual(["github:tyk-swe/opencode-openai-multi-auth#main::path:lib"]);

    execFileSync(process.execPath, [SCRIPT, "--v1", "--uninstall", "--no-cache-clear"], {
      env: { ...process.env, OPENCODE_CONFIG_DIR: tempDir },
    });
    parsed = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(parsed.plugin).toEqual([]);
  });
});
