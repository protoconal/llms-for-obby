const test = require("node:test");
const assert = require("node:assert/strict");
const { PALETTE, defaultRuleColor, hashId, ruleColor, sanitizeRuleColors } = require("../../src/settings/rule-colors");
const { DARK_TEXT, LIGHT_TEXT, contrastRatio, readableTextColor } = require("../../src/shared/color-contrast");

test("a rule's default colour depends only on its ID: same ID, same colour, in any order or list", () => {
  const ids = ["email-address", "phone", "national-id", "custom-1700000000000-abc123", "é-ünïcode", ""];
  const first = ids.map(defaultRuleColor);
  assert.deepEqual([...ids].reverse().map(defaultRuleColor).reverse(), first);
  assert.deepEqual(ids.map(id => ruleColor({}, id)), first);
  assert.deepEqual(ids.map(id => ruleColor(undefined, id)), first);
  assert.ok(first.every(color => PALETTE.includes(color)));
  // Pinned values: these must not change between releases, or every rule's colour would silently change.
  assert.deepEqual(["email-address", "phone", "national-id"].map(defaultRuleColor), ["#ec4899", "#06b6d4", "#22c55e"]);
});

test("the ID hash is FNV-1a (32 bit), checked against the published test vectors", () => {
  assert.equal(hashId(""), 0x811c9dc5);
  assert.equal(hashId("a"), 0xe40c292c);
  assert.equal(hashId("foobar"), 0xbf9cf968);
});

test("the default palette spreads ordinary rule IDs over several colours", () => {
  const colors = new Set(Array.from({ length: 60 }, (_, index) => defaultRuleColor(`rule-${index}`)));
  assert.ok(colors.size >= 4, `only ${colors.size} distinct colours`);
});

test("a chosen colour wins, is normalised, and invalid stored values fall back to the default", () => {
  assert.equal(ruleColor({ phone: "#AABBCC" }, "phone"), "#aabbcc");
  for (const bad of ["red", "#abc", "#gggggg", "#aabbccdd", 5, null, {}]) {
    assert.equal(ruleColor({ phone: bad }, "phone"), defaultRuleColor("phone"));
  }
  assert.equal(ruleColor({ other: "#aabbcc" }, "phone"), defaultRuleColor("phone"));
  assert.equal(ruleColor({}, "__proto__"), defaultRuleColor("__proto__"));
  assert.equal(ruleColor(JSON.parse('{"__proto__":"#112233"}'), "__proto__"), "#112233");
});

test("stored colour maps are sanitised to #rrggbb strings", () => {
  assert.deepEqual(sanitizeRuleColors({ a: "#ABCDEF", b: "nope", c: 3, d: "#123" }), { a: "#abcdef" });
  for (const bad of [undefined, null, [], "x", 5]) assert.deepEqual(sanitizeRuleColors(bad), {});
});

test("rule names stay readable on any colour: black or white by WCAG contrast, and every palette colour reaches AA", () => {
  assert.equal(readableTextColor("#ffffff"), DARK_TEXT);
  assert.equal(readableTextColor("#000000"), LIGHT_TEXT);
  assert.equal(readableTextColor("#ffff00"), DARK_TEXT);
  assert.equal(readableTextColor("#0000ff"), LIGHT_TEXT);
  assert.equal(Math.round(contrastRatio("#000000", "#ffffff")), 21);
  assert.throws(() => readableTextColor("red"), /#rrggbb/);
  for (let r = 0; r <= 255; r += 51) for (let g = 0; g <= 255; g += 51) for (let b = 0; b <= 255; b += 51) {
    const hex = `#${[r, g, b].map(value => value.toString(16).padStart(2, "0")).join("")}`;
    const chosen = readableTextColor(hex);
    const other = chosen === DARK_TEXT ? LIGHT_TEXT : DARK_TEXT;
    assert.ok(contrastRatio(hex, chosen) >= contrastRatio(hex, other), hex);
    assert.ok(contrastRatio(hex, chosen) >= 4.5, `${hex} cannot reach AA with black or white`);
  }
  for (const color of PALETTE) assert.ok(contrastRatio(color, readableTextColor(color)) >= 4.5, color);
});
