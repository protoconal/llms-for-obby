const { EXTERNAL_ARGS_BYTE_LIMIT } = require("../../shared/constants");

function displayExternalArgs(args) {
  try {
    const json = JSON.stringify(args);
    return typeof json === "string" && new TextEncoder().encode(json).length <= EXTERNAL_ARGS_BYTE_LIMIT ? json : null;
  } catch (_) {
    return null;
  }
}

function displayToolArgs(args) {
  if (args === undefined || args === null) return "";
  if (typeof args === "string") return `Query: ${args.length > 500 ? args.slice(0, 500) + "…" : args}`;
  if (typeof args === "object" && !Array.isArray(args) && typeof args.path === "string") {
    if (typeof args.recursive === "boolean") {
      const folder = args.path || "/";
      return args.recursive ? `Folder: ${folder} (recursive)` : `Folder: ${folder}`;
    }
    return args.offset > 0 ? `File: ${args.path} (offset ${args.offset})` : `File: ${args.path}`;
  }
  return displayExternalArgs(args) || "";
}

function toolTrace(args) {
  const display = displayToolArgs(args);
  if (!display) return "";
  const singleLine = display.replace(/\s+/g, " ").trim();
  const bounded = singleLine.length > 120 ? singleLine.slice(0, 119) + "…" : singleLine;
  return ` (${bounded})`;
}

module.exports = { displayExternalArgs, displayToolArgs, toolTrace };
