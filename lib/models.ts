/**
 * Cached per-account model inventory lookup for Sign in with ChatGPT (`api.openai.com/v1/models`).
 * Non-blocking and strictly read-only — never alters or downgrades requested models.
 */

import { CHATGPT_API_BASE_URL, LEGACY_CODEX_BASE_URL } from "./constants.js";
import { TtlCache } from "./cache/ttl-cache.js";
import type { AuthMode } from "./types.js";

export interface ModelInfo {
  slug: string;
  display_name?: string;
  visibility?: string;
  supported_in_api?: boolean;
  service_tiers?: Array<{ id: string }>;
}

const modelCache = new TtlCache<string, ModelInfo[]>({
  maxEntries: 50,
  ttlMs: 10 * 60 * 1000,
  staleWhileRevalidateMs: 30 * 60 * 1000,
});

export async function fetchAvailableModels(
  accountKey: string,
  accessToken: string,
  options: { authMode?: AuthMode; accountId?: string; forceRefresh?: boolean } = {},
): Promise<ModelInfo[]> {
  if (!accessToken) return [];
  const authMode = options.authMode ?? "chatgpt-token-sharing";

  return modelCache.getOrLoad(
    accountKey,
    async () => {
      const url =
        authMode === "codex-legacy"
          ? `${LEGACY_CODEX_BASE_URL}/models`
          : `${CHATGPT_API_BASE_URL}/models`;

      const headers: Record<string, string> = {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      };
      if (authMode === "codex-legacy" && options.accountId) {
        headers["chatgpt-account-id"] = options.accountId;
      }

      const response = await fetch(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        throw new Error(`Model list fetch failed: ${response.status}`);
      }
      const data = (await response.json()) as {
        models?: ModelInfo[];
        data?: Array<{ id: string }>;
      };
      if (Array.isArray(data.models)) {
        return data.models.filter((m) => m.visibility !== "hide");
      }
      if (Array.isArray(data.data)) {
        return data.data.map((m) => ({
          slug: m.id,
          visibility: "list",
          supported_in_api: true,
        }));
      }
      return [];
    },
    { forceRefresh: options.forceRefresh },
  ).catch(() => []);
}

export function clearModelsCache(): void {
  modelCache.clear();
}
