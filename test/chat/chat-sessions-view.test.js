const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");

const Plugin = requireWithMocks("main.js", { obsidian: createObsidianMock() });

test("chat and sessions views share a manager and the sessions pane is reused", async () => {
  const plugin = new Plugin();
  const factories = new Map();
  const files = new Map();
  const leaves = new Map();
  const revealed = [];
  let created = 0;
  plugin.loadData = async () => ({});
  plugin.registerView = (type, factory) => factories.set(type, factory);
  plugin.addSettingTab = plugin.addRibbonIcon = plugin.addCommand = () => {};
  plugin.app = {
    vault: {
      configDir: ".obsidian",
      adapter: {
        exists: async path => files.has(path),
        read: async path => files.get(path),
        write: async (path, data) => files.set(path, data)
      }
    },
    workspace: {
      getLeavesOfType: type => leaves.has(type) ? [leaves.get(type)] : [],
      getRightLeaf: () => {
        created++;
        const leaf = { setViewState: async ({ type }) => { leaves.set(type, leaf); } };
        return leaf;
      },
      revealLeaf: leaf => revealed.push(leaf)
    }
  };
  await plugin.onload();
  const chat = factories.get("llms-chat")({});
  const sessions = factories.get("llms-chat-sessions")({});
  assert.equal(chat.manager, sessions.manager);
  await sessions.manager.ready;
  await sessions.manager.create();
  assert.equal(chat.manager.currentId, sessions.manager.currentId);

  await plugin.openChatSessions();
  await plugin.openChatSessions();
  assert.equal(created, 1);
  assert.equal(revealed.length, 2);
  assert.equal(revealed[0], revealed[1]);
  assert.equal(revealed[1], leaves.get("llms-chat-sessions"));

  const skillsView = factories.get("llms-skills")({});
  assert.equal(skillsView.getViewType(), "llms-skills");
  assert.equal(skillsView.getDisplayText(), "Skills");
  await plugin.openSkills();
  assert.equal(revealed.at(-1), leaves.get("llms-skills"));
});
