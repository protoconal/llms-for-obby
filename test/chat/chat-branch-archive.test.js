const test = require("node:test");
const assert = require("node:assert/strict");
const { waitForQueue, response, mockVault, LLMPlugin, h } = require("../../test-support/plugin-harness");

test("saving and continuing a branch creates its own archive without changing the original", async () => {
  const plugin = new LLMPlugin();
  let factory;
  plugin.loadData = async () => ({ useRetrieval: false });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = plugin.addRibbonIcon = plugin.addCommand = () => {};
  plugin.app = { vault: mockVault() };
  await plugin.onload();
  const manager = factory({}).manager;
  await manager.ready;
  const source = manager.current;
  await source.ready;
  source.setContext("none");
  h.respond = () => response({ message: { content: "reply" } });
  await source.send("first");
  await waitForQueue(source);
  const original = source.archive.file;
  const originalContent = original.content;

  await manager.branch("default", source.messages.at(-1).turnId);
  const branch = manager.current;
  await branch.save();
  assert.notEqual(branch.archive.file.path, original.path);
  branch.setContext("none");
  await branch.send("alternate");
  await waitForQueue(branch);
  assert.equal(original.content, originalContent);
  assert.equal(JSON.parse(branch.archive.file.content).messages.length, 4);
});
