const { EXTERNAL_ARGS_BYTE_LIMIT } = require("../../shared/constants");

function displayExternalArgs(args) {
  try {
    const json = JSON.stringify(args);
    return typeof json === "string" && new TextEncoder().encode(json).length <= EXTERNAL_ARGS_BYTE_LIMIT ? json : null;
  } catch (_) {
    return null;
  }
}

function displayToolArgs(args) {
  if (args === undefined || args === null) return "";
  if (typeof args === "string") return `Query: ${args.length > 500 ? args.slice(0, 500) + "…" : args}`;
  if (typeof args === "object" && !Array.isArray(args) && typeof args.path === "string") {
    if (typeof args.recursive === "boolean") {
      const folder = args.path || "/";
      return args.recursive ? `Folder: ${folder} (recursive)` : `Folder: ${folder}`;
    }
    return args.offset > 0 ? `File: ${args.path} (offset ${args.offset})` : `File: ${args.path}`;
  }
  return displayExternalArgs(args) || "";
}

function toolTrace(args) {
  const display = displayToolArgs(args);
  if (!display) return "";
  const singleLine = display.replace(/\s+/g, " ").trim();
  const bounded = singleLine.length > 120 ? singleLine.slice(0, 119) + "…" : singleLine;
  return ` (${bounded})`;
}

function toolNoticeDetails(content) {
  const match = /^Tool (.+?) (automatically approved \(Ask-policy bypass\)|approved|allowed by .+? policy|denied by .+? policy|denied)(?: \((session|global) default\))?(?: \(([\s\S]*)\))?\.$/.exec(content);
  if (!match) return { name: "Tool call", approval: content, scope: "", argument: "" };
  const [, name, decision, savedScope, argument = ""] = match;
  let approval;
  let scope;
  if (decision === "approved" || decision === "denied") {
    approval = decision === "approved" ? "Approved by you" : "Denied by you";
    scope = savedScope === "session" ? "This chat (saved default)"
      : savedScope === "global" ? "All chats (saved default)" : "This call";
  } else if (decision.startsWith("automatically")) {
    approval = "Automatically allowed by Ask-policy bypass";
    scope = "This chat";
  } else if (decision === "allowed by ask policy" || decision === "denied by ask policy") {
    approval = decision.startsWith("allowed") ? "Approved by you" : "Not approved";
    scope = "This call";
  } else {
    approval = decision.startsWith("allowed") ? "Allowed by configured policy" : "Denied by configured policy";
    scope = decision.includes("session ") ? "This chat" : "All chats (saved policy)";
  }
  return { name, approval, scope, argument };
}

// Short, single-line form of a displayed argument for the tool-call summary row.
function compactToolArgument(argument, limit = 20) {
  const match = /^(Query|Folder|File): ([\s\S]*)$/.exec(argument || "");
  const label = match ? `${match[1]}: ` : "";
  const value = (match ? match[2].replace(/\s+\((?:recursive|offset \d+)\)$/, "") : argument || "").replace(/\s+/g, " ").trim();
  if (!value) return "";
  return label + (value.length > limit ? value.slice(0, limit).trimEnd() + "…" : value);
}

module.exports = { displayExternalArgs, displayToolArgs, toolTrace, toolNoticeDetails, compactToolArgument };
