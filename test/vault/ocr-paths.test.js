const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const Module = require("node:module");

const calls = [];
const originalLoad = Module._load;
Module._load = function (name, ...args) {
  if (name === "node:child_process") return { spawn(command, argv, options) {
    calls.push({ command, argv, options });
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    process.nextTick(() => {
      child.stdout.end(argv.includes("-layout") ? "\f" : "recognized text");
      child.stderr.end();
      child.emit("close", 0, null);
    });
    return child;
  } };
  return originalLoad.call(this, name, ...args);
};
let ocr;
try { ocr = require("../../src/vault/file-text"); }
finally { Module._load = originalLoad; }

test("configured executables are passed literally through every extraction stage", async () => {
  const vault = { readBinary: async () => Buffer.from("data") };
  const settings = { tesseractPath: "/tools with spaces/tesseract;not-a-shell",
    pdftotextPath: "/tools with spaces/pdftotext", pdftoppmPath: "/tools with spaces/pdftoppm" };
  ocr.configureOcr(vault, settings);
  assert.equal(await ocr.extractFileText(vault, { path: "scanned.pdf" }), "recognized text");
  assert.deepEqual(calls.map(call => call.command), [settings.pdftotextPath, settings.pdftoppmPath, settings.tesseractPath]);
  assert.ok(calls.every(call => call.options.shell === false));
  assert.deepEqual(calls[2].argv, ["stdin", "stdout", "-l", "eng"]);
  settings.tesseractPath = "";
  await ocr.extractFileText(vault, { path: "image.png" });
  assert.equal(calls.at(-1).command, "tesseract");
  await ocr.testOcrTools(settings);
  assert.deepEqual(calls.slice(-3).map(call => [call.command, call.argv]),
    [["tesseract", ["--version"]], [settings.pdftotextPath, ["-v"]], [settings.pdftoppmPath, ["-v"]]]);
});

test("path validation handles platform paths and rejects malformed configurations", () => {
  assert.equal(ocr.ocrCommand({}, "tesseract"), "tesseract");
  assert.equal(ocr.ocrCommand({ tesseractPath: "/Applications/My Tools/tesseract" }, "tesseract", "darwin"), "/Applications/My Tools/tesseract");
  for (const value of ["C:\\Program Files\\OCR\\tesseract.exe", "\\\\server\\share\\OCR\\tesseract.exe"]) {
    assert.equal(ocr.ocrCommand({ tesseractPath: value }, "tesseract", "win32"), value);
  }
  for (const value of ["relative.exe", "C:relative.exe", "\\relative.exe", "C:\\tools\\run.cmd", "C:\\tools\\run.BAT", "C:\\bad\0.exe", null]) {
    assert.throws(() => ocr.ocrCommand({ tesseractPath: value }, "tesseract", "win32"), /absolute path/);
  }
});
