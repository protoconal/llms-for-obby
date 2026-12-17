const assert = require("node:assert/strict");

async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail("Timed out waiting for operation");
}

async function waitForQueue(session) {
  await until(() => !session.processing && !session.busy &&
    (!session.queue.length || session.queue[0].status === "failed" || !!session.storageError));
}

const response = json => ({ status: 200, json });

// In-memory vault with a config-folder adapter, enough for archives, attachments and chat storage.
function mockVault() {
  const files = new Map();
  const data = new Map();
  return {
    configDir: ".obsidian",
    adapter: {
      exists: async path => data.has(path),
      read: async path => {
        if (!data.has(path)) throw Error("File not found");
        return data.get(path);
      },
      write: async (path, content) => { data.set(path, content); }
    },
    getFiles: () => [...files.values()].filter(f => f.extension),
    getAbstractFileByPath: path => files.get(path),
    createFolder: async path => { files.set(path, { path }); },
    create: async (path, content) => {
      if (files.has(path)) throw Error("File already exists");
      const file = { path, extension: path.split(".").pop(), content };
      files.set(path, file);
      return file;
    },
    read: async file => file.content,
    process: async (file, callback) => { file.content = callback(file.content); }
  };
}

module.exports = { until, waitForQueue, response, mockVault };
