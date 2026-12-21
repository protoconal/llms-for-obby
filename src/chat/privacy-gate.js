const { findSensitiveContent, redactSensitiveContent, summarizeSensitiveContent } = require("../policy/pii-scan");
const { SUBPLUGIN_SOURCE } = require("../constants");

function createPrivacyGate({ rules, conversation, silencedPiiRules, notePiiActions, onBeforePrivacyScan,
  onSensitiveContent, onSensitiveContentAutoAction, onExternalSensitiveContent }) {
  const approved = new WeakMap();

  async function approveConversation() {
    if (!rules.length) return;
    while (true) {
      if (typeof onBeforePrivacyScan === "function") await onBeforePrivacyScan();
      const findings = findSensitiveContent(conversation, rules, approved, silencedPiiRules);
      if (!findings.length) return;
      const blocked = [];
      const redactMap = new Map();
      const autoRedacted = [];
      for (const finding of findings) {
        for (const path of finding.paths || []) {
          const action = notePiiActions?.get(path)?.get(finding.ruleId);
          if (action === "block") {
            if (!blocked.some(item => item.path === path && item.ruleId === finding.ruleId)) {
              blocked.push({ action: "block", path, ruleId: finding.ruleId, ruleName: finding.name });
            }
          } else if (action === "redact") {
            const set = redactMap.get(path) || new Set();
            set.add(finding.ruleId);
            redactMap.set(path, set);
            if (!autoRedacted.some(item => item.path === path && item.ruleId === finding.ruleId)) {
              autoRedacted.push({ action: "redact", path, ruleId: finding.ruleId, ruleName: finding.name });
            }
          }
        }
      }
      if (blocked.length) {
        if (typeof onSensitiveContentAutoAction === "function") {
          await onSensitiveContentAutoAction({ action: "block", entries: blocked });
        }
        const summary = blocked.map(item => `${item.ruleName} on ${item.path}`).join(", ");
        throw new Error(`Chat request blocked by default action (${summary}).`);
      }
      if (redactMap.size) {
        const redacted = redactSensitiveContent(conversation, rules, approved, silencedPiiRules, redactMap);
        const changed = redacted.some((msg, idx) => msg !== conversation[idx]);
        if (changed) {
          conversation.splice(0, conversation.length, ...redacted);
          if (typeof onSensitiveContentAutoAction === "function") {
            await onSensitiveContentAutoAction({ action: "redact", entries: autoRedacted });
          }
          continue;
        }
      }
      const approval = typeof onSensitiveContent === "function"
        ? await onSensitiveContent(summarizeSensitiveContent(findings))
        : false;
      if (approval && typeof approval === "object" && approval.action === "silence" &&
          findings.some(finding => finding.ruleId === approval.ruleId && finding.paths.includes(approval.path))) {
        const rulesSet = silencedPiiRules.get(approval.path) || new Set();
        rulesSet.add(approval.ruleId);
        silencedPiiRules.set(approval.path, rulesSet);
        continue;
      }
      if (approval && typeof approval === "object" && approval.action === "redact") {
        const redacted = redactSensitiveContent(conversation, rules, approved, silencedPiiRules);
        conversation.splice(0, conversation.length, ...redacted);
        continue;
      }
      if (approval !== true) throw new Error("Chat request blocked: privacy rules matched and the content was not approved.");
      for (const finding of findings) {
        const approvedRules = approved.get(finding.message) || new Set();
        approvedRules.add(finding.ruleId);
        approved.set(finding.message, approvedRules);
      }
      return;
    }
  }

  async function approveExternalArguments(task) {
    if (!rules.length) return;
    const message = { role: "assistant", tool_calls: [{ function: {
      name: task.name, arguments: JSON.stringify(task.args)
    } }] };
    const findings = findSensitiveContent([message], rules);
    if (!findings.length) return;
    const approval = typeof onExternalSensitiveContent === "function" &&
      await onExternalSensitiveContent(summarizeSensitiveContent(findings), task.tool.external.destination);
    if (approval !== true) {
      const source = task.tool.external.source === SUBPLUGIN_SOURCE ? "Obsidian subplugin" : "MCP";
      throw new Error(`${source} request blocked: privacy rules matched and the content was not approved.`);
    }
  }

  return { approveConversation, approveExternalArguments };
}

module.exports = { createPrivacyGate };
