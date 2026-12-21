const fc = require("fast-check");

// FUZZ_SEED reproduces a failure reported by fast-check; FUZZ_RUNS lets scheduled jobs search deeper.
function fuzzOptions(defaultRuns = 500) {
  const options = { numRuns: Number(process.env.FUZZ_RUNS) || defaultRuns };
  if (process.env.FUZZ_SEED) options.seed = Number(process.env.FUZZ_SEED);
  return options;
}

// Strings biased toward path, regex, control and unicode edge cases that ordinary random strings rarely produce.
const hostileString = fc.oneof(
  fc.string({ unit: "binary", maxLength: 80 }),
  fc.array(fc.constantFrom("..", ".", "/", "\\", "\0", "%2e", "%2f", "a", " ", "\u202e", "\ud800", "é", "~", ":"),
    { maxLength: 12 }).map(parts => parts.join("")),
  fc.constantFrom("../x", "a/../../b", "/etc/passwd", "C:\\Windows", "..\\x", "a\0b", "__proto__", "constructor")
);

module.exports = { fc, fuzzOptions, hostileString };
