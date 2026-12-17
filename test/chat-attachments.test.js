const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const load = Module._load;
Module._load = function (name, ...args) {
  if (name === "obsidian") return { FuzzySuggestModal: class {} };
  return load.call(this, name, ...args);
};
const { KnowledgeBase } = require("../src/knowledge");
Module._load = load;

test("attachment indexing updates only the selected note and persists it", async () => {
  const calls = [];
  const file = { path: "LLM Chat Attachments/paste.md", extension: "md" };
  const store = {
    list: async () => [{ id: `${file.path}:old`, path: file.path }, { id: "other:0", path: "other" }],
    upsert: async (chunks, vectors) => calls.push(["upsert", chunks, vectors]),
    delete: async ids => calls.push(["delete", ids]),
    flush: async () => calls.push(["flush"])
  };
  const kb = new KnowledgeBase({ cachedRead: async () => "attached text" },
    { embed: async texts => texts.map(() => [1, 2]) }, store);
  await kb.indexAttachment(file);
  assert.deepEqual(calls[0][1].map(chunk => chunk.path), [file.path]);
  assert.deepEqual(calls[1], ["delete", [`${file.path}:old`]]);
  assert.deepEqual(calls[2], ["flush"]);
});

test("attachment indexing reports embedding errors without updating the store", async () => {
  let updated = false;
  const kb = new KnowledgeBase({ cachedRead: async () => "attached text" },
    { embed: async () => { throw Error("offline"); } },
    { list: async () => [], upsert: async () => { updated = true; } });
  await assert.rejects(kb.indexAttachment({ path: "note.md", extension: "md" }), /offline/);
  assert.equal(updated, false);
});
