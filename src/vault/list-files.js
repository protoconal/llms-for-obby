const { isArchivePath } = require("./archive-path");

const DEFAULT_LIST_LIMIT = 200;

function normalizeDirectoryPath(rawPath = "") {
  if (typeof rawPath !== "string" || rawPath.length > 1000 || rawPath.includes("\0") || rawPath.includes("\\")) {
    throw new Error("Invalid vault folder path.");
  }
  const trimmed = rawPath.replace(/^\/+|\/+$/g, "");
  if (!trimmed || trimmed === ".") return "";
  const segments = trimmed.split("/");
  if (segments.some(segment => !segment || segment === "." || segment === "..")) {
    throw new Error("Invalid vault folder path.");
  }
  return segments.join("/");
}

function isExcludedPath(path, configDir) {
  if (typeof path !== "string") return true;
  if (isArchivePath(path)) return true;
  if (configDir && (path === configDir || path.startsWith(configDir + "/"))) return true;
  return false;
}

function isFolder(entry) {
  return Boolean(entry && typeof entry === "object" && Array.isArray(entry.children));
}

function comparePaths(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function relativePath(fullPath, prefix) {
  const clean = fullPath.replace(/^\/+/, "");
  return prefix && clean.startsWith(prefix) ? clean.slice(prefix.length) : clean;
}

function visibleChildren(folder, configDir) {
  return (folder.children || [])
    .filter(child => child && typeof child.path === "string" && !isExcludedPath(child.path, configDir))
    .sort((a, b) => comparePaths(a.path, b.path));
}

function resolveFolder(vault, normalizedPath) {
  if (!vault || typeof vault !== "object") throw new Error("Vault is unavailable.");
  if (!normalizedPath) {
    const root = vault.getRoot();
    if (isFolder(root)) return root;
    throw new Error("The requested vault folder is unavailable.");
  }
  const entry = vault.getAbstractFileByPath(normalizedPath);
  if (!entry) throw new Error("The requested vault folder does not exist.");
  if (!isFolder(entry)) throw new Error("The requested vault path is not a folder.");
  return entry;
}

function listFiles(vault, directoryPath = "", { recursive = false, limit = DEFAULT_LIST_LIMIT } = {}) {
  const normalizedPath = normalizeDirectoryPath(directoryPath);
  const configDir = vault?.configDir;
  if (normalizedPath && isExcludedPath(normalizedPath, configDir)) {
    throw new Error("The requested vault folder is unavailable.");
  }
  const folder = resolveFolder(vault, normalizedPath);
  const prefix = normalizedPath ? `${normalizedPath}/` : "";
  const entries = [];
  let truncated = false;

  if (!recursive) {
    for (const child of visibleChildren(folder, configDir)) {
      if (entries.length >= limit) {
        truncated = true;
        break;
      }
      const rel = relativePath(child.path, prefix);
      entries.push(isFolder(child) ? `${rel}/` : rel);
    }
    return { path: normalizedPath, recursive: false, entries, truncated };
  }

  const walk = current => {
    for (const child of visibleChildren(current, configDir)) {
      if (entries.length >= limit) {
        truncated = true;
        return;
      }
      if (isFolder(child)) {
        const grandchildren = visibleChildren(child, configDir);
        if (grandchildren.length) {
          walk(child);
          if (truncated) return;
        } else {
          entries.push(`${relativePath(child.path, prefix)}/`);
        }
      } else {
        entries.push(relativePath(child.path, prefix));
      }
    }
  };
  walk(folder);
  return { path: normalizedPath, recursive: true, entries, truncated };
}

module.exports = { DEFAULT_LIST_LIMIT, listFiles, normalizeDirectoryPath };
