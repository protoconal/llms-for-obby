const path = require("node:path");
const { readFileSync } = require("node:fs");
const { pluginDataPath } = require("../../shared/plugin-paths");

function sevenZipLoader(vault, pluginId) {
  return async print => {
    if (typeof vault.adapter?.getBasePath !== "function") {
      throw new Error("Encrypted archives require a local desktop vault.");
    }
    const modulePath = path.join(vault.adapter.getBasePath(), pluginDataPath(vault, pluginId, "7z-7zz.umd.js"));
    const SevenZip = require(modulePath);
    const binary = path.join(vault.adapter.getBasePath(), pluginDataPath(vault, pluginId, "7z-7zz.wasm"));
    return SevenZip({ noInitialRun: true, wasmBinary: readFileSync(binary),
      print: print || (() => {}), printErr: print || (() => {}) });
  };
}

module.exports = { sevenZipLoader };
