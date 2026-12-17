function diagnostic(event, details = {}, failure = false) {
  const fields = Object.entries(details).filter(([, value]) =>
    typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)));
  const suffix = fields.length ? ` ${JSON.stringify(Object.fromEntries(fields))}` : "";
  console[failure ? "error" : "info"](`[LLMs for Obsidian] ${event}${suffix}`);
}

function failureDetails(error) {
  const message = typeof error?.message === "string" ? error.message : "";
  const match = message.match(/\bHTTP (\d{3})\b/);
  return {
    ...(match && { httpStatus: Number(match[1]) }),
    ...(/SQLite|sqlite-vec/i.test(message) && { sqliteFailure: true }),
    ...(/different embedding provider|embedding dimensions do not match/i.test(message) && { embeddingMismatch: true }),
    ...(/invalid vectors/i.test(message) && { invalidVectors: true }),
    ...(/permission denied|EACCES|EPERM/i.test(message) && { permissionDenied: true }),
    ...(/timed? ?out|ETIMEDOUT/i.test(message) && { timedOut: true })
  };
}

module.exports = { diagnostic, failureDetails };
