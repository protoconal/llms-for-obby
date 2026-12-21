const test = require("node:test");
const assert = require("node:assert/strict");
const { requireWithMocks, createObsidianMock } = require("../../test-support/obsidian-mock");
const { localServerTools, localResultFindings } = requireWithMocks("src/mcp/server-vault", { obsidian: createObsidianMock() });

function plugin() {
  const files = [
    { path: "note.md", extension: "md", content: "Contact test@example.com." },
    { path: "LLM Chat Archives/secret.md", extension: "md", content: "secret" }
  ];
  return {
    settings: { piiScanEnabled: false, piiRules: [
      { id: "email", name: "Email", pattern: String.raw`\b\S+@\S+\b`, targets: ["all_vault_content"] }
    ] },
    knowledge: () => ({
      search: async query => {
        assert.equal(query, "related idea");
        return [{ path: "note.md", text: "A semantically related passage." }];
      }
    }),
    app: { vault: {
      getRoot: () => ({ path: "", children: [
        files[0],
        { path: "LLM Chat Archives", children: [files[1]] }
      ] }),
      getMarkdownFiles: () => files,
      getAbstractFileByPath: path => files.find(file => file.path === path),
      cachedRead: async file => file.content
    } }
  };
}

test("local server exposes only bounded built-in vault tools and excludes archives", async () => {
  const tools = localServerTools(plugin());
  assert.deepEqual(tools.map(tool => tool.definition.function.name).sort(),
    ["vault_embeddings_search", "vault_filenames_search", "vault_list_files", "vault_obsidian_search", "vault_read_file"]);
  const list = tools.find(tool => tool.definition.function.name === "vault_list_files");
  assert.deepEqual(JSON.parse((await list.execute({})).content).entries, ["note.md"]);
  await assert.rejects(list.execute({ path: "LLM Chat Archives" }), /unavailable/);
  const semanticSearch = tools.find(tool => tool.definition.function.name === "vault_embeddings_search");
  const semanticResult = await semanticSearch.execute({ query: "related idea" });
  assert.match(semanticResult.content, /A semantically related passage/);
  assert.equal(semanticResult.content.slice(
    semanticResult.sources[0].start, semanticResult.sources[0].end
  ), "A semantically related passage.");
  assert.equal(semanticResult.sources[0].path, "note.md");

  const read = tools.find(tool => tool.definition.function.name === "vault_read_file");
  await assert.rejects(read.execute({ path: "LLM Chat Archives/secret.md" }), /unavailable/);
  await assert.rejects(read.execute({ path: "note.md", unexpected: true }), /invalid/);
  const result = await read.execute({ path: "note.md" });
  assert.match(result.content, /test@example\.com/);
  assert.equal(result.sources[0].path, "note.md");
  const search = tools.find(tool => tool.definition.function.name === "vault_filenames_search");
  assert.deepEqual(JSON.parse((await search.execute({ query: "secret" })).content).paths, []);
  const textSearch = tools.find(tool => tool.definition.function.name === "vault_obsidian_search");
  assert.match((await textSearch.execute({ query: "Contact" })).content, /test@example\.com/);
});

test("local server scans results even if chat scanning is disabled and applies targeted rules", () => {
  const { settings } = plugin();
  const result = { content: "test@example.com", sources: [] };
  assert.equal(localResultFindings(settings, "vault_read_file", result).length, 1);
  settings.piiRules[0].targets = ["vault_obsidian_search"];
  assert.equal(localResultFindings(settings, "vault_read_file", result).length, 0);
  settings.piiRules[0].targets = ["vault_read_file"];
  assert.equal(localResultFindings(settings, "vault_read_file", result).length, 1);
  settings.piiRules.push({
    id: "removed", name: "Unavailable tool", pattern: "secret",
    targets: [`obsidian_${"a".repeat(48)}`]
  });
  assert.equal(localResultFindings(settings, "vault_read_file", result).length, 1);
  settings.piiRules[0].pattern = "(";
  assert.throws(() => localResultFindings(settings, "vault_read_file", result), /invalid RE2 pattern/);
});
