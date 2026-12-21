import { readFileSync } from "node:fs";
import esbuild from "esbuild";
import sveltePlugin from "esbuild-svelte";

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
  conditions: ["svelte", "browser"],
  mainFields: ["svelte", "browser", "module", "main"],
  plugins: [sveltePlugin({ compilerOptions: { css: "injected" } }), re2EmbeddedWasm],
  outfile: "main.js"
});
