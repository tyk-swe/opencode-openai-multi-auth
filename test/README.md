# Verifying the plugin

Run `npm ci`, `npm run typecheck`, `npm run build` and `npm test` in a clean checkout. The suites use temporary files, mock credentials and local HTTP servers. No personal sign-in is needed.

The native integration tests construct a plugin context without tool, command, prompt, model, RPC or TUI registration APIs. They check the account form, API-key and custom-endpoint pass-through, switching inside one session, headers, and retry bodies. The dispatcher tests cover rate limiting, cancellation, unsupported models, multiple token refreshes and backend isolation. The account tests exercise two independent managers sharing one store.

## Release checks

1. Run `npm pack` and install the resulting archive in an empty directory. Import `opencode-openai-multi-auth/server` with the V1 SDK alone and the V2 SDK alone. Both must work.
2. In an isolated home directory install the Git package with OpenCode using the `::path:lib` selector. Run `opencode auth login chatgpt-accounts` and confirm that cancelling on the first screen creates no connection. Save a profile and verify that it leaves the OpenAI credentials unchanged.
3. Use a local mock transport with synthetic OAuth accounts. Compare OpenCode's primary Responses request with the plugin enabled and disabled, using the same model, prompt, reasoning effort and workspace. Only normalize the session-specific cache key between independent sessions.
4. Return a synthetic HTTP 429 on the first attempt, then a successful event stream with token usage. Compare the raw compressed bytes across attempts and verify that only the account credentials change. Check the streamed reply and account stats.
