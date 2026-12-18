const test = require("node:test");
const assert = require("node:assert/strict");
const { api: { loadSkills, searchNotes, searchFilenames } } = require("../../test-support/plugin-harness");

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
