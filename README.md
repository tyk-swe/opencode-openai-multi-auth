# opencode-openai-multi-auth (v6)

**Multi-account "Sign in with ChatGPT" plugin for OpenCode V2 (with V1 compatibility).**

Updated to OpenCode's latest official **Sign in with ChatGPT** (`chatgpt-token-sharing` / `dynamic_agent_client` / `https://api.openai.com/v1`) flow, defaulting to **Fill-First leaving a 3% quota reserve**, with **zero coding-quality degradation**.

> Forked from [`dkraemerwork/opencode-openai-multi-auth`](https://github.com/dkraemerwork/opencode-openai-multi-auth) and modernized for OpenCode V2 (`@opencode/plugin` v2.6+).

---

## Why This Fork?

- **Latest ChatGPT Sign-In harness protocol** — matches OpenCode's official `packages/core/src/plugin/provider/chatgpt.ts`:
  - Dynamic per-account client registration (`dynamic_agent_client` + `agent_name_hint: "OpenCode"`)
  - Ephemeral loopback callback (`127.0.0.1:0/auth/callback`) with pasted-redirect fallback
  - Direct token-sharing scope (`chatgpt.tokens.use.direct`) and resource (`https://api.openai.com/v1`)
  - Real RS256 JWKS ID-token verification (`jose`)
  - Token revocation on removal and clean expired-client reconnect (`savedClientId` + `login_hint`)
- **Zero coding-quality degradation** — behaves like standard OpenCode Sign in with ChatGPT, just multi-account:
  - **No** system prompt rewriting or Codex CLI instruction injection
  - **No** tool definition mangling
  - **No** silent model downgrades
  - **No** decompressing or altering `Content-Encoding: zstd` request bodies
  - Preserves exact OpenCode session affinity headers (`session-id`, `thread-id`, `x-client-request-id`) for high prompt-cache hit rates
  - Automatically passes API key / env-var OpenAI connections through untouched
- **Fill-First (3% reserve) default** — drains one account down to 3% remaining quota while keeping session prompt-cache affinity warm, then smoothly switches to the next healthy account (keeping the final 3% as an emergency Tier-B reserve band when all other accounts are exhausted).
- **Robust caching & reliability**:
  - Bounded LRU + TTL + SWR cache with single-flight deduplication
  - Cross-process file lock + atomic `0o600` persistence with merge-on-write
  - Passive zero-latency SSE/JSON token usage & prompt-cache hit ratio metering
  - Adaptive 5h quota calibration for opaque token-sharing accounts when limits are hit
  - Circuit-broken legacy usage probing (never spams `wham/usage` on `chatgpt-token-sharing` tokens)
  - Per-account unsupported-model TTL caching and transparent multi-account failover
- **Polished UX (Server + TUI)**:
  - `/chatgpt-status` (alias: `/codex-status`) — crisp Unicode quota bars, reserve/cooldown/reauth badges, 5h/7d cache hit ratios
  - `/chatgpt-switch` — interactive account picker & cooldown reset
  - `/chatgpt-strategy` — switch between `fill-first`, `sticky`, `hybrid`, `round-robin` and customize reserve %
  - Debounced live toast notifications via OpenCode V2 RPC events

---

## Install (OpenCode V2)

Add the plugin via OpenCode CLI:

```bash
opencode plugin add github:tyk-swe/opencode-openai-multi-auth
```

Or add it to `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:tyk-swe/opencode-openai-multi-auth",
      "options": {
        "strategy": "fill-first",
        "reserveQuotaPercent": 3
      }
    }
  ]
}
```

Or run the included installer (never writes hardcoded model overrides):

```bash
node scripts/install-opencode-codex-auth.js
# Options: --strategy fill-first --reserve 3 --v1 --dry-run --uninstall --all
```

---

## Adding Multiple Accounts

OpenCode V2 manages each Sign in with ChatGPT credential natively:

1. Run `/connect` → **OpenAI** → **Sign in with ChatGPT** (Account 1)
2. Run `/connect` → **OpenAI** → **Sign in with ChatGPT** again (Account 2)
3. Repeat for as many accounts as you want — each account gets its own `dynamic_agent_client` registration and is automatically synced into the rotation pool.

---

## Commands & Tools

| Command | Alias / Tool | Description |
|---------|--------------|-------------|
| `/chatgpt-status` | `/codex-status` | Show connected accounts, state badges, quota bars, and cache hit ratios |
| `/chatgpt-switch` | `chatgpt-switch` | Switch active account interactively (or pass number, email, `reset`) |
| `/chatgpt-strategy` | `chatgpt-strategy` | View/change strategy (`fill-first`, `sticky`, `hybrid`, `round-robin`) and reserve % |

Example `/chatgpt-status` output:

```text
ChatGPT Multi-Account Pool
Strategy: fill-first · 3% reserve
Pool: 2/3 ready · 1 reserve · 78% cache hit (7d)

1. ● ACTIVE  alice@example.com
   Sign in with ChatGPT · OpenCode
   Quota  ███████████████░░░ 82% left · resets 14:30
   Usage  24 reqs (5h) · 81% cache hit (720.0k/890.0k in) · 42.3k out · 2 sessions

2. ○ READY   bob@example.com
   Sign in with ChatGPT · OpenCode
   Quota  ██████████████████ 100% left
   Usage  0 reqs (5h)

3. ◐ RESERVE (≤3%)  carol@example.com
   Sign in with ChatGPT · OpenCode
   Quota  █░░░░░░░░░░░░░░░░░ 3% left · resets 16:00
   Usage  61 reqs (5h) · 74% cache hit (1.4M/1.9M in) · 98.1k out

Commands: /connect · /chatgpt-switch · /chatgpt-strategy
```

---

## Account Selection Strategies

| Strategy | Behavior |
|----------|----------|
| **`fill-first`** (default) | Stays on session-bound/active account until remaining quota hits `≤ reserveQuotaPercent` (default **3%**). Drains partially used accounts first before touching fresh accounts. Only uses the final 1–3% reserve band if no other healthy account is available. |
| `sticky` | Sticks to the active account until rate-limited or ≤ reserve%. |
| `hybrid` | Sticky within a session, rotates across new sessions. |
| `round-robin` | Rotates evenly across healthy accounts per request. |

---

## Configuration Precedence

1. **Environment variables**:
   - `OPENCODE_OPENAI_STRATEGY` (`fill-first` | `sticky` | `round-robin` | `hybrid`)
   - `OPENCODE_OPENAI_RESERVE_PERCENT` (`0`–`50`, default `3`)
   - `OPENCODE_OPENAI_QUIET` (`1` / `true` to silence toasts)
   - `OPENCODE_OPENAI_DEBUG` (`1` / `true` for verbose logs)
   - `OPENCODE_OPENAI_PID_OFFSET` (`1` / `true` to spread initial account per PID)
   - `OPENCODE_OPENAI_CONFIG` (custom JSON config path)
2. **OpenCode V2 plugin options** (`options` object in `opencode.jsonc`)
3. **Config file** (`~/.config/opencode/openai-multi-auth.json`)
4. **Defaults**: `strategy: "fill-first"`, `reserveQuotaPercent: 3`

---

## OpenCode V1 Compatibility

The package ships a dual default export (`setup` for V2, `server` for V1 `>=1.18.29`). V1 users also benefit from the updated `chatgpt-token-sharing` OAuth flow, `fill-first` (3% reserve), and zero-degradation forwarding.

---

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

## License

MIT — originally created by `@zenysTx` / `dkraemerwork`, modernized for OpenCode V2 by `@tyk-swe`.
