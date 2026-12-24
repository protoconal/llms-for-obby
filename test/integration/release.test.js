const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const workflow = fs.readFileSync(path.join(__dirname, "../../.github/workflows/bundle.yml"), "utf8");
const script = workflow.match(/ {6}- run: \|\n((?: {10}.+\n)+) {8}env:/)[1]
  .split("\n").map(line => line.slice(10)).join("\n");

function runRelease(existing, fail = "") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-test-"));
  try {
    fs.mkdirSync(path.join(dir, "release"));
    fs.writeFileSync(path.join(dir, "release", "bundle.zip"), "");
    fs.writeFileSync(path.join(dir, "gh"), `#!/usr/bin/env node
require("node:fs").appendFileSync(process.env.CALLS, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv[3] === "view" && process.env.EXISTING === "false") process.exit(1);
if (process.argv[3] === process.env.FAIL) process.exit(1);
`, { mode: 0o755 });
    const result = spawnSync("bash", ["-e", "-c", script], {
      cwd: dir,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CALLS: path.join(dir, "calls"),
        EXISTING: String(existing), FAIL: fail, RELEASE_TAG: "v1.0.0", GITHUB_REPOSITORY: "owner/repo" }
    });
    const calls = fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n").map(JSON.parse);
    return { status: result.status, calls };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("release workflow creates missing releases and uploads assets", () => {
  const { status, calls } = runRelease(false);
  assert.equal(status, 0);
  assert.deepEqual(calls, [
    ["release", "view", "v1.0.0", "--repo", "owner/repo"],
    ["api", "-X", "POST", "repos/owner/repo/releases/generate-notes", "-f", "tag_name=v1.0.0", "--jq", ".body"],
    ["release", "create", "v1.0.0", "--repo", "owner/repo", "--draft", "--title", "v1.0.0", "--notes-file", "release-notes.md"],
    ["release", "upload", "v1.0.0", "release/bundle.zip", "--repo", "owner/repo", "--clobber"]
  ]);
});

test("release workflow replaces assets without recreating an existing release", () => {
  const { status, calls } = runRelease(true);
  assert.equal(status, 0);
  assert.deepEqual(calls.map(call => call[1]), ["view", "upload"]);
  assert.ok(calls[1].includes("--clobber"));
});

test("release workflow propagates create and upload failures", () => {
  const create = runRelease(false, "create");
  assert.notEqual(create.status, 0);
  assert.deepEqual(create.calls.map(call => call[1]), ["view", "-X", "create"]);
  const upload = runRelease(true, "upload");
  assert.notEqual(upload.status, 0);
  assert.deepEqual(upload.calls.map(call => call[1]), ["view", "upload"]);
});

test("the native cache ignores a plugin version bump but invalidates changed dependency pins", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "addon-cache-test-"));
  const hashScript = workflow.match(/dependencies="\$\(node <<'NODE'\n([\s\S]+?)\n {10}NODE\n/)[1];
  const sqliteVec = "node_modules/sqlite-vec";
  const fingerprint = (version, integrity) => {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version, dependencies: { "sqlite-vec": "0.1.9" } }));
    fs.writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({
      version, packages: { "": { version }, [sqliteVec]: { version: "0.1.9", integrity } }
    }));
    const result = spawnSync(process.execPath, ["-e", hashScript], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    const initial = fingerprint("1.0.0", "original");
    assert.equal(fingerprint("1.0.1", "original"), initial);
    assert.notEqual(fingerprint("1.0.1", "changed"), initial);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the release cache bypass rebuilds without restoring or saving native binaries", () => {
  const release = fs.readFileSync(path.join(__dirname, "../../.github/workflows/release.yml"), "utf8");
  assert.match(release, /uses: \.\/\.github\/workflows\/bundle\.yml\n {4}with:(?:\n {6}[^\n]+)*\n {6}skip_cache: \$\{\{ inputs\.skip_cache \}\}/);
  const conditions = {
    restore: "!inputs.skip_cache",
    save: "github.event_name == 'push' && !inputs.skip_cache && steps.native-cache.outputs.cache-hit != 'true' && (github.ref == format('refs/heads/{0}', github.event.repository.default_branch) || startsWith(github.ref, 'refs/tags/'))"
  };
  for (const [action, condition] of Object.entries(conditions)) {
    const cacheStep = workflow.split(/^ {6}- /m).find(step => step.includes(`uses: actions/cache/${action}@`));
    assert.equal(cacheStep?.match(/^ {8}if: \$\{\{ (.+) \}\}$/m)?.[1], condition, action);
  }
  assert.match(workflow, /name: Install pinned production dependencies\n {8}if: steps\.native-cache\.outputs\.cache-hit != 'true'/);
});

test("workflows run a Node version that satisfies the dependencies' engine requirements", () => {
  const root = path.join(__dirname, "../..");
  const minimumMajor = packageName => {
    const range = JSON.parse(fs.readFileSync(path.join(root, "node_modules", packageName, "package.json"), "utf8")).engines?.node;
    return Math.max(0, ...[...(range ?? "").matchAll(/>=\s*(\d+)/g)].map(match => Number(match[1])));
  };
  const required = Math.max(...["undici", "fast-check", "@modelcontextprotocol/sdk"].map(minimumMajor),
    Number(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).engines.node.match(/>=\s*(\d+)/)[1]));
  const directory = path.join(root, ".github/workflows");
  const versions = [];
  for (const file of fs.readdirSync(directory)) {
    for (const [, version] of fs.readFileSync(path.join(directory, file), "utf8").matchAll(/node-version:\s*(\d+)/g)) {
      versions.push({ file, major: Number(version) });
    }
  }
  assert.ok(versions.length > 0);
  assert.deepEqual(versions.filter(({ major }) => major < required), []);
});

test("every workflow action is pinned to a full commit SHA", () => {
  const directory = path.join(__dirname, "../../.github/workflows");
  const unpinned = [];
  for (const file of fs.readdirSync(directory)) {
    for (const [, action] of fs.readFileSync(path.join(directory, file), "utf8").matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)) {
      // Reusable workflows in this repository are referenced by path, not by a pinnable ref.
      if (!action.startsWith("./") && !/@[0-9a-f]{40}$/.test(action)) unpinned.push(`${file}: ${action}`);
    }
  }
  assert.deepEqual(unpinned, []);
});

test("the one-button release workflow bumps, tags and calls the bundle and publish workflows", () => {
  const read = name => fs.readFileSync(path.join(__dirname, "../../.github/workflows", name), "utf8");
  const release = read("release.yml");
  assert.match(release, /^on:\n {2}workflow_dispatch:/m);
  assert.match(release, /scripts\/bump-version\.js/);
  assert.match(release, /git push --atomic origin HEAD:refs\/heads\/main "refs\/tags\/\$VERSION"/);
  assert.match(release, /uses: \.\/\.github\/workflows\/bundle\.yml/);
  assert.match(release, /uses: \.\/\.github\/workflows\/publish-release\.yml/);
  // Pushes made with GITHUB_TOKEN do not trigger workflows, so both halves must be callable.
  for (const name of ["bundle.yml", "publish-release.yml", "verify-release.yml"]) assert.match(read(name), /^ {2}workflow_call:/m, name);
  // A release is verified on every platform's runner between bundling and publishing.
  assert.match(release, /verify-install:\n {4}needs: \[prepare, bundle\]\n {4}uses: \.\/\.github\/workflows\/verify-release\.yml/);
  assert.match(release, /publish:\n {4}if: inputs\.publish\n {4}needs: \[prepare, bundle, verify-install\]/);
  assert.match(release, /needs\.verify-install\.result == 'failure'/);
  const verifyNames = [...read("verify-release.yml").matchAll(/- \{ name: ([a-z0-9-]+),/g)].map(match => match[1]).sort();
  const bundleNames = [...read("bundle.yml").matchAll(/- \{ name: ([a-z0-9-]+),/g)].map(match => match[1]).sort();
  assert.deepEqual(verifyNames, bundleNames, "verify-release covers every platform bundle builds");
  assert.ok(!fs.existsSync(path.join(__dirname, "../../.github/workflows/codeql.yml")),
    "CodeQL runs through the repository's default setup; an advanced workflow conflicts with it");
});

test("releases are created as drafts and published only by the verifying workflow", () => {
  assert.match(workflow, /gh release create .* --draft --title "\$RELEASE_TAG" /);
  const publish = fs.readFileSync(path.join(__dirname, "../../.github/workflows/publish-release.yml"), "utf8");
  for (const step of ["check-release-version.js", "sha256sum -c SHA256SUMS", "gh attestation verify", "--draft=false"]) {
    assert.ok(publish.includes(step), step);
  }
});
