const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { configureOcr, extractFileText } = require("../../src/vault/file-text");
const { searchNotes } = require("../../src/vault/search");

function fakeTesseract(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-ocr-cache-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, "tesseract");
  const log = path.join(dir, "calls");
  fs.writeFileSync(script, `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(log)}, "x");
process.stdin.on("data", () => {});
process.stdin.on("end", () => process.stdout.write("recognised text"));
`, { mode: 0o755 });
  return { script, calls: () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").length : 0 };
}

test("OCR results are reused until the file's modified time or size changes", async t => {
  const ocr = fakeTesseract(t);
  const vault = { readBinary: async () => Buffer.from("image") };
  configureOcr(vault, { tesseractPath: ocr.script });
  const file = { path: "scan.png", extension: "png", stat: { mtime: 1, size: 5 } };
  assert.equal(await extractFileText(vault, file), "recognised text");
  assert.equal(await extractFileText(vault, file), "recognised text");
  assert.equal(ocr.calls(), 1);
  file.stat = { mtime: 2, size: 5 };
  await extractFileText(vault, file);
  assert.equal(ocr.calls(), 2);
  await extractFileText(vault, { path: "other.png", extension: "png" });
  await extractFileText(vault, { path: "other.png", extension: "png" });
  assert.equal(ocr.calls(), 4, "files without stat information are never cached");
});

test("text search reads files concurrently but reports matches in vault order and stops at the limit", async () => {
  let active = 0, peak = 0;
  const reads = [];
  const files = Array.from({ length: 10 }, (_, index) => ({ path: `n${index}.md` }));
  const vault = {
    getMarkdownFiles: () => files,
    cachedRead: async file => {
      reads.push(file.path);
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, file.path === "n0.md" ? 20 : 1));
      active--;
      return `needle in ${file.path}`;
    }
  };
  const results = await searchNotes(vault, "needle", 2);
  assert.deepEqual(results.map(result => result.file.path), ["n0.md", "n1.md"]);
  assert.ok(peak > 1 && peak <= 4, `peak concurrency ${peak}`);
  assert.ok(reads.length <= 4, "no further batch is read once the limit is reached");
});
