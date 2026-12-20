/**
 * Self-contained HTML pages returned to the browser during the loopback OAuth callback.
 * Supports light/dark color schemes and escapes all dynamic values safely.
 */

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

interface PageOptions {
  title: string;
  heading: string;
  message: string;
  badge: string;
  accent: string;
  autoClose?: boolean;
}

function renderBasePage(opts: PageOptions): string {
  const autoCloseScript = opts.autoClose
    ? `<script>setTimeout(function(){try{window.close();}catch(e){}},1200);</script>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(opts.title)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --card: #ffffff;
      --fg: #111827;
      --muted: #6b7280;
      --border: #e5e7eb;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f1115;
        --card: #171a21;
        --fg: #f3f4f6;
        --muted: #9ca3af;
        --border: #2a2f3a;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      background: var(--bg);
      color: var(--fg);
      font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    .card {
      width: 100%;
      max-width: 440px;
      padding: 32px;
      border-radius: 14px;
      background: var(--card);
      border: 1px solid var(--border);
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.08);
      text-align: center;
    }
    .badge {
      width: 52px;
      height: 52px;
      margin: 0 auto 18px;
      border-radius: 999px;
      display: grid;
      place-items: center;
      font-size: 24px;
      font-weight: 700;
      color: ${opts.accent};
      border: 2px solid ${opts.accent};
    }
    h1 {
      margin: 0 0 10px;
      font-size: 22px;
      font-weight: 650;
      letter-spacing: -0.02em;
    }
    p {
      margin: 0;
      font-size: 14px;
      line-height: 1.55;
      color: var(--muted);
    }
    .footer {
      margin-top: 22px;
      padding-top: 16px;
      border-top: 1px solid var(--border);
      font-size: 12px;
      color: var(--muted);
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge" aria-hidden="true">${escapeHtml(opts.badge)}</div>
    <h1>${escapeHtml(opts.heading)}</h1>
    <p>${escapeHtml(opts.message)}</p>
    <div class="footer">OpenCode &middot; Multi-Account ChatGPT Sign-In</div>
  </main>
  ${autoCloseScript}
</body>
</html>`;
}

export function renderOAuthSuccessPage(provider = "ChatGPT", email?: string): string {
  const detail = email
    ? `Connected ${email}. You can return to OpenCode and close this tab.`
    : `Your ${provider} account is now connected. You can return to OpenCode and close this tab.`;
  return renderBasePage({
    title: `${provider} Connected`,
    heading: `${provider} connected`,
    message: detail,
    badge: "✓",
    accent: "#16a34a",
    autoClose: true,
  });
}

export function renderOAuthCancelledPage(provider = "ChatGPT"): string {
  return renderBasePage({
    title: `${provider} Sign-In Cancelled`,
    heading: "Sign-in cancelled",
    message: `No changes were made to your ${provider} accounts. You can close this window and try again anytime.`,
    badge: "–",
    accent: "#6b7280",
  });
}

export function renderOAuthErrorPage(errorMessage: string, provider = "ChatGPT"): string {
  return renderBasePage({
    title: `${provider} Sign-In Failed`,
    heading: "Sign-in failed",
    message: errorMessage || `Unable to complete ${provider} sign-in. Please return to OpenCode and try again.`,
    badge: "!",
    accent: "#dc2626",
  });
}
