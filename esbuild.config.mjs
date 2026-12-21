import { readFileSync } from "node:fs";
import esbuild from "esbuild";
import sveltePlugin from "esbuild-svelte";

// Release builds set LLMS_BIN_MANIFEST_SHA256 to the hash of bin-checksums.json so the plugin can authenticate the
// checksum manifest for the binaries it runs (src/retrieval/binary-integrity.js).
const manifestHash = process.env.LLMS_BIN_MANIFEST_SHA256;
if (manifestHash !== undefined && !/^[0-9a-f]{64}$/.test(manifestHash)) {
  throw new Error("LLMS_BIN_MANIFEST_SHA256 must be a lowercase SHA-256 hex digest.");
}

// A single main.js serves every platform in the Community release, so its build can instead set
// LLMS_BIN_MANIFEST_HASHES to a JSON object mapping "<process.platform>-<process.arch>" to that platform's manifest hash.
let manifestHashes;
if (process.env.LLMS_BIN_MANIFEST_HASHES !== undefined) {
  manifestHashes = JSON.parse(process.env.LLMS_BIN_MANIFEST_HASHES);
  const valid = manifestHashes && typeof manifestHashes === "object" && !Array.isArray(manifestHashes) &&
    Object.entries(manifestHashes).every(([key, hash]) => /^(?:linux|darwin|win32)-(?:x64|arm64)$/.test(key) && /^[0-9a-f]{64}$/.test(hash));
  if (!valid) throw new Error("LLMS_BIN_MANIFEST_HASHES must map platform-arch keys to lowercase SHA-256 hex digests.");
}

// The Community plugin installer delivers only main.js, manifest.json and styles.css, so re2.wasm is embedded in the
// bundle instead of being read from beside it.
const re2EmbeddedWasm = {
  name: "re2-embedded-wasm",
  setup(build) {
    build.onLoad({ filter: /re2-wasm[\\/]build[\\/]wasm[\\/]re2\.js$/ }, args => {
      const original = "var wasmBinary;";
      const source = readFileSync(args.path, "utf8");
      if (source.split(original).length !== 2) throw new Error("re2-wasm changed; update the embedded wasm rewrite in esbuild.config.mjs.");
      const wasm = readFileSync(args.path.replace(/re2\.js$/, "re2.wasm")).toString("base64");
      return { contents: source.replace(original, () => `var wasmBinary = Buffer.from("${wasm}", "base64");`), loader: "js" };
    });
  }
};

await esbuild.build({
  entryPoints: ["src/main.js"],
  bundle: true,
  // Identifiers and names stay readable for stack traces while whitespace and syntax minification shrink the loaded source.
  minifyWhitespace: true,
  minifySyntax: true,
  keepNames: true,
  platform: "node",
  format: "cjs",
  external: ["obsidian", "sqlite-vec"],
  define: {
    ...(manifestHash && { __BIN_MANIFEST_SHA256__: JSON.stringify(manifestHash) }),
    ...(manifestHashes && { __BIN_MANIFEST_HASHES__: JSON.stringify(manifestHashes) })
  },
  conditions: ["svelte", "browser"],
  mainFields: ["svelte", "browser", "module", "main"],
  plugins: [sveltePlugin({ compilerOptions: { css: "injected" } }), re2EmbeddedWasm],
  outfile: "main.js"
});
