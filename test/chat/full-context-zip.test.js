const test = require("node:test");
const assert = require("node:assert/strict");
const { zipSync, unzipSync, strFromU8 } = require("fflate");
const { createArchive, readArchive } = require("../../src/chat/session/full-context-zip");

const encode = text => new TextEncoder().encode(text);

test("full-context zip is a regular zip with one context.json that round-trips", () => {
  const context = { messages: [{ role: "assistant", content: "test text", turnId: "turn-1" }] };
  const archive = createArchive(context);
  assert.deepEqual(JSON.parse(strFromU8(unzipSync(archive)["context.json"])), context);
  assert.deepEqual(readArchive(archive), context);
});

test("full-context import rejects unexpected archive contents", () => {
  assert.throws(() => readArchive(zipSync({ "other.json": encode("{}") })), /exactly one context\.json/);
  assert.throws(() => readArchive(zipSync({ "context.json": encode("{}"), "extra.txt": encode("x") })), /exactly one context\.json/);
  assert.throws(() => readArchive(zipSync({ "../context.json": encode("{}") })), /exactly one context\.json/);
  assert.throws(() => readArchive(new Uint8Array(0)), /Invalid zip/);
});

test("full-context import rejects oversized or malformed context without exposing its content", () => {
  assert.throws(() => readArchive(zipSync({ "context.json": new Uint8Array(33 * 1024 * 1024) })), /at most 32 MiB/);
  assert.throws(() => readArchive(zipSync({ "context.json": encode("secret {") })), error =>
    /not valid UTF-8 JSON/.test(error.message) && !error.message.includes("secret"));
  assert.throws(() => readArchive(zipSync({ "context.json": new Uint8Array([0xff, 0xfe]) })), /not valid UTF-8 JSON/);
});

test("full-context import detects corrupted archive data", () => {
  const archive = createArchive({ messages: [{ role: "user", content: "stored text" }] });
  const stored = zipSync({ "context.json": encode(JSON.stringify({ messages: [] })) }, { level: 0 });
  const offset = Buffer.from(stored).indexOf("messages");
  stored[offset] ^= 1;
  assert.throws(() => readArchive(stored), /integrity check/);
  assert.deepEqual(readArchive(archive), { messages: [{ role: "user", content: "stored text" }] });
});
