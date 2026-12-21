const test = require("node:test");
const assert = require("node:assert/strict");
const { listFiles } = require("../../src/vault/list-files");

function makeTree(spec) {
  const byPath = new Map();
  const buildFolder = (folderPath, childrenSpec) => {
    const folder = { path: folderPath, children: [] };
    byPath.set(folderPath, folder);
    for (const [name, value] of Object.entries(childrenSpec)) {
      const childPath = folderPath ? `${folderPath}/${name}` : name;
      if (value && typeof value === "object") {
        folder.children.push(buildFolder(childPath, value));
      } else {
        const file = { path: childPath, extension: name.includes(".") ? name.split(".").pop() : "" };
        byPath.set(childPath, file);
        folder.children.push(file);
      }
    }
    return folder;
  };
  const root = buildFolder("", spec);
  return {
    configDir: ".obsidian",
    getRoot: () => root,
    getAbstractFileByPath: path => byPath.get(path) || null
  };
}

test("listFiles returns direct files and folders with trailing slashes non-recursively", () => {
  const vault = makeTree({
    fold1: {
      foldsub1: {},
      "pngsub1.png": "file"
    },
    fold2: {},
    "png.png": "file",
    "LLM Chat Archives": {
      "secret.json": "file"
    }
  });

  assert.deepEqual(listFiles(vault, "", { recursive: false }), {
    path: "",
    recursive: false,
    entries: ["fold1/", "fold2/", "png.png"],
    truncated: false
  });
});

test("listFiles lists nested files and empty leaf folders when recursive is true", () => {
  const vault = makeTree({
    fold1: {
      foldsub1: {},
      "pngsub1.png": "file"
    },
    fold2: {},
    "png.png": "file",
    "LLM Chat Archives": {
      "secret.json": "file"
    }
  });

  assert.deepEqual(listFiles(vault, "", { recursive: true }), {
    path: "",
    recursive: true,
    entries: ["fold1/foldsub1/", "fold1/pngsub1.png", "fold2/", "png.png"],
    truncated: false
  });
});

test("listFiles scopes results relative to the requested subdirectory", () => {
  const vault = makeTree({
    fold1: {
      foldsub1: {
        "deep.md": "file"
      },
      "pngsub1.png": "file"
    },
    fold2: {},
    "png.png": "file"
  });

  assert.deepEqual(listFiles(vault, "fold1/", { recursive: false }), {
    path: "fold1",
    recursive: false,
    entries: ["foldsub1/", "pngsub1.png"],
    truncated: false
  });
  assert.deepEqual(listFiles(vault, "/fold1", { recursive: true }), {
    path: "fold1",
    recursive: true,
    entries: ["foldsub1/deep.md", "pngsub1.png"],
    truncated: false
  });
  assert.deepEqual(listFiles(vault, "fold2", { recursive: true }), {
    path: "fold2",
    recursive: true,
    entries: [],
    truncated: false
  });
});

test("listFiles rejects invalid, missing, non-folder, archive, and config paths", () => {
  const vault = makeTree({
    fold1: { "note.md": "file" },
    "LLM Chat Archives": { "secret.md": "file" },
    ".obsidian": { "app.json": "file" }
  });

  assert.deepEqual(listFiles(vault, ".", { recursive: false }).entries, ["fold1/"]);
  assert.deepEqual(listFiles(vault, "/", { recursive: false }).entries, ["fold1/"]);
  assert.throws(() => listFiles(vault, "../outside"), /Invalid vault folder path/);
  assert.throws(() => listFiles(vault, "fold1\\sub"), /Invalid vault folder path/);
  assert.throws(() => listFiles(vault, "missing"), /does not exist/);
  assert.throws(() => listFiles(vault, "fold1/note.md"), /not a folder/);
  assert.throws(() => listFiles(vault, "LLM Chat Archives"), /unavailable/);
  assert.throws(() => listFiles(vault, ".obsidian"), /unavailable/);
});

test("listFiles truncates deterministically when exceeding the entry limit", () => {
  const vault = makeTree({
    "a.md": "file",
    "b.md": "file",
    "c.md": "file"
  });

  assert.deepEqual(listFiles(vault, "", { recursive: false, limit: 2 }), {
    path: "",
    recursive: false,
    entries: ["a.md", "b.md"],
    truncated: true
  });
  assert.deepEqual(listFiles(vault, "", { recursive: false, limit: 3 }), {
    path: "",
    recursive: false,
    entries: ["a.md", "b.md", "c.md"],
    truncated: false
  });
});
