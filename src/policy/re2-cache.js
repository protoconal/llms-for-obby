const { RE2 } = require("re2-wasm");

// RE2 instances live in a fixed 16 MiB wasm heap and are never garbage collected, so compiled patterns are
// shared and the least recently used ones are explicitly released.
const MAX_CACHED = 256;
const cache = new Map();

// Returns a shared global, unicode RE2. Callers must reset `lastIndex` before use and finish with it synchronously.
function compiledRe2(pattern) {
  let regex = cache.get(pattern);
  if (regex) {
    cache.delete(pattern);
  } else {
    regex = new RE2(pattern, "gu");
    if (cache.size >= MAX_CACHED) {
      const [oldest, evicted] = cache.entries().next().value;
      cache.delete(oldest);
      evicted.wrapper.delete();
    }
  }
  cache.set(pattern, regex);
  return regex;
}

module.exports = { compiledRe2 };
