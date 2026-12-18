const ARCHIVE_FOLDER = "LLM Chat Archives";

function isArchivePath(path) {
  return typeof path === "string" && (path === ARCHIVE_FOLDER || path.startsWith(ARCHIVE_FOLDER + "/"));
}

module.exports = { ARCHIVE_FOLDER, isArchivePath };
