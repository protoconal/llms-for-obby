const { ItemView } = require("obsidian");
const { mount, unmount } = require("svelte");
const { ChatSessionManager } = require("./chat-session-manager");
const { ChatSession } = require("./chat-session");
const { recommendModel } = require("./model-recommendation");
const ChatManagerPanel = require("./ChatManagerPanel.svelte").default;
const ChatSessionsPanel = require("./ChatSessionsPanel.svelte").default;

const CHAT_SESSIONS_VIEW_TYPE = "llms-chat-sessions";

function getChatManager(plugin, models) {
  return plugin.chatManager || (plugin.chatManager = new ChatSessionManager(
    plugin.app.vault, plugin.manifest && plugin.manifest.id,
    id => new ChatSession(plugin, models, id)
  ));
}

class ChatView extends ItemView {
  constructor(leaf, plugin, models) {
    super(leaf);
    this.plugin = plugin;
    this.manager = getChatManager(plugin, models);
  }
  get session() { return this.manager.current || this.manager.getSession("default"); }
  getViewType() { return "llms-chat"; }
  getDisplayText() { return "LLM Chat"; }
  getIcon() { return "messages-square"; }
  async onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass("llms-chat-root");
    await this.manager.ready;
    this.component = mount(ChatManagerPanel, { target: this.contentEl, props: { manager: this.manager, app: this.plugin.app, owner: this, recommendModel } });
  }
  async onClose() {
    if (this.component) { unmount(this.component); this.component = null; }
  }
}

class ChatSessionsView extends ItemView {
  constructor(leaf, plugin, models) {
    super(leaf);
    this.plugin = plugin;
    this.manager = getChatManager(plugin, models);
  }
  getViewType() { return CHAT_SESSIONS_VIEW_TYPE; }
  getDisplayText() { return "Chat sessions"; }
  getIcon() { return "messages-square"; }
  async onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass("llms-chat-root");
    await this.manager.ready;
    this.component = mount(ChatSessionsPanel, {
      target: this.contentEl,
      props: { manager: this.manager, openChat: () => this.plugin.openChat() }
    });
  }
  async onClose() {
    if (this.component) { unmount(this.component); this.component = null; }
  }
}

module.exports = { ChatView, ChatSessionsView, CHAT_SESSIONS_VIEW_TYPE };
