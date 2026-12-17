import { spawn } from "node:child_process";
import { mkdir, copyFile, writeFile, access } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const root = process.cwd();
const state = path.join(root, ".e2e");
const vault = path.join(state, "vault");
const plugin = path.join(vault, ".obsidian", "plugins", "llms-for-obsidian");
const config = path.join(state, "config");
const visible = process.argv.includes("--visible");
const smoke = process.argv.includes("--smoke");
const children = [];

function start(command, args, options = {}) {
  const child = spawn(command, args, { stdio: "inherit", ...options });
  child.on("error", error => {
    console.error(`Could not start ${command}:`, error.message);
    process.exitCode = 1;
    cleanup();
  });
  children.push(child);
  return child;
}

function cleanup() {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }
}

async function connect(app) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (app.exitCode !== null || app.signalCode !== null) throw new Error("Obsidian exited before becoming ready.");
    try {
      return await chromium.connectOverCDP("http://127.0.0.1:9223", { timeout: 1000 });
    } catch (error) {
      if (attempt === 119) throw new Error(`Obsidian debugging endpoint did not become ready: ${error.message}`);
      await delay(500);
    }
  }
}

async function main() {
  await mkdir(plugin, { recursive: true });
  await mkdir(path.join(config, "obsidian"), { recursive: true });
  for (const file of ["main.js", "manifest.json", "styles.css"]) await copyFile(path.join(root, file), path.join(plugin, file));
  await writeFile(path.join(vault, ".obsidian", "community-plugins.json"), JSON.stringify(["llms-for-obsidian"]));
  await writeFile(path.join(config, "obsidian", "obsidian.json"), JSON.stringify({
    vaults: { e2e: { path: vault, ts: Date.now(), open: true } }
  }));
  const note = path.join(vault, "E2E test note.md");
  try { await access(note); } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await writeFile(note, "# E2E test note\n\nThis vault is for local testing.\n");
  }

  if (visible) {
    start("fluxbox", []);
    start("x11vnc", ["-display", process.env.DISPLAY, "-localhost", "-forever", "-shared", "-rfbport", "5900"]);
    start("websockify", ["--web", "/usr/share/novnc", "127.0.0.1:6080", "127.0.0.1:5900"]);
    console.log("Test desktop: http://localhost:6080/vnc.html");
  }
  const app = start("obsidian", ["--no-sandbox", "--disable-gpu", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=9223"], {
    env: { ...process.env, XDG_CONFIG_HOME: config }
  });
  const browser = await connect(app);
  const context = browser.contexts()[0];
  if (!context) throw new Error("Obsidian did not expose a browser context.");
  let page;
  for (let attempt = 0; attempt < 120; attempt++) {
    page = context.pages().find(candidate => candidate.url().startsWith("app://obsidian.md/"));
    if (page) break;
    await delay(500);
  }
  if (!page) throw new Error("Obsidian vault window did not appear.");
  await page.locator('[aria-label="Open LLM chat"]').first().click({ timeout: 30000 });
  await page.getByText("Search vault text", { exact: true }).waitFor({ timeout: 30000 });
  console.log("Obsidian plugin chat opened successfully.");
  if (smoke) {
    await browser.close();
    return;
  }
  console.log("Agent CDP endpoint: http://127.0.0.1:9223 (inside the container). Press Ctrl+C to stop.");
  await new Promise(resolve => app.once("exit", resolve));
  await browser.close();
}

process.on("SIGINT", () => { cleanup(); process.exit(130); });
process.on("SIGTERM", () => { cleanup(); process.exit(143); });
try {
  await main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  cleanup();
}
