const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");

test("built plugin bundle loads and constructs with the Obsidian mock", () => {
  const obsidian = createObsidianMock({
    Platform: { isDesktopApp: true },
    requestUrl: async () => ({ status: 200, json: {} })
  });
  const LLMPlugin = requireWithMocks("main.js", { obsidian });
  const plugin = new LLMPlugin();
  assert.equal(plugin.constructor.name, "LLMPlugin");
});
