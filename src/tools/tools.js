const { estimatedTokens } = require("../models/limits");
const { ToolRegistry } = require("./registry");
const { VAULT_EMBEDDINGS_SEARCH_TOOL, VAULT_FILENAMES_SEARCH_TOOL, VAULT_LIST_FILES_TOOL,
  VAULT_OBSIDIAN_SEARCH_TOOL, VAULT_READ_FILE_TOOL, READ_ATTACHMENT_TOOL, ASK_USER_TOOL } = require("./definitions");
// One entry per tool: its schema, the chat option that supplies its handler, an argument validator, and
// whether it talks to the user (such decisions are always reported) and how its result is serialized.
const TOOLS = [
  { definition: VAULT_EMBEDDINGS_SEARCH_TOOL, option: "searchVault", parse: searchArguments },
  { definition: VAULT_FILENAMES_SEARCH_TOOL, option: "searchFilenames", parse: searchArguments },
  { definition: VAULT_LIST_FILES_TOOL, option: "listFiles", parse: listFilesArguments },
  { definition: VAULT_OBSIDIAN_SEARCH_TOOL, option: "searchNotes", parse: searchArguments },
  { definition: VAULT_READ_FILE_TOOL, option: "readFile", parse: readFileArguments },
  { definition: READ_ATTACHMENT_TOOL, option: "readAttachment", parse: attachmentArguments },
  { definition: ASK_USER_TOOL, option: "askUser", parse: questionArguments, interactive: true,
    format: answer => JSON.stringify({ answer }) }
];
const builtinRegistry = new ToolRegistry();
builtinRegistry.register("builtin", TOOLS);
const TOOL_DEFINITIONS = builtinRegistry.list().map(tool => tool.definition);

function getToolDefinitions() {
  return TOOL_DEFINITIONS;
}

function toolByName(name) {
  return builtinRegistry.get(name);
}

function availableToolEntries(options = {}) {
  const entries = builtinRegistry.list().filter(tool => typeof options[tool.option] === "function");
  const names = new Set(builtinRegistry.list().map(tool => tool.definition.function.name));
  if (options.externalTools !== undefined && !Array.isArray(options.externalTools)) {
    throw new Error("Invalid external tool list.");
  }
  for (const tool of options.externalTools || []) {
    const name = tool?.definition?.function?.name;
    if (typeof name !== "string" || names.has(name) || typeof tool.parse !== "function" ||
        typeof tool.execute !== "function" || typeof tool.available !== "function" ||
        typeof tool.policy !== "function") throw new Error("Invalid or duplicate external tool.");
    names.add(name);
    if (tool.available()) entries.push(tool);
  }
  return entries;
}

function availableTools(options = {}) {
  return availableToolEntries(options).map(tool => tool.definition);
}

function chatInputEstimate(messages, options = {}) {
  const tools = availableTools(options);
  return estimatedTokens(JSON.stringify({ messages, ...(tools.length && { tools }) }));
}

function toolArguments(call) {
  let args = call.function.arguments;
  if (typeof args === "string") {
    try { args = JSON.parse(args); }
    catch { throw new Error("Chat endpoint requested a tool with invalid JSON arguments."); }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Chat endpoint requested invalid tool arguments.");
  return args;
}

function searchArguments(args) {
  if (Object.keys(args).some(key => key !== "query") || typeof args.query !== "string" ||
      !args.query.trim() || args.query.length > 2000) {
    throw new Error("Chat endpoint requested an invalid vault search query.");
  }
  return args.query;
}

function listFilesArguments(args) {
  if (Object.keys(args).some(key => !["path", "recursive"].includes(key)) ||
      (args.path !== undefined && (typeof args.path !== "string" || args.path.length > 1000)) ||
      (args.recursive !== undefined && typeof args.recursive !== "boolean")) {
    throw new Error("Chat endpoint requested an invalid vault directory listing.");
  }
  return { path: args.path || "", recursive: args.recursive === true };
}

function readFileArguments(args) {
  if (Object.keys(args).some(key => !["path", "offset"].includes(key)) ||
      typeof args.path !== "string" || !args.path.trim() || args.path.length > 1000 ||
      (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0))) {
    throw new Error("Chat endpoint requested an invalid vault file read.");
  }
  return { path: args.path, offset: args.offset || 0 };
}

function attachmentArguments(args) {
  if (Object.keys(args).some(key => !["path", "offset"].includes(key)) ||
      typeof args.path !== "string" || !args.path || args.path.length > 1000 ||
      !Number.isSafeInteger(args.offset) || args.offset < 0) {
    throw new Error("Chat endpoint requested an invalid attachment read.");
  }
  return { path: args.path, offset: args.offset };
}

function questionArguments(args) {
  if (Object.keys(args).some(key => !["question", "type", "options"].includes(key)) ||
      typeof args.question !== "string" || !args.question.trim() || args.question.length > 2000 ||
      !["text", "single", "multiple", "boolean"].includes(args.type)) {
    throw new Error("Chat endpoint requested an invalid user question.");
  }
  const choice = args.type === "single" || args.type === "multiple";
  if (choice && (!Array.isArray(args.options) || args.options.length < 2 || args.options.length > 8 ||
      args.options.some(option => typeof option !== "string" || !option.trim() || option.length > 200) ||
      new Set(args.options).size !== args.options.length)) {
    throw new Error("Chat endpoint requested invalid question choices.");
  }
  if (!choice && args.options !== undefined && (!Array.isArray(args.options) || args.options.length)) {
    throw new Error("Chat endpoint requested invalid question choices.");
  }
  return { question: args.question, type: args.type, options: choice ? args.options : [] };
}

module.exports = { TOOL_DEFINITIONS, getToolDefinitions, toolByName, availableToolEntries, availableTools, chatInputEstimate, toolArguments };
