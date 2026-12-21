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
        EXISTING: String(existing), FAIL: fail, GITHUB_REF_NAME: "v1.0.0", GITHUB_REPOSITORY: "owner/repo" }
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
    ["release", "create", "v1.0.0", "--repo", "owner/repo", "--draft", "--notes-file", "release-notes.md"],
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

test("every workflow action is pinned to a full commit SHA", () => {
  const directory = path.join(__dirname, "../../.github/workflows");
  const unpinned = [];
  for (const file of fs.readdirSync(directory)) {
    for (const [, action] of fs.readFileSync(path.join(directory, file), "utf8").matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)) {
      if (!/@[0-9a-f]{40}$/.test(action)) unpinned.push(`${file}: ${action}`);
    }
  }
  assert.deepEqual(unpinned, []);
});

test("releases are created as drafts and published only by the verifying workflow", () => {
  assert.match(workflow, /gh release create .* --draft /);
  const publish = fs.readFileSync(path.join(__dirname, "../../.github/workflows/publish-release.yml"), "utf8");
  for (const step of ["check-release-version.js", "sha256sum -c SHA256SUMS", "gh attestation verify", "--draft=false"]) {
    assert.ok(publish.includes(step), step);
  }
});
