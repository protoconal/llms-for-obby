function diagnostic(event, details = {}, failure = false) {
  const fields = Object.entries(details).filter(([, value]) =>
    typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)));
  const suffix = fields.length ? ` ${JSON.stringify(Object.fromEntries(fields))}` : "";
  console[failure ? "error" : "info"](`[LLMs for Obsidian] ${event}${suffix}`);
}

function failureDetails(error) {
  const match = typeof error?.message === "string" && error.message.match(/\bHTTP (\d{3})\b/);
  return match ? { httpStatus: Number(match[1]) } : {};
}

module.exports = { diagnostic, failureDetails };
