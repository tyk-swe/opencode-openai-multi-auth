import { PLUGIN_ID } from "./constants.js";
import { OpenAIAuthPlugin } from "./plugin-v1.js";
import { setupV2 } from "./plugin-v2.js";

// The two plugin SDKs are optional peers. A host only needs its own SDK.
export { OpenAIAuthPlugin };
export default { id: PLUGIN_ID, setup: setupV2, server: OpenAIAuthPlugin };
