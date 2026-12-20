import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  buildChatGPTAuthorizeUrl,
  exchangeChatGPTAuthorizationCode,
  generatePkce,
  generateRandomToken,
  getOrCreateHostId,
  parseChatGPTRedirectInput,
  refreshChatGPTToken,
  revokeChatGPTToken,
  startEphemeralLoopbackServer,
  verifyChatGPTIdToken,
} from "../lib/auth/chatgpt-oauth.js";
import {
  CHATGPT_AGENT_NAME,
  CHATGPT_API_BASE_URL,
  CHATGPT_ISSUER,
  CHATGPT_REGISTRATION_CLIENT_ID,
  CHATGPT_TOKEN_SHARING_SCOPE,
} from "../lib/constants.js";

describe("ChatGPT Sign-In OAuth (chatgpt-token-sharing)", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "chatgpt-oauth-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("persists a stable urn:uuid host ID across calls", () => {
    const file = join(tempDir, "host-id.json");
    const first = getOrCreateHostId(file);
    const second = getOrCreateHostId(file);
    expect(first).toMatch(/^urn:uuid:[0-9a-f-]{36}$/i);
    expect(second).toBe(first);
  });

  it("builds authorize URL for new registration with dynamic_agent_client and agent_name_hint", async () => {
    const pkce = await generatePkce();
    const url = new URL(
      buildChatGPTAuthorizeUrl({
        redirectUri: "http://127.0.0.1:43210/auth/callback",
        pkce,
        state: "state-1",
        nonce: "nonce-1",
        hostId: "urn:uuid:11111111-1111-4111-8111-111111111111",
      }),
    );

    expect(url.origin + url.pathname).toBe("https://auth.openai.com/api/accounts/authorize");
    expect(url.searchParams.get("client_id")).toBe(CHATGPT_REGISTRATION_CLIENT_ID);
    expect(url.searchParams.get("agent_name_hint")).toBe(CHATGPT_AGENT_NAME);
    expect(url.searchParams.get("ext_agent_host_id")).toBe("urn:uuid:11111111-1111-4111-8111-111111111111");
    expect(url.searchParams.get("resource")).toBe(CHATGPT_API_BASE_URL);
    expect(url.searchParams.get("scope")).toContain(CHATGPT_TOKEN_SHARING_SCOPE);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(pkce.challenge);
    expect(url.searchParams.get("login_hint")).toBeNull();
  });

  it("builds reconnect URL with savedClientId and login_hint without agent_name_hint", async () => {
    const pkce = await generatePkce();
    const url = new URL(
      buildChatGPTAuthorizeUrl({
        redirectUri: "http://127.0.0.1:43210/auth/callback",
        pkce,
        state: "state-2",
        nonce: "nonce-2",
        hostId: "urn:uuid:11111111-1111-4111-8111-111111111111",
        savedClientId: "oaiapp_issued_123",
        loginHint: "alice@example.com",
      }),
    );

    expect(url.searchParams.get("client_id")).toBe("oaiapp_issued_123");
    expect(url.searchParams.get("agent_name_hint")).toBeNull();
    expect(url.searchParams.get("login_hint")).toBe("alice@example.com");
  });

  it("parses pasted redirect URLs, query strings, and code#state", () => {
    expect(
      parseChatGPTRedirectInput(
        "http://127.0.0.1:12345/auth/callback?code=abc&state=xyz&client_id=oaiapp_1",
      ),
    ).toEqual({
      code: "abc",
      state: "xyz",
      clientId: "oaiapp_1",
      error: undefined,
      errorDescription: undefined,
    });
    expect(parseChatGPTRedirectInput("abc#xyz")).toEqual({
      code: "abc",
      state: "xyz",
    });
  });

  it("handles ephemeral loopback callback, holds response until exchange completes, and rejects duplicates with 409", async () => {
    const state = generateRandomToken(16);
    const loopback = await startEphemeralLoopbackServer({ state });
    try {
      expect(loopback.port).toBeGreaterThan(0);
      expect(loopback.redirectUri).toBe(`http://127.0.0.1:${loopback.port}/auth/callback`);

      const callbackPromise = loopback.waitForCallback();
      const firstFetch = fetch(
        `${loopback.redirectUri}?code=code-1&state=${state}&client_id=oaiapp_abc`,
      );

      const received = await callbackPromise;
      expect(received.code).toBe("code-1");
      expect(received.clientId).toBe("oaiapp_abc");

      // Duplicate callback should return 409.
      const dupRes = await fetch(
        `${loopback.redirectUri}?code=code-2&state=${state}&client_id=oaiapp_abc`,
      );
      expect(dupRes.status).toBe(409);

      // Finish the first response only after verification completes.
      received.respond(undefined, "alice@example.com");
      const firstRes = await firstFetch;
      expect(firstRes.status).toBe(200);
      const html = await firstRes.text();
      expect(html).toContain("alice@example.com");
    } finally {
      loopback.close();
    }
  });

  it("keeps waiting when an unrelated browser callback arrives first", async () => {
    const server = await startEphemeralLoopbackServer({ state: "expected" });
    try {
      const callback = server.waitForCallback();
      for (const url of ["?error=access_denied&state=wrong", "?code=other&state=wrong", "?state=expected"]) {
        expect((await fetch(server.redirectUri + url)).status).toBe(400);
      }
      server.submitRedirect("?code=issued&state=expected&client_id=client");
      expect((await callback).code).toBe("issued");
    } finally {
      server.close();
    }
  });

  it("supports cancelled callback page on access_denied", async () => {
    const state = generateRandomToken(16);
    const loopback = await startEphemeralLoopbackServer({ state });
    try {
      const wait = loopback.waitForCallback().catch((e) => e);
      const res = await fetch(
        `${loopback.redirectUri}?error=access_denied&state=${state}`,
      );
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html.toLowerCase()).toContain("cancelled");
      expect(await wait).toBeInstanceOf(Error);
    } finally {
      loopback.close();
    }
  });

  it("supports pasted redirect submission through loopback controller", async () => {
    const state = generateRandomToken(16);
    const loopback = await startEphemeralLoopbackServer({ state });
    try {
      const wait = loopback.waitForCallback();
      expect(() =>
        loopback.submitRedirect(
          `http://127.0.0.1:${loopback.port}/auth/callback?code=ok&state=wrong`,
        ),
      ).toThrow(/state/i);

      loopback.submitRedirect(
        `http://127.0.0.1:${loopback.port}/auth/callback?code=pasted-code&state=${state}&client_id=oaiapp_pasted`,
      );
      const result = await wait;
      expect(result.code).toBe("pasted-code");
      expect(result.clientId).toBe("oaiapp_pasted");
    } finally {
      loopback.close();
    }
  });

  it("exchanges code, verifies required scope and id_token, refreshes, detects invalid_grant, and revokes", async () => {
    const receivedForms: Array<{ path: string; body: Record<string, string> }> = [];
    const server: Server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = Object.fromEntries(new URLSearchParams(raw));
        receivedForms.push({ path: req.url ?? "", body });
        if (req.url === "/token-ok") {
          res.writeHead(200, { "Content-Type": "application/json" }).end(
            JSON.stringify({
              access_token: "acc_1",
              refresh_token: "ref_1",
              id_token: "id_1",
              expires_in: 3600,
              scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
            }),
          );
          return;
        }
        if (req.url === "/token-no-scope") {
          res.writeHead(200, { "Content-Type": "application/json" }).end(
            JSON.stringify({
              access_token: "acc_1",
              refresh_token: "ref_1",
              id_token: "id_1",
              scope: "openid profile email",
            }),
          );
          return;
        }
        if (req.url === "/refresh-expired") {
          res.writeHead(400, { "Content-Type": "application/json" }).end(
            JSON.stringify({ error: "invalid_grant" }),
          );
          return;
        }
        if (req.url === "/revoke-ok") {
          res.writeHead(200).end();
          return;
        }
        res.writeHead(500).end("server error");
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      const ok = await exchangeChatGPTAuthorizationCode({
        code: "code-123",
        clientId: "oaiapp_1",
        codeVerifier: "ver-123",
        redirectUri: "http://127.0.0.1:9999/auth/callback",
        tokenUrl: `${base}/token-ok`,
      });
      expect(ok.access).toBe("acc_1");
      expect(receivedForms[0].body.resource).toBe(CHATGPT_API_BASE_URL);

      await expect(
        exchangeChatGPTAuthorizationCode({
          code: "code-123",
          clientId: "oaiapp_1",
          codeVerifier: "ver-123",
          redirectUri: "http://127.0.0.1:9999/auth/callback",
          tokenUrl: `${base}/token-no-scope`,
        }),
      ).rejects.toThrow(/token sharing/i);

      const expired = await refreshChatGPTToken({
        refreshToken: "ref_1",
        clientId: "oaiapp_1",
        tokenUrl: `${base}/refresh-expired`,
      });
      expect(expired.type).toBe("expired");

      const failed = await refreshChatGPTToken({
        refreshToken: "ref_1",
        clientId: "oaiapp_1",
        tokenUrl: `${base}/boom`,
      });
      expect(failed.type).toBe("failed");

      await revokeChatGPTToken({
        refreshToken: "ref_1",
        clientId: "oaiapp_1",
        revokeUrl: `${base}/revoke-ok`,
      });
      const revokeForm = receivedForms.find((f) => f.path === "/revoke-ok");
      expect(revokeForm?.body).toEqual({
        token: "ref_1",
        token_type_hint: "refresh_token",
        client_id: "oaiapp_1",
      });
    } finally {
      server.close();
    }
  });

  it("cryptographically verifies RS256 ID tokens against JWKS and rejects bad nonce/aud/sub", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "test-key-1";
    jwk.alg = "RS256";
    jwk.use = "sig";

    const jwksServer: Server = createServer((_req, res) => {
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
    const port = (jwksServer.address() as { port: number }).port;
    const jwksUrl = `http://127.0.0.1:${port}/.well-known/jwks.json`;

    try {
      const sign = async (claims: Record<string, unknown>, aud = "oaiapp_verify") =>
        new SignJWT(claims)
          .setProtectedHeader({ alg: "RS256", kid: "test-key-1" })
          .setIssuer(CHATGPT_ISSUER)
          .setAudience(aud)
          .setExpirationTime("10m")
          .sign(privateKey);

      const validToken = await sign({
        sub: "user_123",
        nonce: "nonce-ok",
        email: "dev@example.com",
      });
      const verified = await verifyChatGPTIdToken(
        validToken,
        "oaiapp_verify",
        "nonce-ok",
        jwksUrl,
      );
      expect(verified).toEqual({ sub: "user_123", email: "dev@example.com" });

      await expect(
        verifyChatGPTIdToken(validToken, "oaiapp_verify", "nonce-wrong", jwksUrl),
      ).rejects.toThrow();

      await expect(
        verifyChatGPTIdToken(validToken, "oaiapp_other", "nonce-ok", jwksUrl),
      ).rejects.toThrow();

      const emptySubToken = await sign({ sub: "   ", nonce: "nonce-ok" });
      await expect(
        verifyChatGPTIdToken(emptySubToken, "oaiapp_verify", "nonce-ok", jwksUrl),
      ).rejects.toThrow();
    } finally {
      jwksServer.close();
    }
  });
});
