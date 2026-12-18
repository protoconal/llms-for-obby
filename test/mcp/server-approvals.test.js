const test = require("node:test");
const assert = require("node:assert/strict");
const { requireWithMocks } = require("../../test-support/obsidian-mock");

class Element {
  setText() {}
  createEl() { return new Element(); }
  empty() {}
}
class Modal {
  constructor() {
    Modal.instances.push(this);
    this.contentEl = new Element();
    this.titleEl = new Element();
  }
  open() { this.onOpen(); }
  close() { this.onClose(); }
}
Modal.instances = [];
class Setting {
  addButton(callback) {
    callback({ setButtonText() { return this; }, setCta() { return this; }, onClick() { return this; } });
    return this;
  }
}
class Notice {}
const { ServerApprovals } = requireWithMocks("src/mcp/server-approvals", {
  obsidian: { Modal, Setting, Notice }
});

test("local MCP approvals deny closed dialogs and approve only the selected request", async () => {
  const approvals = new ServerApprovals({});
  const first = approvals.approveCall({ toolName: "vault_read_file", args: { path: "note.md" } });
  const second = approvals.approveCall({ toolName: "vault_filenames_search", args: { query: "note" } });
  const [firstModal, secondModal] = Modal.instances.slice(-2);
  firstModal.close();
  secondModal.decide(true);
  assert.equal(await first, false);
  assert.equal(await second, true);

  const disclosure = approvals.approveDisclosure({ toolName: "vault_read_file", rules: [] });
  approvals.close();
  assert.equal(await disclosure, false);
  assert.equal(await approvals.approveCall({ toolName: "vault_read_file", args: {} }), false);
});

test("local MCP approval rejects oversized arguments without displaying them", async () => {
  const approvals = new ServerApprovals({});
  const count = Modal.instances.length;
  assert.equal(await approvals.approveCall({ toolName: "vault_read_file", args: { path: "x".repeat(9000) } }), false);
  assert.equal(Modal.instances.length, count);
  approvals.close();
});
