const test = require("node:test");
const assert = require("node:assert/strict");
const { fc, fuzzOptions } = require("../../test-support/fuzz");
const { createArchive, readArchive } = require("../../src/chat/session/full-context-zip");

const ALLOWED = /zip archive|context\.json|UTF-8 JSON|integrity/;

function assertRejectsCleanly(bytes, original) {
  try {
    // Only changes to ignorable metadata may still be accepted, and then the data must be unchanged.
    assert.deepEqual(readArchive(bytes), original);
  } catch (error) {
    assert.ok(error instanceof Error && !(error instanceof assert.AssertionError) && ALLOWED.test(error.message), `unexpected error: ${error && error.message}`);
  }
  return true;
}

test("fuzz: random bytes are never accepted as a full-context archive", () => {
  fc.assert(fc.property(fc.uint8Array({ minLength: 0, maxLength: 256 }), bytes => {
    assert.throws(() => readArchive(bytes), ALLOWED);
    return true;
  }), fuzzOptions(40));
});

test("fuzz: corrupted or truncated archives never return altered data", () => {
  const context = { messages: [{ role: "user", content: "text ".repeat(50) }] };
  const valid = createArchive(context);
  const mutation = fc.record({
    offset: fc.nat(valid.byteLength - 1),
    xor: fc.integer({ min: 1, max: 255 }),
    cut: fc.option(fc.integer({ min: 1, max: valid.byteLength }), { nil: undefined })
  });
  fc.assert(fc.property(mutation, ({ offset, xor, cut }) => {
    const bytes = Uint8Array.from(valid);
    bytes[offset] ^= xor;
    return assertRejectsCleanly(cut ? bytes.slice(0, cut) : bytes, context);
  }), fuzzOptions(40));
});

test("fuzz: arbitrary JSON values round-trip", () => {
  fc.assert(fc.property(fc.jsonValue(), value => {
    assert.deepEqual(readArchive(createArchive(value)), JSON.parse(JSON.stringify(value)));
  }), fuzzOptions(20));
});
