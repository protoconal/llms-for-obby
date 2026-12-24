import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { mkdir, copyFile, writeFile, access, readFile, unlink } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";

const root = process.cwd();
const state = path.join(root, ".e2e");
const vault = path.join(state, "vault");
const plugin = path.join(vault, ".obsidian", "plugins", "llms-for-vaults");
const config = path.join(state, "config");
const visible = process.argv.includes("--visible");
const smoke = process.argv.includes("--smoke");
// --install-from DIR installs main.js, manifest.json and styles.css from DIR (for example downloaded release assets)
// instead of the local build, so the same checks can run against exactly what a release ships.
const installFromIndex = process.argv.indexOf("--install-from");
const installFrom = installFromIndex >= 0 ? path.resolve(process.argv[installFromIndex + 1] ?? "") : root;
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

async function panelTextSizeSmoke(page) {
  const reply = "Synthetic text-size reply";
  const word = "Synthetic".repeat(18);
  const content = `**${reply}**\n\n${word}`;
  const jobName = `${word}.md`;
  await page.evaluate(async ({ content, jobName }) => {
    const app = globalThis.app;
    const plugin = app.plugins.plugins["llms-for-vaults"];
    const session = plugin.chatManager.current;
    session.transcript = [...session.transcript, { role: "assistant", content }];
    session.emit();
    plugin.indexJobs.begin([{ path: `Example/${jobName}` }], "Built-in");
    const jobs = app.workspace.getLeavesOfType("llms-jobs")[0];
    if (jobs) app.workspace.revealLeaf(jobs);
    else await app.workspace.getLeaf("tab").setViewState({ type: "llms-jobs", active: true });
    await app.setting.open();
    await app.setting.openTabById(plugin.manifest.id);
  }, { content, jobName });
  async function findTextSize() {
    for (let attempt = 0; attempt < 50; attempt++) {
      for (const candidate of page.context().pages()) {
        const dropdown = candidate.getByRole("combobox", { name: "Text size", exact: true });
        if (await dropdown.isVisible()) return dropdown;
      }
      await delay(100);
    }
    throw new Error("The shared text size setting did not appear.");
  }
  let textSize = await findTextSize();
  const fontSize = locator => locator.evaluate(element =>
    parseFloat(element.ownerDocument.defaultView.getComputedStyle(element).fontSize));
  const scaledText = [page.getByText(reply, { exact: true }), page.getByRole("textbox", { name: "Chat message" }),
    page.getByText(jobName, { exact: true }), page.locator(".llms-job-badge")];
  const header = page.getByRole("button", { name: /Default tool actions/ });
  const waitForScale = size => page.waitForFunction(scale => {
    const { document } = globalThis;
    return [document.querySelector(".llms-chat-root .chat"), document.querySelector(".llms-jobs")]
      .every(el => el && el.ownerDocument.defaultView.getComputedStyle(el)
        .getPropertyValue("--llms-panel-text-scale").trim() === scale);
  }, String(size / 100));
  await textSize.selectOption("100");
  await waitForScale(100);
  const originalSizes = await Promise.all(scaledText.map(fontSize));
  const originalHeaderSize = await fontSize(header);
  for (const scale of [85, 150, 100]) {
    await textSize.selectOption(String(scale));
    await waitForScale(scale);
    const sizes = await Promise.all(scaledText.map(fontSize));
    for (let i = 0; i < sizes.length; i++) {
      assert.ok(Math.abs(sizes[i] - originalSizes[i] * scale / 100) < 0.1,
        `Expected ${scale}% of ${originalSizes[i]}px, got ${sizes[i]}px`);
    }
    assert.equal(await fontSize(header), originalHeaderSize);
  }

  await textSize.press("End");
  await waitForScale(200);
  assert.equal(await textSize.evaluate(el => el === el.ownerDocument.activeElement), true);
  const themes = await page.evaluate(() => {
    const doc = globalThis.document;
    const { body, defaultView } = doc;
    const jobs = doc.querySelector(".llms-jobs");
    const path = jobs.querySelector(".llms-job-path");
    const message = doc.querySelector(".llms-chat-root .md");
    const sizes = { "--font-ui-medium": "18px", "--font-ui-small": "15px", "--font-ui-smaller": "13px" };
    const originalSizes = Object.keys(sizes).map(name =>
      [name, body.style.getPropertyValue(name), body.style.getPropertyPriority(name)]);
    const originalClasses = body.className;
    const originalWidth = jobs.style.width;
    try {
      jobs.style.width = "280px";
      for (const [name, value] of Object.entries(sizes)) body.style.setProperty(name, value);
      return ["theme-light", "theme-dark"].map(theme => {
        body.classList.toggle("theme-light", theme === "theme-light");
        body.classList.toggle("theme-dark", theme === "theme-dark");
        const style = el => defaultView.getComputedStyle(el);
        const pathText = doc.createRange();
        pathText.selectNodeContents(path.querySelector(".llms-job-name"));
        return {
          color: style(message).color,
          fontSizes: [message.querySelector("strong"), doc.querySelector(".llms-chat-root textarea"),
            path, jobs.querySelector(".llms-job-badge")].map(el => parseFloat(style(el).fontSize)),
          pathWraps: pathText.getClientRects().length > 1 && path.scrollWidth <= path.clientWidth + 1,
          chatFits: message.scrollWidth <= message.clientWidth + 1
        };
      });
    } finally {
      body.className = originalClasses;
      jobs.style.width = originalWidth;
      for (const [name, value, priority] of originalSizes) body.style.setProperty(name, value, priority);
    }
  });
  for (const { fontSizes, pathWraps, chatFits } of themes) {
    assert.deepEqual(fontSizes, [36, 30, 36, 26]);
    assert.ok(pathWraps, "A long job path should wrap at 200% in a narrow panel");
    assert.ok(chatFits, "A long chat word should fit at 200%");
  }
  assert.notEqual(themes[0].color, themes[1].color);
  await textSize.selectOption("150");
  await waitForScale(150);
  await page.evaluate(async content => {
    const app = globalThis.app;
    const plugin = app.plugins.plugins["llms-for-vaults"];
    const saved = await plugin.loadData();
    if (saved.panelTextSize !== 150) throw new Error("The shared text size was not saved.");
    app.setting.close();
    app.workspace.detachLeavesOfType("llms-chat");
    app.workspace.detachLeavesOfType("llms-jobs");
    await plugin.openChat();
    await app.workspace.getLeaf("tab").setViewState({ type: "llms-jobs", active: true });
    const session = plugin.chatManager.current;
    session.transcript = session.transcript.filter(message => message.content !== content);
    session.emit();
    await app.setting.open();
    await app.setting.openTabById(plugin.manifest.id);
  }, content);
  await waitForScale(150);
  textSize = await findTextSize();
  assert.equal(await textSize.inputValue(), "150");
  await textSize.selectOption("100");
  await waitForScale(100);
  await page.evaluate(() => {
    const app = globalThis.app;
    app.setting.close();
    app.workspace.detachLeavesOfType("llms-jobs");
    app.plugins.plugins["llms-for-vaults"].indexJobs.begin([]);
  });
}

async function fullContextSmoke(page) {
  await page.bringToFront();
  await page.evaluate(() => {
    const session = globalThis.app.plugins.plugins["llms-for-vaults"].chatManager.current;
    const user = { role: "user", content: "Synthetic archive question" };
    const reply = { role: "assistant", content: "Synthetic archive answer", turnId: "archive-test-turn" };
    session.messages = [user, reply];
    session.transcript = [user, reply];
    session.history = [{ role: "user", content: user.content }, { role: "assistant", content: reply.content }];
    session.reasoningTraces.set(reply, "Synthetic archived reasoning");
    session.fullContextEvents = [{ type: "request", payload: { messages: [{ role: "system", content: "Synthetic private context" }] } }];
    session.emit();
  });
  await page.getByRole("button", { name: "Conversation actions" }).click();
  await page.getByRole("menuitem", { name: /Export full context/ }).click();
  const modalPages = await Promise.all(page.context().pages().map(async candidate =>
    await candidate.locator(".modal").getByRole("button", { name: "Export", exact: true }).count() ? candidate : null));
  const modalPage = modalPages.find(Boolean);
  assert.ok(modalPage, "Export dialog was not opened");
  await modalPage.locator(".modal").getByRole("button", { name: "Export", exact: true }).click();
  await page.waitForFunction(() => globalThis.app.vault.getFiles().some(file => file.extension === "zip"));
  const archivePath = await page.evaluate(() => globalThis.app.vault.getFiles().find(file => file.extension === "zip").path);
  const archiveBytes = await readFile(path.join(vault, archivePath));
  assert.equal(archiveBytes.subarray(0, 2).toString(), "PK");
  await page.getByRole("button", { name: "Conversation actions" }).click();
  await page.getByRole("menuitem", { name: /Import full context/ }).click();
  await modalPage.getByLabel("Full-context zip archive").setInputFiles(path.join(vault, archivePath));
  await modalPage.locator(".modal").getByRole("button", { name: "Import", exact: true }).click();
  await page.waitForFunction(() => {
    const manager = globalThis.app.plugins.plugins["llms-for-vaults"].chatManager;
    return manager.items.length === 2 && manager.current?.messages.at(-1)?.turnId === "archive-test-turn";
  });
  assert.equal(await page.getByText("Synthetic archive answer", { exact: true }).count(), 1);
  await page.getByText("Reasoning", { exact: true }).click();
  assert.equal(await page.getByText("Synthetic archived reasoning", { exact: true }).isVisible(), true);
}

async function remoteMediaSmoke(page) {
  const context = page.context();
  const allowed = "https://allowed.media.invalid/image.svg";
  const full = "https://review.media.invalid/full.svg";
  const stripped = "https://review.media.invalid/stripped.svg";
  const requests = [];
  await context.route(/^https:\/\/(?:allowed|review)\.media\.invalid\//, async route => {
    requests.push(route.request().url());
    await route.fulfill({ contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>' });
  });
  await page.evaluate(({ allowed, full, stripped }) => {
    const plugin = globalThis.app.plugins.plugins["llms-for-vaults"];
    plugin.settings.remoteMediaAllowedHosts = [new URL(allowed).hostname];
    const session = plugin.chatManager.current;
    session.transcript = [allowed, full, `${stripped}?size=small`].map(url =>
      ({ role: "assistant", content: `![Test image](${url})` }));
    session.emit();
  }, { allowed, full, stripped });
  const placeholders = page.getByRole("button", { name: "Load remote image from review.media.invalid", exact: true });
  const waitForImage = url => page.waitForFunction(url => Array.from(
    globalThis.document.querySelectorAll(".llms-chat-root .md img")).some(img =>
    img.src === url && img.complete && img.naturalWidth > 0), url);
  await placeholders.nth(1).waitFor();
  await waitForImage(allowed);
  assert.deepEqual(requests, [allowed]);

  for (const [label, url] of [["Load full URL", full], ["Load without query string", stripped]]) {
    await placeholders.first().click();
    const action = await Promise.any(context.pages().map(async candidate => {
      const button = candidate.getByRole("button", { name: label, exact: true });
      await button.waitFor({ timeout: 5000 });
      return button;
    }));
    await action.click();
    await waitForImage(url);
  }
  assert.equal(await placeholders.count(), 0);
  assert.deepEqual(requests, [allowed, full, stripped]);

  const retained = await page.locator(".llms-chat-root .md img").evaluateAll(async images => {
    for (const image of images) image.parentElement.append(image.ownerDocument.createElement("span"));
    // Let the media observer handle the unrelated changes before checking identity.
    await new Promise(resolve => globalThis.requestAnimationFrame(resolve));
    return images.every(image => image.isConnected);
  });
  assert.equal(retained, true);

  await page.evaluate(url => {
    const session = globalThis.app.plugins.plugins["llms-for-vaults"].chatManager.current;
    session.transcript = [...session.transcript, { role: "assistant", content: `![Another image](${url})` }];
    session.emit();
  }, full);
  await placeholders.first().waitFor();
  assert.deepEqual(requests, [allowed, full, stripped]);
}

async function main() {
  await mkdir(plugin, { recursive: true });
  await mkdir(path.join(config, "obsidian"), { recursive: true });
  for (const file of ["main.js", "manifest.json", "styles.css"]) await copyFile(path.join(installFrom, file), path.join(plugin, file));
  await writeFile(path.join(vault, ".obsidian", "community-plugins.json"), JSON.stringify(["llms-for-vaults"]));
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
    if (text.startsWith("[LLMs for Vaults]")) console.log(text);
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
  if (smoke || process.argv.includes("--chat-text-size-smoke")) {
    await panelTextSizeSmoke(page);
    console.log("Shared panel text size smoke test passed.");
    if (!smoke) {
      await browser.close();
      return;
    }
  }
  if (process.argv.includes("--archive-smoke")) {
    await fullContextSmoke(page);
    await browser.close();
    return;
  }
  if (process.argv.includes("--media-smoke")) {
    await remoteMediaSmoke(page);
    console.log("Remote media review smoke test passed.");
    await browser.close();
    return;
  }
  if (smoke) {
    const badgeGap = (pill, numberFirst = false) => pill.evaluate((element, before) => {
      const label = element.querySelector(".pill-label").getBoundingClientRect();
      const number = [...element.childNodes].find(node => node.nodeType === 3 && /\d/.test(node.textContent));
      const range = element.ownerDocument.createRange();
      range.selectNodeContents(number);
      const value = range.getBoundingClientRect();
      return before ? label.left - value.right : value.left - label.right;
    }, numberFirst);
    const sidebar = page.locator(".workspace-split.mod-right-split");
    const originalWidth = await sidebar.evaluate(element => {
      const previous = element.style.width;
      element.style.width = "200px";
      return previous;
    });
    assert.ok((await sidebar.boundingBox()).width >= 300);
    assert.ok((await page.locator('.workspace-leaf-content[data-type="llms-chat"] .llms-chat-root').boundingBox()).width >= 300);
    await sidebar.evaluate((element, width) => { element.style.width = width; }, originalWidth);
    await page.evaluate(() => globalThis.app.workspace.rightSplit.collapse());
    await page.locator(".workspace:not(.is-right-sidedock-open)").waitFor();
    await page.waitForFunction(() => {
      const element = globalThis.app.workspace.rightSplit.containerEl;
      return element.getBoundingClientRect().width < 300;
    });
    await page.evaluate(() => globalThis.app.workspace.rightSplit.expand());
    await page.locator(".workspace.is-right-sidedock-open").waitFor();
    const usage = page.locator(".usage-tracker");
    const model = usage.getByRole("combobox", { name: "Chat model" });
    const originalModel = await model.evaluate(element => {
      const option = element.selectedOptions[0];
      const original = { text: option.textContent, title: element.title };
      option.textContent = "Synthetic provider: a-very-long-model-name-for-responsive-layout-testing";
      element.title = option.textContent;
      return original;
    });
    await usage.evaluate(element => { element.style.width = "600px"; });
    const wideModelWidth = (await model.boundingBox()).width;
    await usage.evaluate(element => { element.style.width = "300px"; });
    const modelLayout = await model.evaluate(element => {
      const style = element.ownerDocument.defaultView.getComputedStyle(element);
      const textWidth = element.ownerDocument.createElement("canvas").getContext("2d");
      textWidth.font = style.font;
      const tracker = element.parentElement.getBoundingClientRect();
      const select = element.getBoundingClientRect();
      return {
        width: select.width, right: select.right, trackerRight: tracker.right,
        textOverflow: style.textOverflow,
        textWidth: textWidth.measureText(element.selectedOptions[0].textContent).width,
        contentWidth: select.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      };
    });
    assert.ok(modelLayout.width < wideModelWidth);
    assert.ok(modelLayout.right <= modelLayout.trackerRight + 1);
    assert.equal(modelLayout.textOverflow, "ellipsis");
    assert.ok(modelLayout.textWidth > modelLayout.contentWidth);
    assert.match(await model.getAttribute("title"), /a-very-long-model-name/);
    await model.evaluate((element, original) => {
      element.selectedOptions[0].textContent = original.text;
      element.title = original.title;
    }, originalModel);
    await usage.evaluate(element => { element.style.width = ""; });
    const composer = page.locator(".composer");
    const context = composer.getByRole("group", { name: "Chat context" });
    const activeNote = context.getByRole("button", { name: "Active note" });
    const vault = context.getByRole("button", { name: "Vault embeddings" });
    await composer.evaluate(element => { element.style.width = "600px"; });
    assert.equal(await activeNote.locator(".context-label").isVisible(), true);
    assert.equal(await vault.locator(".context-label").isVisible(), true);
    await composer.evaluate(element => { element.style.width = "320px"; });
    assert.equal(await activeNote.locator(".context-label").isVisible(), false);
    assert.equal(await vault.locator(".context-label").isVisible(), false);
    assert.equal(await activeNote.locator("svg").isVisible(), true);
    assert.equal(await vault.locator("svg").isVisible(), true);
    const narrowLayout = await composer.evaluate(element => {
      const contextRect = element.querySelector(".segmented").getBoundingClientRect();
      const sendRect = element.querySelector(".send-actions").getBoundingClientRect();
      return { contextRight: contextRect.right, sendLeft: sendRect.left, rowDifference: Math.abs(contextRect.top - sendRect.top) };
    });
    assert.ok(narrowLayout.contextRight <= narrowLayout.sendLeft);
    assert.ok(narrowLayout.rowDifference < 10);
    assert.equal(await activeNote.getAttribute("aria-pressed"), "true");
    await activeNote.click();
    await page.waitForFunction(() => globalThis.document.querySelector('[aria-label="Active note"]')?.getAttribute("aria-pressed") === "false");
    assert.equal(await page.getByText("No new vault context").count(), 0);
    await activeNote.click();
    await page.waitForFunction(() => globalThis.document.querySelector('[aria-label="Active note"]')?.getAttribute("aria-pressed") === "true");
    await vault.waitFor();
    assert.equal(await vault.getAttribute("aria-pressed"), "false");
    await vault.click();
    await page.waitForFunction(() => globalThis.document.querySelector('[aria-label="Vault embeddings"]')?.getAttribute("aria-pressed") === "true");
    await vault.click();
    await page.waitForFunction(() => globalThis.document.querySelector('[aria-label="Vault embeddings"]')?.getAttribute("aria-pressed") === "false");
    await composer.evaluate(element => { element.style.width = ""; });
    await composer.getByRole("button", { name: "Send" }).waitFor();
    const toolToggle = page.getByRole("button", { name: /Default tool actions/ });
    const toolHeader = toolToggle.locator("..");
    const allowPill = toolToggle.locator(".pill.allow");
    await toolHeader.evaluate(element => { element.style.width = "600px"; });
    assert.equal(await allowPill.locator(".pill-icon").isVisible(), false);
    assert.notEqual(await allowPill.locator(".pill-label").evaluate(element => element.ownerDocument.defaultView.getComputedStyle(element).position), "absolute");
    assert.ok(await badgeGap(allowPill) >= 2);
    assert.equal(await page.getByRole("button", { name: /Default tool actions.*Allow 1.*Ask 6/ }).count(), 1);
    await toolHeader.evaluate(element => { element.style.width = "300px"; });
    assert.equal(await allowPill.locator(".pill-icon").isVisible(), true);
    assert.equal(await allowPill.locator(".pill-label").evaluate(element => element.ownerDocument.defaultView.getComputedStyle(element).position), "absolute");
    assert.equal(await page.getByRole("button", { name: /Default tool actions.*Allow.*Ask/ }).count(), 1);
    await toolHeader.evaluate(element => { element.style.width = ""; });
    const privacyToggle = page.getByRole("button", { name: /Privacy scanner decisions/ });
    assert.equal(await privacyToggle.locator(".pill-icon").isVisible(), true);
    assert.equal(await page.getByRole("button", { name: /Privacy scanner decisions.*None/ }).count(), 1);
    await privacyToggle.click();
    const card = page.locator(".saved-notes-card");
    const scroll = await card.evaluate(element => {
      const spacer = element.ownerDocument.createElement("div");
      spacer.style.cssText = "height: 160vh; flex: none";
      element.appendChild(spacer);
      const view = element.ownerDocument.defaultView;
      const style = view.getComputedStyle(element);
      element.scrollTop = element.scrollHeight;
      const result = {
        maxHeight: parseFloat(style.maxHeight),
        expectedHeight: view.innerHeight * 0.8,
        height: element.getBoundingClientRect().height,
        overflow: style.overflowY,
        scrollTop: element.scrollTop
      };
      spacer.remove();
      return result;
    });
    assert.ok(Math.abs(scroll.maxHeight - scroll.expectedHeight) < 1);
    assert.ok(Math.abs(scroll.height - scroll.expectedHeight) < 1);
    assert.equal(scroll.overflow, "auto");
    assert.ok(scroll.scrollTop > 0);
    const configurer = page.getByRole("button", { name: /Configure note defaults/ });
    await configurer.click();
    await page.getByRole("combobox", { name: "Search and select note for privacy defaults" }).waitFor();
    assert.equal(await configurer.getAttribute("aria-expanded"), "true");
    const notePicker = page.getByRole("combobox", { name: "Search and select note for privacy defaults" });
    await notePicker.click();
    const noteList = page.getByRole("listbox", { name: "Vault notes" });
    await noteList.waitFor();
    assert.equal(await notePicker.getAttribute("aria-controls"), await noteList.getAttribute("id"));
    await page.getByRole("option", { name: /E2E test note\.md/ }).click();
    const action = page.getByLabel("Session privacy action for email-address on E2E test note.md");
    await action.selectOption("redact");
    const noteIndicator = page.locator('section[aria-label="Privacy scanner decisions"] .drawer-header .pill');
    assert.equal(await noteIndicator.locator(".pill-icon").isVisible(), true);
    assert.match(await noteIndicator.innerText(), /1/);
    await page.getByRole("button", { name: "Collapse", exact: true }).click();
    assert.equal(await privacyToggle.locator(".pill.override .pill-icon").isVisible(), true);
    assert.equal(await page.getByRole("button", { name: /Privacy scanner decisions.*1 note.*Redact 1/ }).count(), 1);
    const privacyHeader = privacyToggle.locator("..");
    await privacyHeader.evaluate(element => { element.style.width = "600px"; });
    assert.ok(await badgeGap(privacyToggle.locator(".pill").first(), true) >= 2);
    assert.ok(await badgeGap(privacyToggle.locator(".pill.override")) >= 2);
    await privacyHeader.evaluate(element => { element.style.width = ""; });
    await privacyToggle.click();
    const heading = card.locator(".section-heading");
    const resetAll = heading.getByRole("button", { name: "Reset all note defaults (1)" });
    await resetAll.waitFor();
    assert.equal(await heading.locator(".section-heading-controls > span").innerText(), "1 note");
    assert.equal(await heading.locator(".section-heading-controls > span + button").count(), 1);
    await resetAll.click();
    await resetAll.waitFor({ state: "hidden" });
    assert.equal(await action.inputValue(), "");
    await configurer.click();
    assert.equal(await configurer.getAttribute("aria-expanded"), "false");
    await page.getByRole("button", { name: "Collapse", exact: true }).click();
    await page.evaluate(async () => {
      const session = globalThis.app.plugins.plugins["llms-for-vaults"].chatManager.current;
      const before = new Set(session.transcript);
      const reply = { role: "assistant", content: "Example reply" };
      session.reasoningTraces.set(reply, "Reasoning example.\n".repeat(40));
      session.transcript = [...session.transcript, reply];
      session.emit();
      const decision = session.requestToolPermission({ toolName: "vault_filenames_search", args: "meeting notes" });
      session.decideToolPermission(true);
      await decision;
      await session.reportToolResult({ status: "success" });
      await session.reportToolPolicyDecision({ toolName: "vault_obsidian_search", policy: "allow", allowed: true,
        scope: "session", args: "project" });
      await session.reportToolResult({ status: "failed" });
      await session.reportSensitiveContentAutoAction({ action: "block",
        entries: [{ ruleName: "Email address", path: "Example.md" }] });
      globalThis.__toolSmokeNotices = session.transcript.filter(notice => !before.has(notice));
    });
    const success = page.locator(".tool-activity").filter({ hasText: "vault_filenames_search" });
    const failed = page.locator(".tool-activity").filter({ hasText: "vault_obsidian_search" });
    const reasoning = page.locator("details.sent-payload").filter({ has: page.getByText("Reasoning", { exact: true }) });
    await reasoning.locator("summary").click();
    const reasoningSize = await reasoning.locator(".reasoning-body").evaluate(element => {
      const style = element.ownerDocument.defaultView.getComputedStyle(element);
      return { maxHeight: parseFloat(style.maxHeight), fontSize: parseFloat(style.fontSize),
        scrollHeight: element.scrollHeight, clientHeight: element.clientHeight };
    });
    assert.ok(Math.abs(reasoningSize.maxHeight - 8 * reasoningSize.fontSize) < 1);
    assert.ok(reasoningSize.scrollHeight > reasoningSize.clientHeight);
    await reasoning.locator("summary").click();
    await success.getByText("Succeeded", { exact: true }).waitFor();
    await failed.getByText("Failed", { exact: true }).waitFor();
    assert.match(await success.innerText(), /Query: meeting notes/);
    await success.locator("summary").click();
    await failed.locator("summary").click();
    assert.match(await success.innerText(), /Approved by you/);
    assert.match(await success.innerText(), /Scope: This call/);
    assert.match(await failed.innerText(), /Allowed by configured policy/);
    assert.match(await failed.innerText(), /Scope: This chat/);
    const layout = await success.evaluate(element => ({
      left: element.getBoundingClientRect().left,
      transcriptLeft: element.parentElement.getBoundingClientRect().left
    }));
    assert.ok(layout.left - layout.transcriptLeft < 20);
    const privacy = page.locator(".privacy-notice").filter({ hasText: "Email address on Example.md" });
    assert.equal(await privacy.evaluate(element => element.ownerDocument.defaultView.getComputedStyle(element).padding), "0px");
    await privacy.scrollIntoViewIfNeeded();
    if (process.argv.includes("--screenshot")) await page.screenshot({ path: path.join(state, "tool-calls.png") });
    await page.evaluate(async () => {
      const session = globalThis.app.plugins.plugins["llms-for-vaults"].chatManager.current;
      session.transcript = session.transcript.filter(notice => !globalThis.__toolSmokeNotices.includes(notice));
      delete globalThis.__toolSmokeNotices;
      await session.persist();
      session.emit();
    });
    await fullContextSmoke(page);
    await page.getByRole("button", { name: "Conversation actions" }).click();
    await page.getByRole("menuitem", { name: "Skills" }).click();
    await page.getByRole("heading", { name: "Skills", exact: true }).waitFor();
    assert.notEqual(await sidebar.evaluate(element => element.ownerDocument.defaultView.getComputedStyle(element).minWidth), "300px");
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
