# ChatGPT multi-account sign-in for OpenCode

Rotate between ChatGPT accounts using OpenCode's built-in **Sign in with ChatGPT** flow. OpenCode V2 owns the credentials and sends the original request. Account controls live in the connection UI. The plugin registers no model tools, slash commands, TUI plugin, or prompt hooks.

## Install on OpenCode V2

Use OpenCode 2.6.5 or a compatible newer V2 release.

```sh
opencode plugin add 'github:tyk-swe/opencode-openai-multi-auth#main::path:lib'
```

The `::path:lib` suffix selects the runnable package. The repository root contains development scripts that the bundled OpenCode installer cannot run. To pin this release, use `#v6.0.1::path:lib` in place of `#main::path:lib`.

**Upgrading from v6.0.0** — replace the old entry in your existing `plugins` array. Keep only one copy of the plugin. Remove any separate entry for the old TUI companion from `cli.json`. Restart OpenCode. Existing native OpenAI sign-ins stay in OpenCode.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["github:tyk-swe/opencode-openai-multi-auth#main::path:lib"]
}
```

From a checkout you can also run `node scripts/install-opencode-codex-auth.js` after `npm ci`. Use `--dry-run` to preview the change. The installer leaves model settings alone.

## Sign in and manage accounts

| Task | From OpenCode | From a terminal |
| --- | --- | --- |
| Add each account | `/connect` → **OpenAI** → **Sign in with ChatGPT** | `opencode auth login openai --method chatgpt-token-sharing` |
| Choose an account | `/connect` → **OpenAI** → select the account | `opencode auth switch openai` |
| See usage and change rotation | `/connect` → **ChatGPT Accounts** | `opencode auth login chatgpt-accounts` |
| Disconnect an account | `/connect` → **OpenAI** → remove the account | `opencode auth logout openai` |

When OpenCode shows a list of saved entries, choose **Add account** to open a new sign-in or the rotation form.

**Viewing stats** — the first screen in ChatGPT Accounts shows readiness, the active account, quota and resets, usage, cache hits, and session counts. Press Esc to close without saving. The terminal command is convenient for large pools.

**Changing rotation** — enter the reserve percentage, choose a strategy, then save with existing cooldowns or clear cooldowns for one or all accounts. OpenCode saves each submission as a separate, reusable external connection under **ChatGPT Accounts**. These profiles contain settings and optional account IDs only. Select, rename or delete them in the native connection picker. A reset is applied once. Actual provider limits still apply.

OpenCode's selected OpenAI account is the starting preference. A manual change replaces older session bindings. Automatic failover changes the account serving requests without changing OpenCode's saved default. API key, environment, custom URL and other providers' requests stay with OpenCode.

## Rotation

| Strategy | Behavior |
| --- | --- |
| `fill-first` (default) | Keep the session or active account above the reserve. Prefer partially used accounts when choosing a replacement. |
| `sticky` | Prefer the bound or active account, then the first eligible account. |
| `hybrid` | Rotate between new sessions and keep each session on its assigned account. |
| `round-robin` | Advance on every request. |

The default reserve is **3%**. If every healthy account is in the reserve band, the one with the most remaining quota can serve the request. Exhausted accounts wait for reset. Percentages depend on available headers. An unknown quota cannot guarantee a proactive switch at exactly 3%. Estimates based on earlier usage are marked `~est`.

OpenCode V2's original request body, model, reasoning settings, instructions, tools and session headers are preserved. On an eligible HTTP error the plugin can replay the original bytes with another matching credential. Direct ChatGPT sign-ins and legacy Codex credentials rotate separately. Network transport failures on the initial request stay with OpenCode. A stream that has already begun is never replayed. Different accounts can have different model access, limits and cache state.

## Configuration

Precedence runs from environment variables to OpenCode plugin options, the active rotation profile, `~/.config/opencode/openai-multi-auth.json`, then defaults. Leave explicit strategy and reserve overrides unset to control them through the UI.

| Environment variable | Option | Values |
| --- | --- | --- |
| `OPENCODE_OPENAI_STRATEGY` | `strategy` | A strategy from the table |
| `OPENCODE_OPENAI_RESERVE_PERCENT` | `reserveQuotaPercent` | 0–50 |
| `OPENCODE_OPENAI_PID_OFFSET` | `pidOffset` | `1` or `true` to spread starting accounts across processes |
| `OPENCODE_OPENAI_CONFIG` | | Custom settings file path |

## OpenCode V1

The root package exports `server()` and `OpenAIAuthPlugin` for V1. Use the installer with `--v1`. Under OpenAI login, select **Add Another ChatGPT Account** or **Use a saved ChatGPT account** to view usage and choose settings. V1 uses a local credential file at `~/.config/opencode/openai-accounts.json`. V2 uses native credentials only. Sign in through OpenCode V2 to make a V1 account available there.

## Development

```sh
npm ci
npm run typecheck
npm run build
npm test
```

The [test notes](test/README.md) describe how to verify a release. This fork distributes through GitHub. The unscoped npm package is maintained separately.

## License

MIT. Originally created by @zenysTx and dkraemerwork, modernized by tyk-swe.
