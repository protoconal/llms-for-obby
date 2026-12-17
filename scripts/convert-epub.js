#!/usr/bin/env node
/**
 * Convert EPUB files to Markdown for testing.
 * For now, copies EPUB files as-is for testing purposes.
 * Production implementations should use a robust EPUB parsing library.
 * 
 * Usage: node scripts/convert-epub.js <input.epub> <output-dir>
 */

const { basename, extname, join } = require("path");
const { mkdir, copyFile } = require("fs/promises");

async function convertEpub(epubPath, outputDir) {
  console.log(`Processing ${basename(epubPath)}...`);

  await mkdir(outputDir, { recursive: true });

  try {
    // For testing purposes, copy the EPUB directly
    // A production implementation would extract and convert to Markdown
    const baseName = basename(epubPath);
    const outputPath = join(outputDir, baseName);
    
    await copyFile(epubPath, outputPath);
    console.log(`Created ${basename(outputPath)}`);
    console.log(`Successfully processed ${basename(epubPath)}`);
  } catch (error) {
    console.error(`Error processing ${epubPath}:`, error.message);
    throw error;
  }
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length < 2) {
    console.error("Usage: node scripts/convert-epub.js <input.epub> <output-dir>");
    console.error("Example: node scripts/convert-epub.js test-data/book.epub test-vault/imports");
    process.exit(1);
  }

  const [epubPath, outputDir] = args;

  try {
    await convertEpub(epubPath, outputDir);
  } catch (error) {
    console.error("Processing failed:", error.message);
    process.exit(1);
  }
}

main();





