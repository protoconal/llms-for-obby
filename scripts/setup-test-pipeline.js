#!/usr/bin/env node
/**
 * Testing pipeline setup and test data management.
 * Prepares test environment and converts EPUB files for vector store testing.
 * Usage: node scripts/setup-test-pipeline.js [--vault-path <path>]
 */

const { readdir, mkdir, cp, writeFile } = require("fs/promises");
const { existsSync } = require("fs");
const { join, resolve, basename } = require("path");
const { spawn } = require("child_process");

const TEST_DATA_DIR = "test-data";
const DEFAULT_VAULT_PATH = ".e2e/test-vault";
const IMPORTS_DIR = "imports";

// Run command and return promise
function runCommand(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, {
      cwd: process.cwd(),
      stdio: "inherit",
      ...options,
    });

    proc.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`Command failed with exit code ${code}: ${cmd} ${args.join(" ")}`));
      } else {
        resolve();
      }
    });

    proc.on("error", (error) => {
      reject(error);
    });
  });
}

// Setup test vault structure
async function setupTestVault(vaultPath) {
  console.log(`Setting up test vault at ${vaultPath}...`);

  await mkdir(vaultPath, { recursive: true });
  await mkdir(join(vaultPath, IMPORTS_DIR), { recursive: true });
  await mkdir(join(vaultPath, ".obsidian"), { recursive: true });

  // Create basic vault configuration
  const obsidianConfig = {
    "basePath": "/",
    "baseUrl": "",
    "cssTheme": "",
    "pluginEnabledStatus": {},
    "plugins": {
      "llms-for-obsidian": {
        "id": "llms-for-obsidian",
        "enabled": true
      }
    }
  };

  await writeFile(
    join(vaultPath, ".obsidian", "app.json"),
    JSON.stringify(obsidianConfig, null, 2)
  );

  console.log(`Test vault structure created at ${vaultPath}`);
}

// Convert and copy test data
async function setupTestData(vaultPath) {
  if (!existsSync(TEST_DATA_DIR)) {
    console.log(`No ${TEST_DATA_DIR} directory found, skipping test data setup`);
    return;
  }

  const importPath = join(vaultPath, IMPORTS_DIR);
  await mkdir(importPath, { recursive: true });

  try {
    const files = await readdir(TEST_DATA_DIR);
    const epubFiles = files.filter((f) => f.endsWith(".epub"));

    if (epubFiles.length === 0) {
      console.log("No EPUB files found in test-data");
      return;
    }

    console.log(`Found ${epubFiles.length} EPUB file(s) to convert...`);

    for (const epubFile of epubFiles) {
      const epubPath = join(TEST_DATA_DIR, epubFile);
      try {
        await runCommand("node", [
          "scripts/convert-epub.js",
          epubPath,
          importPath,
        ]);
      } catch (error) {
        console.warn(`Warning: Failed to convert ${epubFile}: ${error.message}`);
      }
    }

    // Copy any other test data files (PDFs, markdown, etc.)
    const otherFiles = files.filter(
      (f) => !f.endsWith(".epub") && !f.startsWith(".")
    );

    for (const file of otherFiles) {
      try {
        const srcPath = join(TEST_DATA_DIR, file);
        const dstPath = join(importPath, file);
        console.log(`Copying ${file} to ${IMPORTS_DIR}/...`);
        await cp(srcPath, dstPath, { recursive: true });
      } catch (error) {
        console.warn(`Warning: Failed to copy ${file}: ${error.message}`);
      }
    }

    console.log(`Test data ready at ${importPath}`);
  } catch (error) {
    console.error("Error setting up test data:", error.message);
    throw error;
  }
}

// Main
async function main() {
  const args = process.argv.slice(2);

  let vaultPath = DEFAULT_VAULT_PATH;

  // Parse arguments
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--vault-path" && args[i + 1]) {
      vaultPath = args[i + 1];
      i++;
    }
  }

  vaultPath = resolve(vaultPath);

  try {
    console.log("Setting up testing pipeline...");
    await setupTestVault(vaultPath);
    await setupTestData(vaultPath);
    console.log("\n✓ Testing pipeline ready!");
    console.log(`  Vault: ${vaultPath}`);
    console.log(`  Imports: ${join(vaultPath, IMPORTS_DIR)}`);
  } catch (error) {
    console.error("Setup failed:", error.message);
    process.exit(1);
  }
}

main();

