// The contract between plugin.answer() and whoever runs a chat turn. ChatRequest and ChatHooks in src/shared/types.js
// describe the shapes; the lists here are what answer() accepts.

const REQUEST_FIELDS = ["history", "summary", "contextMode", "skill", "activeNotePath", "attachmentPaths",
  "silencedPiiRules", "notePiiActions", "sessionToolPolicies", "signal"];

// Capabilities are things the caller can do for the turn. Leaving one out switches the matching feature off:
//   askUser                        the ask_user tool
//   requestToolPermission          the vault tools
//   requestExternalToolPermission  MCP and Obsidian subplugin tools
//   onSensitiveContent             sending a request that matches a privacy rule; without it the request is blocked
//   onExternalSensitiveContent     sending matching arguments to an external tool; without it the call is blocked
//   onCompaction                   automatic compaction and prompt-budget enforcement
const CAPABILITY_NAMES = ["askUser", "requestToolPermission", "requestExternalToolPermission", "onSensitiveContent",
  "onExternalSensitiveContent", "onCompaction"];

// Observers are told what happened. Their return values are ignored, and leaving one out changes nothing else.
const OBSERVER_NAMES = ["onSearch", "onLimitWarning", "onUsage", "onRequestSent", "onBeforePrivacyScan", "onReasoning",
  "onStreamContent", "onCompactionUsage", "onSensitiveContentAutoAction", "onToolPolicyDecision", "onToolResult",
  "onContextEvent"];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Rejects fields answer() does not know, so a callback passed in the request is reported instead of ignored.
function checkChatRequest(request) {
  if (!isPlainObject(request)) throw new Error("Chat request must be an object.");
  for (const key of Object.keys(request)) {
    if (!REQUEST_FIELDS.includes(key)) throw new Error(`Unknown chat request field: ${key}.`);
  }
}

function hookGroup(hooks, group, names) {
  const given = hooks[group] ?? {};
  if (!isPlainObject(given)) throw new Error(`Chat hooks "${group}" must be an object.`);
  const result = {};
  for (const [name, hook] of Object.entries(given)) {
    if (!names.includes(name)) throw new Error(`Unknown chat hook: ${group}.${name}.`);
    if (hook === null || hook === undefined) continue;
    if (typeof hook !== "function") throw new Error(`Chat hook ${group}.${name} must be a function.`);
    result[name] = hook;
  }
  return result;
}

// Returns { capabilities, observers } containing only the hooks that were given.
function normalizeChatHooks(hooks) {
  if (!isPlainObject(hooks)) throw new Error("Chat hooks must be an object.");
  for (const key of Object.keys(hooks)) {
    if (key !== "capabilities" && key !== "observers") throw new Error(`Unknown chat hook group: ${key}.`);
  }
  return {
    capabilities: hookGroup(hooks, "capabilities", CAPABILITY_NAMES),
    observers: hookGroup(hooks, "observers", OBSERVER_NAMES)
  };
}

module.exports = { REQUEST_FIELDS, CAPABILITY_NAMES, OBSERVER_NAMES, checkChatRequest, normalizeChatHooks };
