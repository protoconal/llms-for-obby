#!/usr/bin/env node
// Verifies a GitHub release the way a user gets it: download the assets, check them against SHA256SUMS (and, optionally,
// their build attestations), install them into a scratch vault as the Community installer would, load the released
// main.js, then unzip this platform's SQLite add-on over it and run the add-on's real sqlite3 and sqlite-vec through
// the released plugin. With --rebuild it also rebuilds main.js from the checked-out source and compares it with the
// release, which is what the directory's build verification does.
//
//   node scripts/verify-release.js --tag 1.2.3 [--repo owner/name] [--dir assets-dir] [--attestations] [--rebuild]
//                                  [--require-addon]
//
// Run it from a checkout of the release's tag. Assets come from `gh release download` (which also reaches draft
// releases with a GH_TOKEN that can write) or, without gh, from the public GitHub API. --dir reuses downloaded assets.
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { unzipSync } = require("fflate");
const { addonAssetName } = require("../src/retrieval/addon-release");

const LOOSE_ASSETS = ["main.js", "manifest.json", "styles.css"];
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function ghAvailable() {
  return spawnSync("gh", ["--version"], { stdio: "ignore" }).status === 0;
}

async function download(url, token, file) {
  const response = await fetch(url, { headers: { Accept: "application/octet-stream", ...(token && { Authorization: `Bearer ${token}` }) }, redirect: "follow" });
  if (!response.ok) throw new Error(`Download failed (HTTP ${response.status}): ${url}`);
  fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
}

async function fetchAssets({ repo, tag, dir, names, token }) {
  fs.mkdirSync(dir, { recursive: true });
  if (ghAvailable()) {
    const args = ["release", "download", tag, "--repo", repo, "--dir", dir, "--clobber", ...names.flatMap(name => ["--pattern", name])];
    const result = spawnSync("gh", args, { encoding: "utf8", env: { ...process.env, ...(token && { GH_TOKEN: token }) } });
    if (result.status !== 0) throw new Error(`gh release download failed: ${(result.stderr || result.stdout).trim()}`);
    return;
  }
  const response = await fetch(`https://api.github.com/repos/${repo}/releases/tags/${tag}`, {
    headers: { Accept: "application/vnd.github+json", ...(token && { Authorization: `Bearer ${token}` }) }
  });
  if (!response.ok) throw new Error(`Release ${tag} not found in ${repo} (HTTP ${response.status}). Drafts need gh and a token.`);
  const assets = (await response.json()).assets || [];
  for (const name of names) {
    const asset = assets.find(item => item.name === name);
    if (!asset) throw new Error(`Release ${tag} has no asset named ${name}.`);
    await download(asset.url, token, path.join(dir, name));
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function checkSums(dir, names) {
  const sums = new Map();
  for (const line of fs.readFileSync(path.join(dir, "SHA256SUMS"), "utf8").split(/\r?\n/)) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());
    if (match) sums.set(match[2], match[1]);
  }
  const problems = [];
  for (const name of names) {
    if (!sums.has(name)) problems.push(`${name} is not listed in SHA256SUMS`);
    else if (sha256(fs.readFileSync(path.join(dir, name))) !== sums.get(name)) problems.push(`${name} does not match SHA256SUMS`);
  }
  if (problems.length) throw new Error(problems.join("; "));
  return `${names.length} assets match SHA256SUMS`;
}

// Starts the released plugin against a scratch vault, with just enough of Obsidian stubbed for onload to run.
async function startPlugin(mainFile, vault, manifest) {
  const { createObsidianMock, requireWithMocks } = require("../test-support/obsidian-mock");
  const obsidian = createObsidianMock({ Platform: { isDesktopApp: true } });
  const Plugin = requireWithMocks(mainFile, { obsidian });
  const secrets = new Map();
  const plugin = new Plugin();
  const commands = [];
  plugin.manifest = manifest;
  plugin.app = {
    vault: { configDir: ".obsidian", adapter: { getBasePath: () => vault } },
    workspace: {},
    secretStorage: { getSecret: id => secrets.get(id) ?? null, setSecret: (id, value) => { secrets.set(id, value); } }
  };
  plugin.loadData = async () => ({});
  plugin.saveData = async () => {};
  plugin.addCommand = command => commands.push(command.id);
  for (const method of ["addSettingTab", "registerView", "addRibbonIcon"]) plugin[method] = () => {};
  await plugin.onload();
  return { plugin, commands };
}

async function verifyRelease({ tag, repo = "", dir, checkout = path.join(__dirname, ".."), attestations = false, rebuild = false,
  requireAddon = false, token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN } = {}) {
  const results = [];
  const step = async (name, run) => {
    try { results.push({ name, ok: true, detail: (await run()) || "" }); }
    catch (error) { results.push({ name, ok: false, detail: error.message }); }
  };
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "verify-release-"));
  const assets = dir || path.join(scratch, "assets");
  const source = readJson(path.join(checkout, "manifest.json"));
  const zipName = addonAssetName();
  const names = [...LOOSE_ASSETS, "SHA256SUMS", zipName];
  const vault = path.join(scratch, "vault");
  const pluginDir = path.join(vault, ".obsidian", "plugins", source.id);
  let started = null;

  try {
    if (!dir) await step("download the release assets", async () => {
      await fetchAssets({ repo, tag, dir: assets, names: [...LOOSE_ASSETS, "SHA256SUMS", zipName], token });
      return `${names.length} assets from ${repo}@${tag}`;
    });
    const have = name => fs.existsSync(path.join(assets, name));
    const present = names.filter(have);

    await step("assets match SHA256SUMS", () => checkSums(assets, present.filter(name => name !== "SHA256SUMS")));

    if (attestations) await step("assets have verified build attestations", () => {
      if (!ghAvailable()) throw new Error("the gh CLI is required to verify attestations");
      for (const name of present.filter(item => item !== "SHA256SUMS")) {
        const result = spawnSync("gh", ["attestation", "verify", path.join(assets, name), "--repo", repo], { encoding: "utf8" });
        if (result.status !== 0) throw new Error(`${name}: ${(result.stderr || result.stdout).trim()}`);
      }
      return `${present.length - 1} assets attested`;
    });

    await step("install like the Community installer (main.js, manifest.json, styles.css only)", () => {
      fs.mkdirSync(pluginDir, { recursive: true });
      for (const name of LOOSE_ASSETS) fs.copyFileSync(path.join(assets, name), path.join(pluginDir, name));
      const manifest = readJson(path.join(pluginDir, "manifest.json"));
      const problems = [];
      if (manifest.id !== source.id) problems.push(`id is ${manifest.id}, expected ${source.id}`);
      if (manifest.version !== tag) problems.push(`manifest version ${manifest.version} does not match the tag ${tag}`);
      if (readJson(path.join(checkout, "versions.json"))[tag] !== manifest.minAppVersion) problems.push(`versions.json does not map ${tag} to ${manifest.minAppVersion}`);
      const bundle = fs.readFileSync(path.join(pluginDir, "main.js"), "utf8");
      if (bundle.length < 100_000) problems.push("main.js is implausibly small");
      if (/main\.js|manifest\.json/.test(bundle)) problems.push("main.js names its own files (the directory review flags that)");
      if (/:has\(/.test(fs.readFileSync(path.join(pluginDir, "styles.css"), "utf8"))) problems.push("styles.css uses :has()");
      if (problems.length) throw new Error(problems.join("; "));
      return `${manifest.name} ${manifest.version} installed at ${path.relative(scratch, pluginDir)}`;
    });

    await step("the released plugin loads and registers its commands", async () => {
      started = await startPlugin(path.join(pluginDir, "main.js"), vault, readJson(path.join(pluginDir, "manifest.json")));
      for (const id of ["open-chat", "index-vault", "generate-wiki"]) {
        if (!started.commands.includes(id)) throw new Error(`command ${id} was not registered`);
      }
      return `${started.commands.length} commands`;
    });

    if (have(zipName)) {
      await step(`the ${zipName} add-on installs and runs SQLite through the released plugin`, async () => {
        if (!started) throw new Error("the plugin did not load");
        const entries = unzipSync(fs.readFileSync(path.join(assets, zipName)));
        for (const [entry, bytes] of Object.entries(entries)) {
          const relative = entry.split("/").slice(1).join("/");
          if (!relative) continue;
          const target = path.join(pluginDir, relative);
          if (LOOSE_ASSETS.includes(relative) && sha256(bytes) !== sha256(fs.readFileSync(path.join(assets, relative)))) {
            throw new Error(`${relative} in ${zipName} differs from the release asset`);
          }
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, bytes, { mode: /^bin\/sqlite3(\.exe)?$/.test(relative) ? 0o755 : 0o644 });
        }
        const { plugin } = started;
        plugin.settings.vectorStore = "sqlite";
        const store = plugin.knowledge().store;
        const inside = file => path.resolve(file).startsWith(path.join(pluginDir, "bin") + path.sep);
        if (!inside(store.cliPath())) throw new Error("the add-on's sqlite3 was not used (its signature or hash did not verify)");
        if (!inside(store.extensionPath())) throw new Error("the add-on's sqlite-vec extension was not used");
        // Use four-byte signatures to exercise the binary prefilter, not the exact-only path.
        const query = Array(32).fill(1);
        await store.upsert([{ id: "a:0", path: "a.md", text: "hello" }, { id: "b:0", path: "b.md", text: "world" }],
          [query.map(value => -value), query]);
        const [hit] = await store.search(query, 1);
        if (hit?.path !== "b.md") throw new Error(`vector search returned ${JSON.stringify(hit)}, expected b.md`);
        return "signature verified, sqlite3 and sqlite-vec ran an indexed search";
      });
    } else if (requireAddon) {
      results.push({ name: `the ${zipName} add-on is present`, ok: false, detail: "not downloaded" });
    }

    if (rebuild) await step("rebuilding main.js from this checkout reproduces the release", () => {
      const result = spawnSync("npm", ["run", "build"], { cwd: checkout, encoding: "utf8", shell: process.platform === "win32" });
      if (result.status !== 0) throw new Error(`build failed: ${(result.stderr || result.stdout).trim().slice(-300)}`);
      const built = sha256(fs.readFileSync(path.join(checkout, "main.js")));
      const released = sha256(fs.readFileSync(path.join(assets, "main.js")));
      if (built !== released) throw new Error(`built ${built.slice(0, 12)}… differs from released ${released.slice(0, 12)}…`);
      return `sha256 ${released.slice(0, 12)}…`;
    });
  } finally {
    try { started?.plugin.onunload(); } catch { /* the scratch vault is deleted next */ }
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  return { ok: results.every(result => result.ok), results };
}

function parseArguments(argv) {
  const options = { attestations: false, rebuild: false, requireAddon: false };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--attestations") options.attestations = true;
    else if (argument === "--rebuild") options.rebuild = true;
    else if (argument === "--require-addon") options.requireAddon = true;
    else if (["--tag", "--repo", "--dir"].includes(argument)) options[argument.slice(2)] = argv[++index];
    else throw new Error(`Unknown argument ${argument}`);
  }
  if (!options.tag) throw new Error("Usage: node scripts/verify-release.js --tag 1.2.3 [--repo owner/name] [--dir assets] [--attestations] [--rebuild] [--require-addon]");
  if (!options.dir && !options.repo) options.repo = process.env.GITHUB_REPOSITORY || "protoconal/llms-for-vaults";
  return options;
}

if (require.main === module) {
  (async () => {
    const { ok, results } = await verifyRelease(parseArguments(process.argv.slice(2)));
    for (const { name, ok: passed, detail } of results) console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail ? ` - ${detail}` : ""}`);
    process.exit(ok ? 0 : 1);
  })().catch(error => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { verifyRelease };
