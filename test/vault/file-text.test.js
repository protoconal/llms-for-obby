const test = require("node:test");
const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const { configureOcr, extractFileText, testOcrTools } = require("../../src/vault/file-text");
const { searchNotes, searchFilenames } = require("../../src/vault/search");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const { KnowledgeBase } = requireWithMocks("src/retrieval/knowledge", { obsidian: createObsidianMock() });
const { vaultTools } = require("../../src/tools/vault-tools");
const { ALL_VAULT_CONTENT } = require("../../src/policy/pii-rules");
const { annotateFileSources, findSensitiveContent } = require("../../src/policy/pii-scan");

const root = join(__dirname, "../fixtures/vault");
const file = path => ({ path, extension: path.split(".").pop() });
const vault = {
  getFiles: () => [file("Ordinary note.md"), file("documents/synthetic-contact.png"), file("documents/selectable-contact.pdf")],
  getMarkdownFiles: () => [file("Ordinary note.md")],
  getAbstractFileByPath: path => vault.getFiles().find(item => item.path === path),
  readBinary: entry => readFile(join(root, entry.path)),
  cachedRead: entry => readFile(join(root, entry.path), "utf8")
};

test("local extraction reads embedded PDF text and OCRs images and scanned PDFs", async () => {
  for (const name of ["synthetic-contact.png", "selectable-contact.pdf", "scanned-contact.pdf"]) {
    const text = await extractFileText(vault, file(`documents/${name}`));
    assert.match(text, /TEST\.USER@EXAMPLE\.COM/);
    const findings = findSensitiveContent([{ role: "user", content: text }], [
      { id: "email", name: "Email", pattern: "TEST\\.USER@EXAMPLE\\.COM", targets: [ALL_VAULT_CONTENT] }
    ]);
    assert.equal(findings.length, 1, name);
  }
  for (const name of ["ordinary-garden.jpg", "ordinary-notes.pdf"]) {
    assert.match(await extractFileText(vault, file(`documents/${name}`)), /garden/i);
  }
  await assert.rejects(extractFileText({ readBinary: async () => Buffer.from("invalid") },
    file("broken.pdf")), /pdftotext failed/);
});

test("binary indexing, search and tool reads require opt-in and retain privacy provenance", async () => {
  const embeddings = [];
  const store = {
    list: async () => [], upsert: async () => {}, delete: async () => {},
    search: async () => [{ path: "documents/synthetic-contact.png", text: "TEST.USER@EXAMPLE.COM" }]
  };
  const models = { embed: async texts => { embeddings.push(...texts); return texts.map(() => [1]); } };
  const disabled = new KnowledgeBase(vault, models, store);
  assert.equal(await disabled.index(), 1);
  assert.ok(embeddings.every(text => !text.includes("TEST.USER@EXAMPLE.COM")));
  assert.deepEqual(await disabled.search("contact"), []);
  assert.deepEqual(await searchNotes(vault, "TEST.USER@EXAMPLE.COM"), []);
  const disabledTools = vaultTools({ vault, attachmentPaths: [], requestToolPermission: async () => true });
  await assert.rejects(disabledTools.readFile({ path: "documents/synthetic-contact.png", offset: 0 }), /disabled/);

  embeddings.length = 0;
  const enabled = new KnowledgeBase(vault, models, store, null, { includeBinaryFiles: true });
  assert.equal(await enabled.index(), 3);
  assert.ok(embeddings.filter(text => text.includes("TEST.USER@EXAMPLE.COM")).length >= 2);
  assert.equal((await enabled.search("contact"))[0].path, "documents/synthetic-contact.png");
  assert.equal((await searchNotes(vault, "TEST.USER@EXAMPLE.COM", 50, true)).length, 2);
  assert.ok(searchFilenames(vault, "synthetic-contact", 50, true).includes("documents/synthetic-contact.png"));
  const tools = vaultTools({ vault, attachmentPaths: [], requestToolPermission: async () => true,
    includeBinaryFiles: true, includeSourceMetadata: true });
  const result = await tools.readFile({ path: "documents/synthetic-contact.png", offset: 0 });
  const message = annotateFileSources({ role: "tool", content: result.content }, result.sources);
  const findings = findSensitiveContent([message], [
    { id: "email", name: "Email", pattern: "TEST\\.USER@EXAMPLE\\.COM", targets: [ALL_VAULT_CONTENT] }
  ]);
  assert.deepEqual(findings[0].paths, ["documents/synthetic-contact.png"]);
  const silenced = new Map([["documents/synthetic-contact.png", new Set(["email"])]]);
  assert.deepEqual(findSensitiveContent([message], [
    { id: "email", name: "Email", pattern: "TEST\\.USER@EXAMPLE\\.COM", targets: [ALL_VAULT_CONTENT] }
  ], new WeakMap(), silenced), []);
});

test("configured OCR failures propagate to indexing, search and tool reads without falling back", async () => {
  const customVault = { ...vault, getFiles: () => [file("documents/synthetic-contact.png")] };
  const settings = { tesseractPath: "/no-such-ocr-directory/tesseract" };
  configureOcr(customVault, settings);
  const kb = new KnowledgeBase(customVault, { embed: async () => [] },
    { list: async () => [], upsert: async () => {}, delete: async () => {} }, null, { includeBinaryFiles: true });
  const tools = vaultTools({ vault: customVault, attachmentPaths: [], requestToolPermission: async () => true, includeBinaryFiles: true });
  await assert.rejects(kb.index(), /Could not run .*tesseract/);
  await assert.rejects(searchNotes(customVault, "contact", 50, true), /Could not run .*tesseract/);
  await assert.rejects(tools.readFile({ path: "documents/synthetic-contact.png", offset: 0 }), /Could not run .*tesseract/);
  await assert.rejects(testOcrTools(settings), /Could not run .*tesseract/);
  settings.tesseractPath = "relative/path";
  await assert.rejects(extractFileText(customVault, file("documents/synthetic-contact.png")), /absolute path/);
});
