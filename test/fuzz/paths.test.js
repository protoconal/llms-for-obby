const test = require("node:test");
const assert = require("node:assert/strict");
const { fc, fuzzOptions, hostileString } = require("../../test-support/fuzz");
const { normalizeDirectoryPath } = require("../../src/vault/list-files");
const { isArchivePath } = require("../../src/vault/archive-path");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const { validateSkillName } = requireWithMocks("src/vault/skills", { obsidian: createObsidianMock() });

test("fuzz: normalized vault folders never contain traversal, absolute or control segments", () => {
  fc.assert(fc.property(hostileString, raw => {
    let result;
    try { result = normalizeDirectoryPath(raw); }
    catch (error) { return error instanceof Error && error.message === "Invalid vault folder path."; }
    return !result.includes("\0") && !result.includes("\\") && !result.startsWith("/") &&
      result.split("/").every(segment => segment !== ".." && segment !== "." && (result === "" || segment !== ""));
  }), fuzzOptions());
});

test("fuzz: normalizeDirectoryPath rejects non-string input", () => {
  fc.assert(fc.property(fc.anything().filter(value => typeof value !== "string" && value !== undefined), value => {
    assert.throws(() => normalizeDirectoryPath(value), /Invalid vault folder path/);
  }), fuzzOptions(200));
});

test("fuzz: skill names that validate cannot address another folder", () => {
  fc.assert(fc.property(hostileString, raw => {
    let name;
    try { name = validateSkillName(raw); }
    catch (error) { return error instanceof Error; }
    return !/[/\\\0]/.test(name) && !name.includes("..") && name.length > 0 && name.length <= 100;
  }), fuzzOptions());
});

test("fuzz: archive path detection never throws and only accepts the archive folder", () => {
  fc.assert(fc.property(fc.anything(), value => {
    const result = isArchivePath(value);
    return typeof result === "boolean" && (!result || typeof value === "string");
  }), fuzzOptions(200));
});
