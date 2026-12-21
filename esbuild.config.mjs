import { copyFileSync, readFileSync } from "node:fs";
import esbuild from "esbuild";
import sveltePlugin from "esbuild-svelte";

const { id } = JSON.parse(readFileSync("manifest.json", "utf8"));

// re2-wasm locates re2.wasm from __dirname, which inside Obsidian is Obsidian's own electron.asar rather than the
// plugin folder. Resolve it from the plugin folder when running in Obsidian; tests and Node keep using __dirname.
const re2PluginDirectory = {
  name: "re2-plugin-directory",
  setup(build) {
    build.onLoad({ filter: /re2-wasm[\\/]build[\\/]wasm[\\/]re2\.js$/ }, args => {
      const original = "scriptDirectory = __dirname + '/';";
      const source = readFileSync(args.path, "utf8");
      if (!source.includes(original)) throw new Error("re2-wasm changed; update the plugin directory rewrite in esbuild.config.mjs.");
      const pluginDirectory = `(() => { try { const a = globalThis.app; return a.vault.adapter.getBasePath() + "/" + a.vault.configDir + "/plugins/${id}"; } catch (_) { return __dirname; } })()`;
      return { contents: source.replace(original, `scriptDirectory = ${pluginDirectory} + '/';`), loader: "js" };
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
  plugins: [sveltePlugin({ compilerOptions: { css: "injected" } }), re2PluginDirectory],
  outfile: "main.js"
});

copyFileSync("node_modules/re2-wasm/build/wasm/re2.wasm", "re2.wasm");
for (const file of ["7zz.umd.js", "7zz.wasm", "License.txt", "unRarLicense.txt"]) {
  copyFileSync(`node_modules/7z-wasm/${file}`, `7z-${file}`);
}
