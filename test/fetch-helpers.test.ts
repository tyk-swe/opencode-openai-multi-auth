import { describe, it, expect } from "vitest";
import { buildAccountHeaders, resolveTargetUrl } from "../lib/request/fetch-helpers.js";

describe("fetch-helpers (zero-degradation headers & routing)", () => {
  it("routes chatgpt-token-sharing to api.openai.com/v1 and codex-legacy to chatgpt.com/backend-api/codex", () => {
    expect(
      resolveTargetUrl("https://api.openai.com/v1/responses", "chatgpt-token-sharing"),
    ).toBe("https://api.openai.com/v1/responses");
    expect(
      resolveTargetUrl("https://chatgpt.com/backend-api/codex/responses", "chatgpt-token-sharing"),
    ).toBe("https://api.openai.com/v1/responses");
    expect(
      resolveTargetUrl("https://api.openai.com/v1/responses", "codex-legacy"),
    ).toBe("https://chatgpt.com/backend-api/codex/responses");
  });

  it("only authorizes official HTTPS origins and correct path boundaries", () => {
    for (const url of [
      "https://proxy.example.invalid/v1/responses", "https://api.openai.com:8080/v1/responses",
      "http://api.openai.com/v1/responses", "https://api.openai.com/v10/responses",
      "https://chatgpt.com/backend-api/codex-alt/responses",
    ]) {
      expect(() => resolveTargetUrl(url, "chatgpt-token-sharing")).toThrow();
      expect(() => resolveTargetUrl(url, "codex-legacy")).toThrow();
    }
  });

  it("preserves Content-Encoding: zstd, User-Agent, and sets OpenCode session headers", () => {
    const headers = buildAccountHeaders(
      {
        "Content-Type": "application/json",
        "Content-Encoding": "zstd",
        "User-Agent": "opencode/2.6.5",
        "x-api-key": "should-be-removed",
      },
      {
        accessToken: "tok_abc",
        authMode: "chatgpt-token-sharing",
        sessionId: "ses_123",
        affinityId: "root_456",
      },
    );

    expect(headers.get("authorization")).toBe("Bearer tok_abc");
    expect(headers.get("x-api-key")).toBeNull();
    expect(headers.get("content-encoding")).toBe("zstd");
    expect(headers.get("user-agent")).toBe("opencode/2.6.5");
    expect(headers.get("session-id")).toBe("root_456");
    expect(headers.get("thread-id")).toBe("ses_123");
    expect(headers.get("x-client-request-id")).toBe("ses_123");
    expect(headers.get("chatgpt-account-id")).toBeNull();
  });

  it("adds chatgpt-account-id only for codex-legacy accounts", () => {
    const headers = buildAccountHeaders(undefined, {
      accessToken: "tok_leg",
      authMode: "codex-legacy",
      accountId: "acct_999",
    });
    expect(headers.get("chatgpt-account-id")).toBe("acct_999");
  });
});
