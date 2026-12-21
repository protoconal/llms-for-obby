const test = require("node:test");
const assert = require("node:assert/strict");
const SevenZip = require("7z-wasm");
const { createEncryptedArchive, readEncryptedArchive } = require("../../src/chat/session/full-context-7z");

const load = print => SevenZip({ noInitialRun: true, print: print || (() => {}), printErr: print || (() => {}) });

test("full-context 7z encrypts names and data and round-trips with a password", async () => {
  const context = { messages: [{ role: "assistant", content: "private test text", turnId: "turn-1" }] };
  const archive = await createEncryptedArchive(context, "test-password", load);
  assert.equal(Buffer.from(archive).includes(Buffer.from("private test text")), false);
  assert.equal(Buffer.from(archive).includes(Buffer.from("context.json")), false);
  assert.deepEqual(await readEncryptedArchive(archive, "test-password", load), context);
  await assert.rejects(readEncryptedArchive(archive, "wrong-password", load), /password|integrity/i);
  await assert.rejects(createEncryptedArchive(context, "", load), /password/i);
});

test("full-context import rejects unencrypted or unexpected archive entries", async () => {
  const zip = await load();
  zip.FS.writeFile("context.json", "{}");
  zip.callMain(["a", "-t7z", "plain.7z", "context.json"]);
  await assert.rejects(readEncryptedArchive(zip.FS.readFile("plain.7z"), "test-password", load), /encrypted/i);

  zip.FS.writeFile("extra.txt", "extra");
  zip.callMain(["a", "-t7z", "-mhe=on", "-ptest-password", "extra.7z", "context.json", "extra.txt"]);
  await assert.rejects(readEncryptedArchive(zip.FS.readFile("extra.7z"), "test-password", load), /exactly one/i);
});
