const { estimatedTokens } = require("../models/limits");
const { ToolRegistry } = require("./registry");
const { compileMcpInputSchema } = require("../mcp/schema");
const { VAULT_EMBEDDINGS_SEARCH_TOOL, VAULT_FILENAMES_SEARCH_TOOL, VAULT_LIST_FILES_TOOL,
  VAULT_OBSIDIAN_SEARCH_TOOL, VAULT_READ_FILE_TOOL, READ_ATTACHMENT_TOOL, ASK_USER_TOOL } = require("./definitions");
// One entry per tool: its schema, the chat option that supplies its handler, an argument validator, and
// whether it talks to the user (such decisions are always reported) and how its result is serialized.
const TOOLS = [
  { definition: VAULT_EMBEDDINGS_SEARCH_TOOL, option: "searchVault",
    parse: compileToolArguments(VAULT_EMBEDDINGS_SEARCH_TOOL, searchArgumentsError,
      args => args.query, validateSearchArguments) },
  { definition: VAULT_FILENAMES_SEARCH_TOOL, option: "searchFilenames",
    parse: compileToolArguments(VAULT_FILENAMES_SEARCH_TOOL, searchArgumentsError,
      args => args.query, validateSearchArguments) },
  { definition: VAULT_LIST_FILES_TOOL, option: "listFiles",
    parse: compileToolArguments(VAULT_LIST_FILES_TOOL, listFilesArgumentsError, listFilesArguments) },
  { definition: VAULT_OBSIDIAN_SEARCH_TOOL, option: "searchNotes",
    parse: compileToolArguments(VAULT_OBSIDIAN_SEARCH_TOOL, searchArgumentsError,
      args => args.query, validateSearchArguments) },
  { definition: VAULT_READ_FILE_TOOL, option: "readFile",
    parse: compileToolArguments(VAULT_READ_FILE_TOOL, readFileArgumentsError,
      readFileArguments, validateReadFileArguments) },
  { definition: READ_ATTACHMENT_TOOL, option: "readAttachment",
    parse: compileToolArguments(READ_ATTACHMENT_TOOL, attachmentArgumentsError,
      attachmentArguments, validateAttachmentArguments) },
  { definition: ASK_USER_TOOL, option: "askUser",
    parse: compileToolArguments(ASK_USER_TOOL, questionArgumentsError, questionArguments,
      validateQuestionArguments, questionArgumentsError), interactive: true,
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

const messageBytes = message => estimatedTokens(JSON.stringify(message) ?? "null");

// Exactly the UTF-8 size of JSON.stringify({ messages, tools }), assembled from per-message sizes so callers that
// already know them (`messageSize`, e.g. a cache) do not serialize the whole conversation again.
function chatInputEstimate(messages, options = {}, messageSize = messageBytes) {
  const tools = availableTools(options);
  let total = estimatedTokens('{"messages":[]}') + Math.max(0, messages.length - 1);
  for (const message of messages) total += messageSize(message);
  if (tools.length) total += estimatedTokens(`,"tools":${JSON.stringify(tools)}`);
  return total;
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

function compileToolArguments(definition, invalidArguments, normalize, validate = () => {}, schemaErrorMessage = invalidArguments) {
  const validateSchema = compileMcpInputSchema(definition.function.parameters);
  return args => {
    try { validateSchema(args); }
    catch (error) { throw new Error(schemaErrorMessage(args), { cause: error }); }
    validate(args);
    return normalize(args);
  };
}

function searchArgumentsError() {
  return "Chat endpoint requested an invalid vault search query.";
}

function validateSearchArguments(args) {
  if (!args.query.trim() || args.query.length > 2000) throw new Error(searchArgumentsError());
}

function listFilesArgumentsError() {
  return "Chat endpoint requested an invalid vault directory listing.";
}

function listFilesArguments(args) {
  if (args.path !== undefined && args.path.length > 1000) throw new Error(listFilesArgumentsError());
  return { path: args.path || "", recursive: args.recursive === true };
}

function readFileArgumentsError() {
  return "Chat endpoint requested an invalid vault file read.";
}

function validateReadFileArguments(args) {
  if (!args.path.trim() || args.path.length > 1000) throw new Error(readFileArgumentsError());
}

function readFileArguments(args) {
  return { path: args.path, offset: args.offset ?? 0 };
}

function attachmentArgumentsError() {
  return "Chat endpoint requested an invalid attachment read.";
}

function validateAttachmentArguments(args) {
  if (args.path.length > 1000) throw new Error(attachmentArgumentsError());
}

function attachmentArguments(args) {
  return { path: args.path, offset: args.offset };
}

function questionArgumentsError(args) {
  const validQuestion = args && typeof args === "object" && !Array.isArray(args) &&
    Object.keys(args).every(key => ["question", "type", "options"].includes(key)) &&
    typeof args.question === "string" && !!args.question.trim() && args.question.length <= 2000 &&
    ["text", "single", "multiple", "boolean"].includes(args.type);
  return validQuestion
    ? "Chat endpoint requested invalid question choices."
    : "Chat endpoint requested an invalid user question.";
}

function validateQuestionArguments(args) {
  if (!args.question.trim() || args.question.length > 2000) {
    throw new Error("Chat endpoint requested an invalid user question.");
  }
  const choice = args.type === "single" || args.type === "multiple";
  if (choice && (!args.options || args.options.length < 2 ||
      args.options.some(option => !option.trim() || option.length > 200) ||
      new Set(args.options).size !== args.options.length)) {
    throw new Error("Chat endpoint requested invalid question choices.");
  }
  if (!choice && args.options !== undefined && args.options.length) {
    throw new Error("Chat endpoint requested invalid question choices.");
  }
}

function questionArguments(args) {
  const choice = args.type === "single" || args.type === "multiple";
  return { question: args.question, type: args.type, options: choice ? args.options : [] };
}

module.exports = { TOOL_DEFINITIONS, getToolDefinitions, toolByName, availableToolEntries, availableTools, chatInputEstimate, toolArguments };
