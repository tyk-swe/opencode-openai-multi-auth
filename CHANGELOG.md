# Changelog

All notable changes to this project will be documented in this file.

## [6.0.1] - 2026-12-20

- Move usage, strategy, reserve and cooldown settings to **ChatGPT Accounts** in `/connect` and `opencode auth login`. Use the native OpenAI picker to switch.
- Remove the TUI companion, RPC, slash commands, toasts and model-facing account tools. This removes four plugin descriptions from OpenCode's developer message.
- Keep OpenCode's original HTTP transport on the first attempt. Preserve compressed bodies, reasoning, tools and affinity headers across same-backend rotation.
- Fix Git installation with the `#main::path:lib` package selector and eliminate runtime imports of optional SDKs.
- Fix manual switching, per-model limits, refresh races, invalid OAuth callbacks, cancellation and session migration. Keep API keys and custom endpoints outside rotation.

## [6.0.0] - 2026-12-20

### Added
- **Official OpenCode "Sign in with ChatGPT" protocol (`chatgpt-token-sharing`)** matching `anomalyco/opencode`'s `packages/core/src/plugin/provider/chatgpt.ts`:
  - `dynamic_agent_client` per-account client registration with `agent_name_hint: "OpenCode"` and persisted `ext_agent_host_id`
  - Ephemeral loopback server (`127.0.0.1:0/auth/callback`) holding the browser tab open until token exchange & verification complete, with duplicate-callback `409` handling and pasted-redirect fallback
  - Scope validation (`chatgpt.tokens.use.direct`) and resource (`https://api.openai.com/v1`)
  - Real RS256 JWKS ID-token verification via `jose`
  - Token revocation on removal (`5s` timeout) and expired-client reconnect (`savedClientId` + `login_hint`)
- **OpenCode V2 native support (`@opencode/plugin` v2.6+)** with dual export (`./server`, `./tui`, `./rpc`) while retaining V1 `server()` compatibility.
- **Default `fill-first` selection strategy with 3% quota reserve**:
  - Drains partially used accounts first while preserving session prompt-cache affinity
  - Switches proactively when remaining quota reaches `≤ 3%` (configurable 0–50%)
  - Emergency Tier-B fallback to reserve band only when all other accounts are unavailable
- **Caching, persistence & quota telemetry**:
  - Bounded LRU + TTL + SWR `TtlCache` with single-flight deduplication
  - Cross-process file locking (`withFileLock`), atomic `0o600` writes, and merge-on-write
  - Zero-latency passive SSE/JSON usage metering (`input_tokens`, `cached_tokens`, `output_tokens`, `reasoning_tokens`)
  - Standard OpenAI `x-ratelimit-*-tokens`/`requests` + Codex `x-codex-*` header parsing and duration parsing
  - Adaptive 5h quota calibration for opaque token-sharing accounts after `subscription_sharing_usage_limit_exceeded`
  - Circuit-broken legacy usage probing (never spams blocked endpoints on token-sharing tokens)
- **Polished UX**:
  - `/chatgpt-status` (with `/codex-status` alias), `/chatgpt-switch`, and `/chatgpt-strategy` commands and tools
  - Interactive TUI dialogs and debounced live toast notifications via OpenCode V2 RPC

### Removed
- Removed prompt-rewriting / Codex CLI instruction injection (`lib/prompts/*`, `lib/request/request-transformer.ts`, `lib/request/response-handler.ts`, `lib/request/helpers/*`) to guarantee zero coding-quality degradation.
- Removed silent `MODEL_FALLBACKS` model downgrading.
- Removed `@openauthjs/openauth` and `hono` runtime dependencies in favor of native WebCrypto + `node:http`.
- Removed hardcoded `provider.openai.models` injection from the installer script.
