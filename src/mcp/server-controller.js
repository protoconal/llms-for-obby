const { ServerApprovals } = require("./server-approvals");
const { localServerTools, localResultFindings } = require("./server-vault");
const { READ_ONLY_TOOL_NAMES } = require("../tools/definitions");

class LocalMcpController {
  constructor(plugin) {
    this.plugin = plugin;
    this.server = null;
    this.approvals = null;
    this.starting = null;
    this.stopping = null;
    this.stopRequested = false;
    this.closed = false;
    this.connection = null;
  }
  state() {
    return this.connection ? { running: true, ...this.connection } : { running: false };
  }
  async start() {
    if (this.closed || this.server || this.starting || this.stopping) throw new Error("Local MCP server cannot start right now.");
    const selected = this.plugin.settings.localMcpTools;
    if (!Array.isArray(selected) || selected.some(name => !READ_ONLY_TOOL_NAMES.includes(name)) ||
        new Set(selected).size !== selected.length) throw new Error("Local MCP tool settings are invalid.");
    if (!selected.length) throw new Error("Select at least one read-only vault tool first.");
    const tools = new Map(localServerTools(this.plugin).map(tool => [tool.definition.function.name, tool]));
    const approvals = new ServerApprovals(this.plugin.app);
    // zod and the MCP server SDK are large, so they load only once the local server is started.
    const { LoopbackMcpServer } = require("./server");
    const server = new LoopbackMcpServer({
      getVault: () => this.plugin.app.vault,
      getSelectedTools: () => this.plugin.settings.localMcpTools,
      requestApproval: details => approvals.approveCall(details),
      executeTool: async ({ toolName, args }) => {
        const tool = tools.get(toolName);
        if (!tool) throw new Error("Local MCP tool is unavailable.");
        const result = await tool.execute(args);
        return { result: result.content, sources: result.sources };
      },
      checkResultPrivacy: async ({ toolName, result, sources }) => {
        const rulesBefore = JSON.stringify(this.plugin.settings.piiRules);
        const content = typeof result === "string" ? result : JSON.stringify(result);
        const findings = localResultFindings(this.plugin.settings, toolName, { content, sources });
        if (!findings.length) return true;
        const approved = await approvals.approveDisclosure({ toolName, rules: findings });
        return approved && rulesBefore === JSON.stringify(this.plugin.settings.piiRules);
      }
    });
    this.server = server;
    this.approvals = approvals;
    this.stopRequested = false;
    this.starting = server.enable();
    try {
      const { url, credential } = await this.starting;
      if (this.stopRequested || this.closed) {
        await server.stop();
        throw new Error("Local MCP server was stopped while starting.");
      }
      this.connection = { url, token: credential };
    } catch (error) {
      approvals.close();
      if (this.server === server) this.server = null;
      if (this.approvals === approvals) this.approvals = null;
      throw error;
    } finally { this.starting = null; }
  }
  async stop() {
    if (this.stopping) return this.stopping;
    this.stopRequested = true;
    this.connection = null;
    this.approvals?.close();
    const server = this.server;
    const starting = this.starting;
    this.stopping = (async () => {
      if (starting) {
        try { await starting; } catch { /* start() reports the failure */ }
      }
      if (server) await server.stop();
      if (this.server === server) this.server = null;
      this.approvals = null;
    })();
    try { await this.stopping; } finally { this.stopping = null; }
  }
  async close() {
    this.closed = true;
    await this.stop();
  }
}

module.exports = { LocalMcpController };
