// Colours that identify privacy rules in Settings and in the approval prompt. They are display preferences, kept in
// their own setting (piiRuleColors, a map of rule ID to #rrggbb) and deliberately not part of the privacy-rule schema:
// they are not validated with the rules, and are not written to or read from exported rule files.
const PALETTE = Object.freeze(["#e0832e", "#3b82f6", "#a855f7", "#22c55e", "#ec4899", "#06b6d4"]);
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

// FNV-1a, 32 bit. The default colour is a pure function of the rule ID, so a rule has the same colour whatever its
// position, on every device, and across imports and reorderings.
function hashId(id) {
  let hash = 0x811c9dc5;
  for (const unit of String(id)) {
    for (const byte of Buffer.from(unit, "utf8")) {
      hash ^= byte;
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
  }
  return hash >>> 0;
}

function defaultRuleColor(ruleId) {
  return PALETTE[hashId(ruleId) % PALETTE.length];
}

// The chosen colour for a rule, or its deterministic default.
function ruleColor(colors, ruleId) {
  const chosen = colors && typeof colors === "object" && Object.hasOwn(colors, ruleId) ? colors[ruleId] : undefined;
  return typeof chosen === "string" && COLOR_PATTERN.test(chosen) ? chosen.toLowerCase() : defaultRuleColor(ruleId);
}

// A copy of a stored colour map without anything that is not a #rrggbb string.
function sanitizeRuleColors(colors) {
  const clean = {};
  if (colors && typeof colors === "object" && !Array.isArray(colors)) {
    for (const [id, value] of Object.entries(colors)) {
      if (typeof value === "string" && COLOR_PATTERN.test(value)) clean[id] = value.toLowerCase();
    }
  }
  return clean;
}

module.exports = { PALETTE, defaultRuleColor, hashId, ruleColor, sanitizeRuleColors };
