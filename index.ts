/**
 * opencode-openai-multi-auth v6
 *
 * Dual-export entrypoint:
 * - OpenCode V2 (`default.id` + `default.setup`) via `@opencode/plugin`
 * - OpenCode V1 (`default.server` + named `OpenAIAuthPlugin`) via `@opencode-ai/plugin`
 */

import { Plugin as V2Plugin } from "@opencode/plugin";
import { PLUGIN_ID } from "./lib/constants.js";
import { OpenAIAuthPlugin } from "./lib/plugin-v1.js";
import { setupV2 } from "./lib/plugin-v2.js";

export { OpenAIAuthPlugin };

export default {
  ...V2Plugin.define({ id: PLUGIN_ID, setup: setupV2 }),
  server: OpenAIAuthPlugin,
};
