import { describe, it, expect } from "vitest";
import dualExport, { OpenAIAuthPlugin } from "../index.js";

describe("Dual OpenCode V2 + V1 exports", () => {
  it("exports V2 Plugin definition (id + setup) and V1 server()", () => {
    expect(dualExport.id).toBe("opencode-openai-multi-auth");
    expect(typeof dualExport.setup).toBe("function");
    expect(typeof dualExport.server).toBe("function");
    expect(dualExport.server).toBe(OpenAIAuthPlugin);
  });
});
