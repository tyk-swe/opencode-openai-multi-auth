import { describe, it, expect } from "vitest";
import dualExport, { OpenAIAuthPlugin } from "../index.js";

describe("Dual OpenCode V2 + V1 exports", () => {
  it("exports V2 Plugin definition (id + setup) and V1 server()", () => {
    expect(dualExport.id).toBe("opencode-openai-multi-auth");
    expect(typeof dualExport.setup).toBe("function");
    expect(typeof dualExport.server).toBe("function");
    expect(dualExport.server).toBe(OpenAIAuthPlugin);
  });
});

it("presents usage under saved V1 logins with no tools or toasts", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { vi } = await import("vitest");
  const home = mkdtempSync(join(tmpdir(), "opencode-v1-"));
  vi.stubEnv("HOME", home);
  vi.resetModules();
  try {
    const { AccountManager } = await import("../lib/accounts/manager.js");
    const { OpenAIAuthPlugin: plugin } = await import("../index.js");
    const manager = new AccountManager();
    for (const id of ["a", "b"]) {
      await manager.addAccount({
        authMode: "chatgpt-token-sharing", clientId: id, accessToken: "access-" + id, refreshToken: "refresh-" + id,
        expires: Date.now() + 3600_000,
      });
    }
    const hooks = await plugin({} as never);
    expect(hooks.tool).toBeUndefined();
    const action = hooks.auth?.methods.find((m) => m.label.startsWith("Use a saved"));
    if (action?.type !== "oauth") throw new Error("Missing account controls");
    expect(action.prompts?.[0].message).toContain("2/2 ready");
    const login = await action.authorize({ account: "client:b", strategy: "sticky", reserve: "7", reset: "one" });
    if (login.method !== "auto") throw new Error("Unexpected login method");
    expect(await login.callback()).toMatchObject({ type: "success", access: "access-b" });
    await manager.loadFromDisk();
    expect(manager.getActiveAccount()?.clientId).toBe("b");
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});
