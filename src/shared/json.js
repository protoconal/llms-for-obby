// Recursively freezes a JSON-compatible value and returns it.
function freezeJson(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}

module.exports = { freezeJson };
