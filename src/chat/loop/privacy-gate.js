const { findSensitiveContent, redactSensitiveContent, summarizeSensitiveContent } = require("../../policy/pii-scan");
const { SUBPLUGIN_SOURCE } = require("../../shared/constants");
const { approveDlp } = require("../../policy/llm-dlp");

function createPrivacyGate({ rules, conversation, silencedPiiRules, notePiiActions, onBeforePrivacyScan,
  onSensitiveContent, onSensitiveContentAutoAction, onExternalSensitiveContent, settings = {}, signal }) {
  const approved = new WeakMap();
  // Conversation messages are never mutated (redaction replaces them) and the rules are fixed for the turn, so a
  // message that matched no rule is not scanned again on later rounds.
  const clean = new WeakSet();

  async function approveConversation() {
    if (!rules.length) return;
    while (true) {
      if (typeof onBeforePrivacyScan === "function") await onBeforePrivacyScan();
      const findings = findSensitiveContent(conversation, rules, approved, silencedPiiRules, clean);
      if (!findings.length) return;
      // Keyed by path and rule so each pair is reported once however many findings share it.
      const blocked = new Map();
      const autoRedacted = new Map();
      const redactMap = new Map();
      for (const finding of findings) {
        for (const path of finding.paths || []) {
          const action = notePiiActions?.get(path)?.get(finding.ruleId);
          if (action !== "block" && action !== "redact") continue;
          const entry = { action, path, ruleId: finding.ruleId, ruleName: finding.name };
          (action === "block" ? blocked : autoRedacted).set(`${path}\0${finding.ruleId}`, entry);
          if (action === "redact") {
            if (!redactMap.has(path)) redactMap.set(path, new Set());
            redactMap.get(path).add(finding.ruleId);
          }
        }
      }
      if (blocked.size) {
        if (typeof onSensitiveContentAutoAction === "function") {
          await onSensitiveContentAutoAction({ action: "block", entries: [...blocked.values()] });
        }
        const summary = [...blocked.values()].map(item => `${item.ruleName} on ${item.path}`).join(", ");
        throw new Error(`Chat request blocked by default action (${summary}).`);
      }
      if (redactMap.size) {
        const redacted = redactSensitiveContent(conversation, rules, approved, silencedPiiRules, redactMap);
        const changed = redacted.some((msg, idx) => msg !== conversation[idx]);
        if (changed) {
          conversation.splice(0, conversation.length, ...redacted);
          if (typeof onSensitiveContentAutoAction === "function") {
            await onSensitiveContentAutoAction({ action: "redact", entries: [...autoRedacted.values()] });
          }
          continue;
        }
      }
      const approval = typeof onSensitiveContent === "function"
        ? await onSensitiveContent(summarizeSensitiveContent(findings))
        : false;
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
    const message = { role: "assistant", tool_calls: [{ function: {
      name: task.name, arguments: JSON.stringify(task.args)
    } }] };
    const findings = findSensitiveContent([message], rules);
    if (findings.length) {
      const approval = typeof onExternalSensitiveContent === "function" &&
        await onExternalSensitiveContent(summarizeSensitiveContent(findings), task.tool.external.destination);
      if (approval !== true) {
        const source = task.tool.external.source === SUBPLUGIN_SOURCE ? "Obsidian subplugin" : "MCP";
        throw new Error(`${source} request blocked: privacy rules matched and the content was not approved.`);
      }
    }
    await approveDlp(settings, message, summary => typeof onExternalSensitiveContent === "function" &&
      onExternalSensitiveContent(summary, task.tool.external.destination), { signal });
  }

  return { approveConversation, approveExternalArguments };
}

module.exports = { createPrivacyGate };
