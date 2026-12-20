#!/usr/bin/env node

/**
 * Installer for opencode-openai-multi-auth v6.
 *
 * OpenCode V2 (default):
 *   - Updates `plugins` array in `~/.config/opencode/opencode.jsonc` (or `.json`)
 *   - NEVER injects hardcoded `provider.openai.models` overrides so OpenCode's
 *     official live ChatGPT model catalog, context caps, and coding quality stay intact.
 *
 * Legacy OpenCode V1 (`--v1`):
 *   - Updates `plugin` array in `~/.config/opencode/opencode.jsonc` (or `.json`)
 */

import { existsSync } from "node:fs";
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { parse, modify, applyEdits, printParseErrorCode } from "jsonc-parser";

const PLUGIN_NAME = "opencode-openai-multi-auth";
const DEFAULT_SPEC = "github:tyk-swe/opencode-openai-multi-auth#main::path:lib";
const VALID_STRATEGIES = new Set(["fill-first", "sticky", "round-robin", "hybrid"]);

function parseArgs(argv) {
  let useV1 = false;
  let uninstall = false;
  let uninstallAll = false;
  let dryRun = false;
  let skipCacheClear = false;
  let help = false;
  let strategy = undefined;
  let reserve = undefined;
  let targetSpec = DEFAULT_SPEC;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--v1" || arg === "--legacy") useV1 = true;
    else if (arg === "--uninstall") uninstall = true;
    else if (arg === "--all") {
      uninstall = true;
      uninstallAll = true;
    } else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--no-cache-clear") skipCacheClear = true;
    else if (arg === "--strategy" && argv[i + 1]) {
      strategy = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith("--strategy=")) {
      strategy = arg.slice("--strategy=".length).trim().toLowerCase();
    } else if (arg === "--reserve" && argv[i + 1]) {
      reserve = Number(argv[++i]);
    } else if (arg.startsWith("--reserve=")) {
      reserve = Number(arg.slice("--reserve=".length));
    } else if (arg === "--package" && argv[i + 1]) {
      targetSpec = argv[++i].trim();
    } else if (arg.startsWith("--package=")) {
      targetSpec = arg.slice("--package=".length).trim();
    }
  }

  return {
    useV1,
    uninstall,
    uninstallAll,
    dryRun,
    skipCacheClear,
    help,
    strategy,
    reserve,
    targetSpec,
  };
}

const opts = parseArgs(process.argv.slice(2));

if (opts.help) {
  console.log(
    `Usage: ${PLUGIN_NAME} [options]\n\n` +
      "Default behavior (OpenCode V2):\n" +
      "  - Adds plugin entry to `plugins` array in ~/.config/opencode/opencode.jsonc (or .json)\n" +
      "  - Keeps OpenCode's official ChatGPT model catalog untouched (no model overrides)\n" +
      "  - Defaults to fill-first strategy with 3% quota reserve\n\n" +
      "Options:\n" +
      "  --strategy <name>   fill-first (default), sticky, round-robin, hybrid\n" +
      "  --reserve <percent> Quota % to leave before switching (default 3, 0-50)\n" +
      "  --package <spec>    Plugin package/git spec (default github:tyk-swe/opencode-openai-multi-auth#main::path:lib)\n" +
      "  --v1                Write legacy V1 `plugin` array instead of V2 `plugins`\n" +
      "  --uninstall         Remove plugin entry from global OpenCode config\n" +
      "  --all               With --uninstall, also remove saved accounts, bindings, and cache\n" +
      "  --dry-run           Show planned changes without writing files\n" +
      "  --no-cache-clear    Skip clearing OpenCode plugin cache\n",
  );
  process.exit(0);
}

if (opts.strategy && !VALID_STRATEGIES.has(opts.strategy)) {
  console.error(
    `Invalid strategy "${opts.strategy}". Expected one of: fill-first, sticky, round-robin, hybrid.`,
  );
  process.exit(1);
}

if (opts.reserve !== undefined && (!Number.isFinite(opts.reserve) || opts.reserve < 0 || opts.reserve > 50)) {
  console.error(`Invalid --reserve value "${opts.reserve}". Expected a number between 0 and 50.`);
  process.exit(1);
}

const configDir = process.env.OPENCODE_CONFIG_DIR || join(homedir(), ".config", "opencode");
const configPathJsonc = join(configDir, "opencode.jsonc");
const configPathJson = join(configDir, "opencode.json");
const cacheDir = join(homedir(), ".cache", "opencode");

function isOurEntry(entry) {
  if (typeof entry === "string") {
    return (
      entry === PLUGIN_NAME ||
      entry.startsWith(`${PLUGIN_NAME}@`) ||
      entry.includes(PLUGIN_NAME)
    );
  }
  if (entry && typeof entry === "object" && typeof entry.package === "string") {
    return (
      entry.package === PLUGIN_NAME ||
      entry.package.startsWith(`${PLUGIN_NAME}@`) ||
      entry.package.includes(PLUGIN_NAME)
    );
  }
  return false;
}

function buildPluginEntry() {
  const options = {};
  if (opts.strategy) options.strategy = opts.strategy;
  if (opts.reserve !== undefined) options.reserveQuotaPercent = opts.reserve;

  if (!opts.useV1 && Object.keys(options).length > 0) {
    return { package: opts.targetSpec, options };
  }
  return opts.targetSpec;
}

function updateJsoncField(text, path, value) {
  const edits = modify(text, path, value, {
    formattingOptions: { tabSize: 2, insertSpaces: true },
  });
  return applyEdits(text, edits);
}

async function resolveConfigPath() {
  if (existsSync(configPathJsonc)) return configPathJsonc;
  if (existsSync(configPathJson)) return configPathJson;
  return configPathJsonc;
}

async function main() {
  const configPath = await resolveConfigPath();
  let text = "{}";

  if (existsSync(configPath)) {
    text = await readFile(configPath, "utf8");
  }

  const errors = [];
  const parsed = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0 && existsSync(configPath)) {
    const first = errors[0];
    console.warn(
      `Warning: parse issue in ${configPath} (${printParseErrorCode(first.error)}). Proceeding cautiously.`,
    );
  }

  const root = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  const listKey = opts.useV1 ? "plugin" : "plugins";
  const existingList = Array.isArray(root[listKey]) ? root[listKey] : [];

  let updatedText = text;
  if (opts.uninstall) {
    const filtered = existingList.filter((entry) => !isOurEntry(entry));
    updatedText = updateJsoncField(updatedText, [listKey], filtered);
    if (opts.dryRun) {
      console.log(`[dry-run] Would remove ${PLUGIN_NAME} from ${listKey} in ${configPath}`);
    } else {
      await mkdir(configDir, { recursive: true });
      await writeFile(configPath, updatedText, "utf8");
      console.log(`Removed ${PLUGIN_NAME} from ${configPath}`);
    }

    if (opts.uninstallAll) {
      const targets = [
        join(configDir, "openai-accounts.json"),
        join(configDir, "openai-multi-auth.json"),
        join(configDir, "openai-multi-auth-session-bindings.json"),
        join(configDir, "chatgpt-agent-host-id.json"),
        join(configDir, "cache", "chatgpt-quota-snapshots.json"),
      ];
      for (const target of targets) {
        if (!existsSync(target)) continue;
        if (opts.dryRun) {
          console.log(`[dry-run] Would remove ${target}`);
        } else {
          await rm(target, { force: true });
          console.log(`Removed ${target}`);
        }
      }
    }
    return;
  }

  // Ensure schema key on brand-new files and NEVER touch provider.openai.models.
  if (!existsSync(configPath) && !root.$schema) {
    updatedText = updateJsoncField(updatedText, ["$schema"], "https://opencode.ai/config.json");
  }

  const nextList = [...existingList.filter((entry) => !isOurEntry(entry)), buildPluginEntry()];
  updatedText = updateJsoncField(updatedText, [listKey], nextList);

  if (opts.dryRun) {
    console.log(`[dry-run] Would write ${configPath}:\n${updatedText}`);
    return;
  }

  await mkdir(configDir, { recursive: true });
  await writeFile(configPath, updatedText, "utf8");
  console.log(`Configured ${PLUGIN_NAME} in ${configPath} (${listKey})`);
  console.log("Model catalog left untouched — OpenCode's native Sign in with ChatGPT defaults are preserved.");

  if (!opts.skipCacheClear && existsSync(join(cacheDir, "node_modules", PLUGIN_NAME))) {
    await rm(join(cacheDir, "node_modules", PLUGIN_NAME), { recursive: true, force: true });
    console.log(`Cleared cached package at ${join(cacheDir, "node_modules", PLUGIN_NAME)}`);
  }

  console.log("\nNext steps:");
  console.log("  1. Restart OpenCode");
  console.log("  2. Run /connect -> OpenAI -> Sign in with ChatGPT for each account");
  console.log(opts.useV1
    ? "  3. Use OpenAI login → Use a saved ChatGPT account for usage and rotation"
    : "  3. Run opencode auth login chatgpt-accounts to inspect your pool or configure rotation");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
