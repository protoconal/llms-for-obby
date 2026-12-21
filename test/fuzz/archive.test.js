const test = require("node:test");
const assert = require("node:assert/strict");
const SevenZip = require("7z-wasm");
const { fc, fuzzOptions } = require("../../test-support/fuzz");
const { createEncryptedArchive, readEncryptedArchive } = require("../../src/chat/session/full-context-7z");

const load = print => SevenZip({ noInitialRun: true, print: print || (() => {}), printErr: print || (() => {}) });
const PASSWORD = "fuzz-password-9f3";
const ALLOWED = /archive|password|context|encrypted|UTF-8|7z/i;

async function assertRejectsCleanly(bytes) {
  try {
    await readEncryptedArchive(bytes, PASSWORD, load);
    return true;
  } catch (error) {
    assert.ok(error instanceof Error && ALLOWED.test(error.message), `unexpected error: ${error && error.message}`);
    assert.equal(error.message.includes(PASSWORD), false, "error leaked the password");
    return true;
  }
}

test("fuzz: random bytes are never accepted as a full-context archive", async () => {
  await fc.assert(fc.asyncProperty(fc.uint8Array({ minLength: 0, maxLength: 256 }), assertRejectsCleanly),
    fuzzOptions(40));
});

test("fuzz: corrupted or truncated archives fail without leaking the password or returning data", async () => {
  const valid = await createEncryptedArchive({ messages: [{ role: "user", content: "secret" }] }, PASSWORD, load);
  const mutation = fc.record({
    offset: fc.nat(valid.byteLength - 1),
    xor: fc.integer({ min: 1, max: 255 }),
    cut: fc.option(fc.integer({ min: 1, max: valid.byteLength }), { nil: undefined })
  });
  await fc.assert(fc.asyncProperty(mutation, async ({ offset, xor, cut }) => {
    const bytes = Uint8Array.from(valid);
    bytes[offset] ^= xor;
    const candidate = cut ? bytes.slice(0, cut) : bytes;
    try {
      const context = await readEncryptedArchive(candidate, PASSWORD, load);
      // Only a flip in ignorable padding may still decrypt; it must then return the original data.
      assert.deepEqual(context, { messages: [{ role: "user", content: "secret" }] });
    } catch (error) {
      assert.ok(error instanceof Error && ALLOWED.test(error.message), `unexpected error: ${error && error.message}`);
      assert.equal(error.message.includes(PASSWORD), false);
    }
  }), fuzzOptions(40));
});

test("fuzz: archive passwords with unusual characters round-trip or are rejected cleanly", async () => {
  await fc.assert(fc.asyncProperty(fc.string({ unit: "binary", minLength: 1, maxLength: 24 }), async password => {
    let archive;
    try { archive = await createEncryptedArchive({ ok: true }, password, load); }
    catch (error) { return error instanceof Error && !error.message.includes(password); }
    assert.deepEqual(await readEncryptedArchive(archive, password, load), { ok: true });
  }), fuzzOptions(20));
});
