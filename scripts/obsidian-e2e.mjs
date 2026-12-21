import { spawn } from "node:child_process";
import { mkdir, copyFile, writeFile, access, readFile, unlink } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";

const root = process.cwd();
const state = path.join(root, ".e2e");
const vault = path.join(state, "vault");
const plugin = path.join(vault, ".obsidian", "plugins", "llms-for-obsidian");
const config = path.join(state, "config");
const visible = process.argv.includes("--visible");
const smoke = process.argv.includes("--smoke");
const children = [];
let stopping = false;

function loadEnvFile(file) {
  try {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (!match || process.env[match[1]] !== undefined) continue;
      let value = match[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      process.env[match[1]] = value;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

loadEnvFile(path.join(root, ".env"));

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
  stopping = true;
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }
}

async function checkPort(port) {
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => server.close(resolve));
  });
}

async function checkDesktopSocket() {
  await new Promise((resolve, reject) => {
    const socket = new WebSocket("ws://127.0.0.1:6080/websockify");
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("Timed out connecting to the desktop"));
    }, 1000);
    socket.addEventListener("message", () => {
      clearTimeout(timer);
      socket.close();
      resolve();
    }, { once: true });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("Could not connect to the desktop"));
    }, { once: true });
    socket.addEventListener("close", () => {
      clearTimeout(timer);
      reject(new Error("Desktop connection closed before receiving a greeting"));
    }, { once: true });
  });
}

async function waitForDesktop(vnc, web) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (vnc.exitCode !== null || vnc.signalCode !== null || web.exitCode !== null || web.signalCode !== null) {
      throw new Error("The browser desktop server exited unexpectedly.");
    }
    try {
      const response = await fetch("http://127.0.0.1:6080/vnc.html", { signal: AbortSignal.timeout(1000) });
      if (!response.ok) throw new Error(`Desktop returned HTTP ${response.status}`);
      await checkDesktopSocket();
      return;
    } catch (error) {
      if (attempt === 49) throw new Error(`Browser desktop did not become ready: ${error.message}`, { cause: error });
      await delay(200);
    }
  }
}

async function connect(app) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (app.exitCode !== null || app.signalCode !== null) throw new Error("Obsidian exited before becoming ready.");
    try {
      const port = (await readFile(path.join(config, "obsidian", "DevToolsActivePort"), "utf8")).split("\n")[0];
      if (!/^\d+$/.test(port)) throw new Error("Invalid debugging port");
      const endpoint = `http://127.0.0.1:${port}`;
      const browser = await chromium.connectOverCDP(endpoint, { timeout: 1000 });
      return { browser, endpoint };
    } catch (error) {
      if (attempt === 119) throw new Error(`Obsidian debugging endpoint did not become ready: ${error.message}`, { cause: error });
      await delay(500);
    }
  }
}

async function main() {
  await mkdir(plugin, { recursive: true });
  await mkdir(path.join(config, "obsidian"), { recursive: true });
  for (const file of ["main.js", "re2.wasm", "manifest.json", "styles.css"]) await copyFile(path.join(root, file), path.join(plugin, file));
  await writeFile(path.join(vault, ".obsidian", "community-plugins.json"), JSON.stringify(["llms-for-obsidian"]));
  await writeFile(path.join(config, "obsidian", "obsidian.json"), JSON.stringify({
    vaults: { e2e: { path: vault, ts: Date.now(), open: true } }
  }));
  try { await unlink(path.join(config, "obsidian", "DevToolsActivePort")); } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const note = path.join(vault, "E2E test note.md");
  try { await access(note); } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await writeFile(note, "# E2E test note\n\nThis vault is for local testing.\n");
  }

  if (visible) {
    await checkPort(5900);
    await checkPort(6080);
    start("fluxbox", []);
    const vnc = start("x11vnc", ["-display", process.env.DISPLAY, "-localhost", "-forever", "-shared", "-rfbport", "5900"]);
    const web = start("websockify", ["--web", "/usr/share/novnc", "127.0.0.1:6080", "127.0.0.1:5900"]);
    for (const child of [vnc, web]) {
      child.once("exit", () => {
        if (!stopping) {
          console.error("Browser desktop server exited unexpectedly.");
          process.exitCode = 1;
          cleanup();
        }
      });
    }
    await waitForDesktop(vnc, web);
    console.log("Test desktop: http://localhost:6080/vnc.html");
  }
  const app = start("obsidian", ["--no-sandbox", "--disable-gpu", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"], {
    env: { ...process.env, XDG_CONFIG_HOME: config }
  });
  const { browser, endpoint } = await connect(app);
  const context = browser.contexts()[0];
  if (!context) throw new Error("Obsidian did not expose a browser context.");
  let page;
  for (let attempt = 0; attempt < 120; attempt++) {
    page = context.pages().find(candidate => candidate.url().startsWith("app://obsidian.md/"));
    if (page) break;
    await delay(500);
  }
  if (!page) throw new Error("Obsidian vault window did not appear.");
  page.on("console", message => {
    const text = message.text();
    if (text.startsWith("[LLMs for Obsidian]")) console.log(text);
  });
  try {
    const ribbon = page.locator('[aria-label="Open LLM chat"]').first();
    const trust = page.getByRole("button", { name: "Trust author and enable plugins" });
    await ribbon.or(trust).first().waitFor({ timeout: 30000 });
    if (await trust.isVisible()) await trust.click();
    await ribbon.click({ timeout: 30000 });
    await page.getByRole("textbox", { name: "Chat message", exact: true }).waitFor({ timeout: 30000 });
  } catch (error) {
    await page.screenshot({ path: path.join(state, "failure.png") });
    console.error("Obsidian window text:", (await page.locator("body").innerText()).slice(0, 2000));
    throw error;
  }
  console.log("Obsidian plugin chat opened successfully.");
  if (smoke) {
    await browser.close();
    return;
  }
  console.log(`Agent CDP endpoint: ${endpoint} (inside the container). Press Ctrl+C to stop.`);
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
