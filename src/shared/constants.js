// Shared limits. Changing CHUNK_SIZE alters stored chunk IDs, so bump CHUNK_VERSION in main.js with it.
module.exports = {
  CHUNK_SIZE: 1500,
  EMBEDDING_BATCH_SIZE: 512,
  READ_RANGE_CHARS: 4000,
  WIKI_SOURCE_CHARS: 1500,
  QUESTION_ANSWER_LIMIT: 4000,
  INDEX_TICK_MS: 5 * 60 * 1000,
  DEFAULT_MAX_TOOL_CALLS: 20,
  EXTERNAL_ARGS_BYTE_LIMIT: 8192,
  LOOPBACK_HOSTS: Object.freeze(["localhost", "127.0.0.1", "[::1]"]),
  DLP_DEFAULTS: Object.freeze({ dlpEnabled: false, dlpAllowRemoteDev: false,
    dlpUrl: "http://127.0.0.1:11434", dlpModel: "qwen3:4b" }),
  SUBPLUGIN_SOURCE: "trusted Obsidian subplugin"
};
