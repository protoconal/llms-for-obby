// Loads the built plugin against the obsidian mock. `h.requests` records provider requests and `h.respond`
// answers them, so tests share state through the harness object instead of module-level variables.
const { createObsidianMock, requireWithMocks } = require("./obsidian-mock");
const helpers = require("./helpers");

const h = { requests: [], respond: null };
const obsidian = createObsidianMock({
  requestUrl: async options => {
    if (options.method === "GET" && /^https:\/\/openrouter\.ai\/api\/v1\/(?:embeddings\/)?models\/?$/.test(options.url)) {
      return { status: 200, json: { data: [
        { id: "llama3.2", context_length: 131072 },
        { id: "perplexity/pplx-embed-v2-context-9b", context_length: 8192 },
        { id: "openai/text-embedding-3-small", context_length: 8192 }
      ] } };
    }
    h.requests.push(options);
    return h.respond(options);
  }
});
const LLMPlugin = requireWithMocks("main.js", { obsidian });

module.exports = { h, obsidian, LLMPlugin, api: LLMPlugin.test, ...helpers,
  Notice: obsidian.Notice, Setting: obsidian.Setting, FuzzySuggestModal: obsidian.FuzzySuggestModal };
