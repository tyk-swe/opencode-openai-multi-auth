# AGENTS.md

Coding guidance for AI agents working in `opencode-openai-multi-auth` (v6).

## Overview

Multi-account **Sign in with ChatGPT** plugin for **OpenCode V2** (`@opencode/plugin` v2.6+, `./server`, `./tui`, `./rpc`) with backward-compatible **OpenCode V1** (`server()`) support.

Core guarantees:
- Matches OpenCode's official `chatgpt-token-sharing` OAuth protocol (`dynamic_agent_client`, `agent_name_hint: "OpenCode"`, `chatgpt.tokens.use.direct`, `https://api.openai.com/v1`, RS256 JWKS verification via `jose`).
- **Zero coding-quality degradation**: never rewrites system prompts, instructions, tools, or `Content-Encoding: zstd` payloads; never silently downgrades models.
- Defaults to **`fill-first`** leaving a **3% quota reserve** before switching (with session prompt-cache affinity and emergency reserve-band fallback).

## Build & Test Commands

```bash
npm run typecheck   # TypeScript check (no emit)
npm run build       # Compile TypeScript to dist/
npm test            # Run all Vitest suites
```

## Module Map

- `index.ts`: Thin dual export (`id` + `setup` for V2, `server` for V1, named `OpenAIAuthPlugin`).
- `lib/plugin-v2.ts`: OpenCode V2 `setupV2(ctx)` (connection sync, hooks, RPC, tools, commands).
- `lib/plugin-v1.ts`: OpenCode V1 compatibility adapter.
- `rpc.ts`: `ChatGPTMultiAuthRpc` contract shared between server and TUI.
- `tui.ts`: Pure-TS OpenCode V2 TUI plugin (`import type { Plugin } from "@opencode/plugin/tui"`).
- `lib/constants.ts`: ChatGPT Sign-In, legacy Codex, sharing error codes, and defaults.
- `lib/format.ts`: Shared duration, token, state-badge formatting, and `withTimeout`.
- `lib/config.ts`: Config loader (`env > pluginOptions > file > defaults`).
- `lib/oauth-callback-page.ts`: Self-contained light/dark OAuth callback HTML pages.
- `lib/auth/chatgpt-oauth.ts`: PKCE, `dynamic_agent_client` authorize URL, ephemeral loopback server, exchange, RS256 JWKS verification, refresh, revoke.
- `lib/auth/auth.ts`: Legacy Codex refresh + JWT helpers + re-exports.
- `lib/auth/browser.ts`: Validated `openBrowserUrl` (`shell: false`).
- `lib/cache/ttl-cache.ts`: Bounded LRU + TTL + SWR cache with single-flight deduplication.
- `lib/secure-file.ts`: Atomic `0o600` JSON persistence + cross-process `withFileLock`.
- `lib/quota/sse-meter.ts`: Zero-latency passive SSE/JSON token usage tap.
- `lib/quota/tracker.ts`: Header parsing (`x-codex-*`, `x-ratelimit-*`, duration/Retry-After), rolling 5h/7d accounting, adaptive calibration, circuit-broken legacy probes.
- `lib/accounts/types.ts`, `selector.ts`, `manager.ts`: Pure Fill-First (3% reserve) selector + cross-process AccountManager.
- `lib/session-bindings.ts`: Bounded LRU session → account binding store (v1 migration).
- `lib/request/fetch-helpers.ts`, `dispatcher.ts`: Verbatim request forwarding & transparent failover.
- `lib/ui/status-formatter.ts`: Unicode `/chatgpt-status` renderer.
- `scripts/install-opencode-codex-auth.js`: OpenCode V2 `plugins` installer (never injects model overrides).
