const { spawn } = require("node:child_process");
const path = require("node:path");
const { isArchivePath } = require("./archive-path");

const BINARY_EXTENSIONS = new Set(["pdf", "png", "jpg", "jpeg"]);
const MAX_BYTES = 64 * 1024 * 1024;
const TIMEOUT_MS = 120000;
const ocrSettings = new WeakMap();
const OCR_TOOLS = {
  tesseract: { key: "tesseractPath", versionArgs: ["--version"] },
  pdftotext: { key: "pdftotextPath", versionArgs: ["-v"] },
  pdftoppm: { key: "pdftoppmPath", versionArgs: ["-v"] }
};

function configureOcr(vault, settings) {
  if (vault) ocrSettings.set(vault, settings);
}

function ocrCommand(settings, tool, platform = process.platform) {
  const value = settings?.[OCR_TOOLS[tool].key];
  if (value === undefined || value === "") return tool;
  const absolute = typeof value === "string" && (platform === "win32"
    ? /^(?:[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+[\\/])/i.test(value)
    : path.posix.isAbsolute(value));
  if (typeof value !== "string" || value.includes("\0") ||
      !absolute ||
      (platform === "win32" && /\.(?:bat|cmd)$/i.test(value))) {
    throw new Error(`${tool} executable path must be an absolute path${platform === "win32" ? " to an executable (not a .bat or .cmd file)" : ""}.`);
  }
  return value;
}

async function testOcrTools(settings) {
  for (const [tool, { versionArgs }] of Object.entries(OCR_TOOLS)) {
    await runLocalTool(ocrCommand(settings, tool), versionArgs, Buffer.alloc(0));
  }
}

function isSupportedFile(file, includeBinaryFiles = false) {
  if (!file || typeof file.path !== "string" || isArchivePath(file.path)) return false;
  const extension = (file.extension || file.path.split(".").pop()).toLowerCase();
  return extension === "md" || (includeBinaryFiles && BINARY_EXTENSIONS.has(extension));
}

function vaultFiles(vault, includeBinaryFiles = false) {
  return (includeBinaryFiles ? vault.getFiles() : vault.getMarkdownFiles())
    .filter(file => isSupportedFile(file, includeBinaryFiles));
}

function runLocalTool(command, args, input) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { shell: false, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      reject(new Error(`Could not run ${command}: ${error.message}`));
      return;
    }
    const chunks = [];
    let size = 0;
    let failure = null;
    const timer = setTimeout(() => {
      failure = new Error(`${command} timed out while extracting file text.`);
      child.kill();
    }, TIMEOUT_MS);
    child.stdout.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BYTES) {
        failure = new Error(`${command} output exceeded the extraction size limit.`);
        child.kill();
      } else chunks.push(chunk);
    });
    child.stderr.resume();
    child.stdin.on("error", error => {
      if (error.code !== "EPIPE") failure = error;
    });
    child.on("error", error => {
      clearTimeout(timer);
      reject(new Error(`Could not run ${command}: ${error.message}`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`${command} failed during text extraction (${signal || `exit ${code}`}).`));
      else resolve(Buffer.concat(chunks));
    });
    child.stdin.end(input);
  });
}

const ocrCache = new WeakMap();
const OCR_CACHE_CHARS = 32 * 1024 * 1024;

// Extracted PDF and image text, keyed by path and the file's modified time and size, so repeated searches, reads and
// indexing runs do not run OCR on the same unchanged file again. Bounded by total characters; oldest entries go first.
function cachedExtraction(vault, file) {
  const entry = ocrCache.get(vault)?.entries.get(file.path);
  return entry && file.stat && entry.mtime === file.stat.mtime && entry.size === file.stat.size ? entry.text : undefined;
}

function rememberExtraction(vault, file, text) {
  if (!file.stat || text.length > OCR_CACHE_CHARS) return;
  let cache = ocrCache.get(vault);
  if (!cache) ocrCache.set(vault, cache = { entries: new Map(), chars: 0 });
  const previous = cache.entries.get(file.path);
  if (previous) { cache.chars -= previous.text.length; cache.entries.delete(file.path); }
  cache.entries.set(file.path, { mtime: file.stat.mtime, size: file.stat.size, text });
  cache.chars += text.length;
  for (const [path, entry] of cache.entries) {
    if (cache.chars <= OCR_CACHE_CHARS) break;
    cache.chars -= entry.text.length;
    cache.entries.delete(path);
  }
}

async function extractFileText(vault, file) {
  const extension = (file.extension || file.path.split(".").pop()).toLowerCase();
  if (extension === "md") return vault.cachedRead(file);
  if (!BINARY_EXTENSIONS.has(extension)) throw new Error("Unsupported file type for text extraction.");
  if (file.stat?.size > MAX_BYTES) throw new Error("File exceeds the 64 MiB text extraction limit.");
  const cached = cachedExtraction(vault, file);
  if (cached !== undefined) return cached;
  const text = await extractBinaryText(vault, file, extension);
  rememberExtraction(vault, file, text);
  return text;
}

async function extractBinaryText(vault, file, extension) {
  const bytes = Buffer.from(await vault.readBinary(file));
  if (bytes.length > MAX_BYTES) throw new Error("File exceeds the 64 MiB text extraction limit.");
  const settings = ocrSettings.get(vault);
  if (extension !== "pdf") return (await runLocalTool(ocrCommand(settings, "tesseract"), ["stdin", "stdout", "-l", "eng"], bytes)).toString("utf8");
  const text = (await runLocalTool(ocrCommand(settings, "pdftotext"), ["-layout", "-", "-"], bytes)).toString("utf8");
  const pages = text.endsWith("\f") ? text.slice(0, -1).split("\f") : text.split("\f");
  for (let index = 0; index < pages.length; index++) {
    if (pages[index].trim()) continue;
    const page = String(index + 1);
    const image = await runLocalTool(ocrCommand(settings, "pdftoppm"), ["-f", page, "-l", page, "-r", "150", "-png", "-singlefile", "-"], bytes);
    pages[index] = (await runLocalTool(ocrCommand(settings, "tesseract"), ["stdin", "stdout", "-l", "eng"], image)).toString("utf8");
  }
  return pages.join("\n\n");
}

module.exports = { configureOcr, extractFileText, isSupportedFile, ocrCommand, testOcrTools, vaultFiles };
