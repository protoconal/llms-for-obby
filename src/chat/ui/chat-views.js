const { ItemView } = require("obsidian");
const { mount, unmount } = require("svelte");
const { ChatSessionManager } = require("../session/chat-session-manager");
const { ChatSession } = require("../session/chat-session");
const ChatManagerPanel = require("./ChatManagerPanel.svelte").default;
const ChatSessionsPanel = require("./ChatSessionsPanel.svelte").default;
const SkillsPanel = require("./SkillsPanel.svelte").default;
const { saveSkill, deleteSkill } = require("../../vault/skills");

const CHAT_VIEW_TYPE = "llms-chat";
const CHAT_SESSIONS_VIEW_TYPE = "llms-chat-sessions";
const SKILLS_VIEW_TYPE = "llms-skills";

function getChatManager(plugin, models) {
  return plugin.chatManager || (plugin.chatManager = new ChatSessionManager(
    plugin.app.vault, plugin.manifest.id,
    id => new ChatSession(plugin, models, id)
  ));
}

class PanelView extends ItemView {
  constructor(leaf, plugin, models) {
    super(leaf);
    this.plugin = plugin;
    this.manager = getChatManager(plugin, models);
  }
  get session() { return this.manager.current || this.manager.getSession("default"); }
  prepare() {
    this.contentEl.empty();
    this.contentEl.addClass("llms-chat-root");
  }
  async onClose() {
    if (this.component) { unmount(this.component); this.component = null; }
  }
}

class ChatView extends PanelView {
  getViewType() { return CHAT_VIEW_TYPE; }
  getDisplayText() { return "LLM Chat"; }
  getIcon() { return "messages-square"; }
  // Keeps the chat usable in a narrow sidebar. The classes are set here rather than selected with CSS :has(), whose
  // broad selector invalidation is costly on every workspace change.
  markContainers(on) {
    for (const [selector, name] of [[".workspace-tabs", "llms-chat-tabs"],
      [".workspace-split.mod-left-split, .workspace-split.mod-right-split", "llms-chat-split"]]) {
      this.containerEl?.closest?.(selector)?.classList.toggle(name, on);
    }
  }
  async onOpen() {
    this.prepare();
    this.markContainers(true);
    await this.manager.ready;
    this.component = mount(ChatManagerPanel, { target: this.contentEl, props: { manager: this.manager, app: this.plugin.app, owner: this } });
  }
  async onClose() {
    this.markContainers(false);
    await super.onClose();
  }
}

class ChatSessionsView extends PanelView {
  getViewType() { return CHAT_SESSIONS_VIEW_TYPE; }
  getDisplayText() { return "Chat sessions"; }
  getIcon() { return "messages-square"; }
  async onOpen() {
    this.prepare();
    await this.manager.ready;
    this.component = mount(ChatSessionsPanel, {
      target: this.contentEl,
      props: { manager: this.manager, openChat: () => this.plugin.openChat() }
    });
  }
}

class SkillsView extends PanelView {
  getViewType() { return SKILLS_VIEW_TYPE; }
  getDisplayText() { return "Skills"; }
  getIcon() { return "sparkles"; }
  async onOpen() {
    this.prepare();
    const pluginDir = this.plugin.skillsDir();
    this.component = mount(SkillsPanel, {
      target: this.contentEl,
      props: {
        pluginDir,
        loadSkills: () => this.plugin.skills(),
        saveSkill: async spec => {
          const saved = await saveSkill(this.plugin.app.vault, pluginDir, spec);
          await this.plugin.refreshSkills();
          return saved;
        },
        deleteSkill: async skill => {
          await deleteSkill(this.plugin.app.vault, skill);
          await this.plugin.refreshSkills();
        },
        useSkillInChat: async skill => {
          await this.manager.ready;
          await this.plugin.refreshSkills();
          const current = this.session;
          current.setSkill(skill.id);
          await this.plugin.openChat();
        },
        openSkillFile: async skill => {
          const file = skill?.path ? this.plugin.app.vault.getAbstractFileByPath(skill.path) : null;
          if (!file) throw new Error(`Skill file not found: ${skill?.path || ""}`);
          await this.plugin.app.workspace.getLeaf(false).openFile(file);
        }
      }
    });
  }
}

module.exports = { ChatView, ChatSessionsView, SkillsView, CHAT_VIEW_TYPE, CHAT_SESSIONS_VIEW_TYPE, SKILLS_VIEW_TYPE };
