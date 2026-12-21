const { TOOL_DEFINITIONS, toolByName } = require("../tools/tools");
const { contextMessage, vaultTools } = require("../tools/vault-tools");
const { findSensitiveContent, summarizeSensitiveContent, validatePiiRules } = require("../policy/tool-policy");

const SERVER_TOOL_NAMES = [
  "vault_embeddings_search", "vault_filenames_search", "vault_list_files", "vault_obsidian_search", "vault_read_file"
];
const MAX_RESULT_BYTES = 128 * 1024;
const OPTIONS = {
  vault_embeddings_search: "searchVault",
  vault_filenames_search: "searchFilenames",
  vault_list_files: "listFiles",
  vault_obsidian_search: "searchNotes",
  vault_read_file: "readFile"
};

function localServerTools(plugin) {
  return TOOL_DEFINITIONS.filter(definition => SERVER_TOOL_NAMES.includes(definition.function.name))
    .map(definition => {
      const { name } = definition.function;
      return {
        definition,
        execute: async args => {
          const parsed = toolByName(name).parse(args);
          const handlers = vaultTools({
            vault: plugin.app.vault,
            ...(name === "vault_embeddings_search" && { knowledge: plugin.knowledge() }),
            attachmentPaths: [],
            requestToolPermission: () => false,
            contextMessage,
            includeSourceMetadata: true,
            includeBinaryFiles: plugin.settings.includeBinaryFiles === true
          });
          const result = await handlers[OPTIONS[name]](parsed);
          const content = typeof result === "string" ? result : result.content;
          if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_RESULT_BYTES) {
            throw new Error("Local MCP tool result exceeds the size limit.");
          }
          return { content, sources: typeof result === "string" ? [] : result.sources };
        }
      };
    });
}

function localResultFindings(settings, toolName, result) {
  if (!Array.isArray(settings.piiRules)) throw new Error("Privacy rules are invalid.");
  const rules = validatePiiRules(settings.piiRules, TOOL_DEFINITIONS.map(tool => tool.function.name),
    { allowEmptyPatterns: true });
  const message = { content: result.content, piiToolName: toolName };
  Object.defineProperty(message, "piiFileSources", { value: result.sources });
  return summarizeSensitiveContent(findSensitiveContent([message], rules));
}

module.exports = { SERVER_TOOL_NAMES, localServerTools, localResultFindings };
