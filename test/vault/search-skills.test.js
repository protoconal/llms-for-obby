const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const obsidian = createObsidianMock();
const { loadSkills } = requireWithMocks("src/vault/skills", { obsidian });
const { searchNotes, searchFilenames } = require("../../src/vault/search");

test("full text search reads current notes, excludes archives and supports case-insensitive phrases", async () => {
  const reads = [];
  const vault = {
    getMarkdownFiles: () => [{ path: "note.md" }, { path: "empty.md" }, { path: "LLM Chat Archives/private.md" }],
    cachedRead: async file => { reads.push(file.path); return file.path === "note.md" ? "Hello World\nand more" : "nothing"; }
  };
  const results = await searchNotes(vault, "WORLD\nAND");
  assert.equal(results.length, 1);
  assert.equal(results[0].file.path, "note.md");
  assert.equal(results[0].excerpt, "Hello World and more");
  assert.deepEqual(reads, ["note.md", "empty.md"]);
  assert.deepEqual(await searchNotes(vault, "   "), []);
});

test("filename search matches partial names with or without extension and excludes archives", () => {
  const vault = {
    getMarkdownFiles: () => [
      { path: "Projects/Meeting Notes.md" },
      { path: "Archive/Old Meeting.md" },
      { path: "LLM Chat Archives/Meeting.md" },
      { path: "daily/2026-12-17.md" }
    ]
  };
  assert.deepEqual(searchFilenames(vault, "meeting"), ["Projects/Meeting Notes.md", "Archive/Old Meeting.md"]);
  assert.deepEqual(searchFilenames(vault, "Meeting Notes.md"), ["Projects/Meeting Notes.md"]);
  assert.deepEqual(searchFilenames(vault, "  "), []);
});

test("skills load built-ins, plugin-folder and vault-folder skills", async () => {
  const vault = {
    getMarkdownFiles: () => [{ path: "LLM Skills/Haiku.md" }, { path: "other/x.md" }],
    cachedRead: async () => "---\ncontext: none\ndescription: Write a haiku\n---\nWrite a haiku.",
    adapter: {
      exists: async () => true,
      list: async () => ({ files: ["skills/Translate.md", "skills/readme.txt"] }),
      read: async () => "Translate to French."
    }
  };
  const skills = await loadSkills(vault, "skills");
  const custom = skills.filter(s => s.custom);
  assert.deepEqual(custom.map(s => [s.id, s.context]), [["plugin:skills/Translate.md", "active"], ["vault:LLM Skills/Haiku.md", "none"]]);
  assert.equal(custom[1].description, "Write a haiku");
  assert.ok(skills.length >= 5);
});

test("full text search treats regex characters literally and keeps excerpts aligned for expanding lowercase", async () => {
  const notes = { "a.md": "İİİİ prefix then the (Needle)+ here", "b.md": "needle without punctuation" };
  const vault = { getMarkdownFiles: () => Object.keys(notes).map(path => ({ path })), cachedRead: async file => notes[file.path] };
  const results = await searchNotes(vault, "(needle)+");
  assert.deepEqual(results.map(r => r.file.path), ["a.md"]);
  assert.match(results[0].excerpt, /\(Needle\)\+/);
  assert.deepEqual(await searchNotes(vault, "   "), []);
});

test("full text search preserves Unicode offsets and handles unpaired surrogates and long queries", async () => {
  const longQuery = "a".repeat(1025);
  const notes = {
    "emoji.md": "😀".repeat(100) + "NEEDLE" + "z".repeat(100),
    "unpaired.md": "prefix \ud800 needle",
    "long.md": longQuery,
    "unicode.md": "ᲊ"
  };
  const vault = { getMarkdownFiles: () => Object.keys(notes).map(path => ({ path })), cachedRead: async file => notes[file.path] };
  const results = await searchNotes(vault, "needle");
  assert.deepEqual(results.map(result => result.file.path), ["emoji.md", "unpaired.md"]);
  assert.ok(results[0].excerpt.includes("NEEDLE"));
  assert.ok(results[0].excerpt.endsWith("…"));
  assert.deepEqual((await searchNotes(vault, "\ud800")).map(result => result.file.path), ["unpaired.md"]);
  assert.deepEqual((await searchNotes(vault, longQuery)).map(result => result.file.path), ["long.md"]);
  assert.deepEqual((await searchNotes(vault, "Ᲊ")).map(result => result.file.path), ["unicode.md"]);
});

test("full text search sends files too large for RE2 to the configured fallbacks in order", async () => {
  const big = "x".repeat(8 * 1024 * 1024) + " the Needle here";
  const notes = { "big.md": big, "small.md": "a needle" };
  const reads = [];
  const vault = {
    getMarkdownFiles: () => Object.keys(notes).map(path => ({ path, stat: { size: notes[path].length } })),
    cachedRead: async file => { reads.push(file.path); return notes[file.path]; }
  };
  const paths = results => results.map(result => result.file.path);
  const javascript = await searchNotes(vault, "needle", 50, false, { largeFileFallbacks: ["javascript"] });
  assert.deepEqual(paths(javascript), ["big.md", "small.md"]);
  assert.match(javascript[0].excerpt, /the Needle here$/);
  // Without a cap the file reaches RE2, which runs out of wasm memory; the fallbacks still apply.
  assert.deepEqual(paths(await searchNotes(vault, "needle", 50, false, { maxRe2FileBytes: 0, largeFileFallbacks: ["javascript"] })),
    ["big.md", "small.md"]);
  reads.length = 0;
  assert.deepEqual(paths(await searchNotes(vault, "needle", 50, false, { largeFileFallbacks: [] })), ["small.md"]);
  assert.deepEqual(reads, ["small.md"]);

  // Indexed chunks are searched one by one, including a match across a chunk boundary, without reading the file.
  const chunks = [{ id: "big.md:10", text: "middle Nee" }, { id: "big.md:0", text: "start text" }, { id: "big.md:20", text: "dle end" }];
  reads.length = 0;
  const indexed = await searchNotes(vault, "needle", 50, false, { indexedChunks: async file => file.path === "big.md" ? chunks : null });
  assert.deepEqual(paths(indexed), ["big.md", "small.md"]);
  assert.equal(indexed[0].excerpt, "start textmiddle Needle end");
  assert.deepEqual(reads, ["small.md"]);
  // Stale or missing chunks move on to the next fallback; a later fallback is not tried before an earlier one.
  const stale = await searchNotes(vault, "needle", 50, false, { indexedChunks: async () => null });
  assert.deepEqual(paths(stale), ["big.md", "small.md"]);
  reads.length = 0;
  const first = await searchNotes(vault, "needle", 50, false,
    { largeFileFallbacks: ["javascript", "embeddings"], indexedChunks: async () => { throw new Error("not used"); } });
  assert.deepEqual(paths(first), ["big.md", "small.md"]);
  assert.deepEqual(reads, ["big.md", "small.md"]);
});

test("saveSkill and deleteSkill validate names, prevent unintended overwrites, and support vault and plugin skills", async () => {
  const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
  const { saveSkill, deleteSkill, validateSkillName } = requireWithMocks("src/vault/skills", { obsidian: createObsidianMock() });
  assert.throws(() => validateSkillName(""), /required/);
  assert.throws(() => validateSkillName("../escape"), /path separators/);
  assert.throws(() => validateSkillName("a/b"), /path separators/);
  assert.equal(validateSkillName("  Meeting Notes.md "), "Meeting Notes");

  const vaultFiles = new Map();
  const pluginFiles = new Map();
  const folders = new Set();
  const vault = {
    getAbstractFileByPath: path => vaultFiles.get(path) || (folders.has(path) ? { path } : null),
    createFolder: async path => { folders.add(path); },
    create: async (path, content) => { const file = { path, content }; vaultFiles.set(path, file); return file; },
    modify: async (file, content) => { file.content = content; },
    delete: async file => { vaultFiles.delete(file.path); },
    adapter: {
      exists: async path => pluginFiles.has(path) || folders.has(path),
      mkdir: async path => { folders.add(path); },
      write: async (path, content) => { pluginFiles.set(path, content); },
      remove: async path => { pluginFiles.delete(path); }
    }
  };

  const created = await saveSkill(vault, ".obsidian/plugins/llms/skills", {
    name: "Weekly Digest",
    description: "Summarize the week",
    context: "retrieval",
    instructions: "Summarize key highlights.",
    source: "vault"
  });
  assert.equal(created.id, "vault:LLM Skills/Weekly Digest.md");
  assert.equal(created.source, "vault");
  assert.equal(created.context, "retrieval");
  assert.match(vaultFiles.get("LLM Skills/Weekly Digest.md").content, /description: Summarize the week/);

  await assert.rejects(() => saveSkill(vault, ".obsidian/plugins/llms/skills", {
    name: "Weekly Digest",
    instructions: "Duplicate",
    source: "vault"
  }), /already exists/);

  const renamed = await saveSkill(vault, ".obsidian/plugins/llms/skills", {
    name: "Weekly Summary",
    description: "Updated",
    context: "active",
    instructions: "Updated instructions.",
    source: "vault",
    existingId: created.id
  });
  assert.equal(renamed.id, "vault:LLM Skills/Weekly Summary.md");
  assert.equal(vaultFiles.has("LLM Skills/Weekly Digest.md"), false);

  const pluginSkill = await saveSkill(vault, ".obsidian/plugins/llms/skills", {
    name: "Private Helper",
    description: "Plugin-only",
    context: "none",
    instructions: "Be concise.",
    source: "plugin"
  });
  assert.equal(pluginSkill.id, "plugin:.obsidian/plugins/llms/skills/Private Helper.md");
  assert.equal(pluginFiles.has(".obsidian/plugins/llms/skills/Private Helper.md"), true);

  await deleteSkill(vault, renamed);
  await deleteSkill(vault, pluginSkill);
  assert.equal(vaultFiles.size, 0);
  assert.equal(pluginFiles.size, 0);
});
