const { Modal, Setting, Notice } = require("obsidian");
const { groupMatchesByText } = require("../policy/tool-policy");

const APPROVAL_TIMEOUT_MS = 120000;
const MAX_PENDING_APPROVALS = 16;
const MAX_ARGUMENT_CHARS = 8192;

class ServerApprovalModal extends Modal {
  constructor(app, details, resolve) {
    super(app);
    this.details = details;
    this.resolve = resolve;
  }
  onOpen() {
    const { details, contentEl } = this;
    this.titleEl.setText(details.kind === "call" ? "Approve local MCP tool call?" : "Approve disclosure to local MCP client?");
    contentEl.createEl("p", { text: `Tool: ${details.toolName}` });
    if (details.kind === "call") {
      contentEl.createEl("p", { text: "A local client is requesting this tool. Approval applies to this call only." });
      contentEl.createEl("pre", { cls: "llms-mcp-approval-args", text: details.argumentsText });
    } else {
      contentEl.createEl("p", { text: "Potential personal information was found in the result. Execution approval does not approve disclosure." });
      const list = contentEl.createEl("ul");
      for (const group of groupMatchesByText(details.rules)) {
        const item = list.createEl("li");
        item.createEl("code", { text: group.text });
        item.createEl("div", { text: `Rules: ${group.rules.join(", ")}` });
        for (const context of group.contexts) item.createEl("div", { text: `Context: ${context}` });
      }
      if (details.rules.some(rule => rule.moreMatches)) contentEl.createEl("p", { text: "More matches were found than are shown here." });
    }
    new Setting(contentEl)
      .addButton(button => button.setButtonText("Deny").onClick(() => this.decide(false)))
      .addButton(button => button.setButtonText("Approve once").setCta().onClick(() => this.decide(true)));
  }
  decide(approved) {
    const resolve = this.resolve;
    this.resolve = null;
    this.close();
    if (resolve) resolve(approved === true);
  }
  onClose() {
    this.contentEl.empty();
    if (this.resolve) {
      const resolve = this.resolve;
      this.resolve = null;
      resolve(false);
    }
  }
}

class ServerApprovals {
  constructor(app) {
    this.app = app;
    this.pending = new Set();
    this.closed = false;
  }
  approveCall({ toolName, args }) {
    const argumentsText = JSON.stringify(args, null, 2);
    if (typeof argumentsText !== "string" || argumentsText.length > MAX_ARGUMENT_CHARS) return Promise.resolve(false);
    return this.request({ kind: "call", toolName, argumentsText });
  }
  approveDisclosure({ toolName, rules }) {
    return this.request({ kind: "disclosure", toolName, rules });
  }
  request(details) {
    if (this.closed || this.pending.size >= MAX_PENDING_APPROVALS) return Promise.resolve(false);
    return new Promise(resolve => {
      let timer;
      const modal = new ServerApprovalModal(this.app, details, approved => {
        clearTimeout(timer);
        this.pending.delete(modal);
        resolve(approved);
      });
      this.pending.add(modal);
      timer = setTimeout(() => modal.close(), APPROVAL_TIMEOUT_MS);
      try {
        modal.open();
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(modal);
        console.error("[LLMs for Obsidian] Local MCP approval could not be displayed:", error.message);
        new Notice("Local MCP approval could not be displayed; the request was denied.");
        resolve(false);
      }
    });
  }
  close() {
    this.closed = true;
    for (const modal of this.pending) modal.close();
  }
}

module.exports = { ServerApprovals };
