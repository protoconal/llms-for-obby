#!/usr/bin/env node
/**
 * Testing pipeline setup and test data management.
 * Prepares test environment and converts EPUB files for vector store testing.
 * Usage: node scripts/setup-test-pipeline.js [--vault-path <path>]
 */

const { readdir, mkdir, cp } = require("fs/promises");
const { existsSync } = require("fs");
const { join, resolve } = require("path");
const { spawn } = require("child_process");

const TEST_DATA_DIR = "test-data";
const FIXTURE_VAULT_DIR = "test/fixtures/vault";
const DEFAULT_VAULT_PATH = ".e2e/vault";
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
  await cp(FIXTURE_VAULT_DIR, vaultPath, { recursive: true, force: false, errorOnExist: false });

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
    // Copy every source file exactly as-is, including EPUBs.
    for (const file of files) {
      const srcPath = join(TEST_DATA_DIR, file);
      const dstPath = join(importPath, file);
      console.log(`Copying ${file} to ${IMPORTS_DIR}/...`);
      await cp(srcPath, dstPath, { recursive: true });
    }

    const epubFiles = files.filter((f) => f.toLowerCase().endsWith(".epub"));
    console.log(`Found ${epubFiles.length} EPUB file(s) to convert...`);

    for (const epubFile of epubFiles) {
      const epubPath = join(TEST_DATA_DIR, epubFile);
      await runCommand("python3", [
        "scripts/convert-epub.py",
        epubPath,
        importPath,
      ]);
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

