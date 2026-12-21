// Review step for remote media in chat replies: clicking a placeholder opens this modal, which shows the decoded URL
// and the exfiltration signals from remote-media-risk.js before anything is fetched.
const { Modal, Setting, Notice } = require("obsidian");
const { analyzeRemoteMedia } = require("./remote-media-risk");
const { INLINE_DOCUMENT } = require("./remote-media");
const { validatePiiRules } = require("../../policy/pii-rules");
const { TOOL_DEFINITIONS } = require("../../tools/tool-catalog");

const LEVEL_TEXT = {
  low: "Low: no signs of conversation data in this URL.",
  medium: "Medium: the URL has features often used to smuggle data out. Check the details below.",
  high: "High: the URL appears to contain text from this chat. Loading it would send that text to the server."
};

// What the model was given in this chat (system context, notes, tool results and your messages), excluding its own
// replies, which naturally contain the URL. Overlap with this text is the strongest exfiltration signal.
function modelContextTexts(session) {
  const texts = [];
  const add = message => {
    if (!message || message.role === "assistant") return;
    if (typeof message.content === "string") texts.push(message.content);
    else if (message.content !== undefined && message.content !== null) texts.push(JSON.stringify(message.content));
  };
  for (const requests of session.requestTraces?.values?.() || []) {
    for (const request of requests || []) for (const message of request.messages || []) add(message);
  }
  for (const message of session.history || []) add(message);
  if (typeof session.summary === "string" && session.summary) texts.push(session.summary);
  return texts;
}

function privacyRules(settings) {
  try {
    return { rules: validatePiiRules(settings.piiRules || [], TOOL_DEFINITIONS.map(tool => tool.function.name),
      { allowEmptyPatterns: true }) };
  } catch (error) {
    return { rules: [], error: error.message };
  }
}

function allowedHosts(settings) {
  return new Set(Array.isArray(settings.remoteMediaAllowedHosts) ? settings.remoteMediaAllowedHosts : []);
}

function hostnameOf(url) {
  try { return new URL(url.startsWith("//") ? `https:${url}` : url).hostname.toLowerCase(); } catch { return ""; }
}

function analyze(session, settings, urls) {
  const { rules, error } = privacyRules(settings);
  const result = analyzeRemoteMedia(urls.filter(url => url !== INLINE_DOCUMENT),
    { contextTexts: modelContextTexts(session), rules });
  if (error && result.level === "low") result.level = "medium";
  return { ...result, rulesError: error, inlineDocument: urls.includes(INLINE_DOCUMENT) };
}

class RemoteMediaReviewModal extends Modal {
  constructor(app, { kind, review }, resolve) {
    super(app);
    this.kind = kind;
    this.review = review;
    this.resolve = resolve;
  }
  onOpen() {
    const { contentEl, review, kind } = this;
    const hosts = [...new Set(review.analyses.map(analysis => analysis.parts.hostname))];
    this.titleEl.setText(`Review remote ${kind}`);
    contentEl.addClass("llms-media-review");
    contentEl.createDiv({ cls: `llms-media-risk is-${review.level}`, text: `Risk ${LEVEL_TEXT[review.level]}` });
    contentEl.createEl("p", { cls: "setting-item-description",
      text: `Loading contacts ${hosts.join(", ") || "a remote server"}, which also learns your IP address and that this reply was displayed.` });
    if (review.rulesError) {
      contentEl.createEl("p", { cls: "llms-media-warning", text: `Privacy rules could not be checked: ${review.rulesError}` });
    }
    if (review.inlineDocument) {
      contentEl.createEl("p", { cls: "llms-media-warning",
        text: "This item includes an inline document (srcdoc) that can load anything; it has no address to review and is removed when loading without query strings." });
    }
    for (const analysis of review.analyses) this.renderUrl(contentEl, analysis);

    const hasQueries = review.analyses.some(analysis => analysis.parts.hasQuery || analysis.parts.fragment) || review.inlineDocument;
    const strippedOffered = hasQueries && review.strippedLevel !== "high";
    let confirmed = review.level !== "high";
    let allowHost = false;
    if (review.level === "high") {
      new Setting(contentEl).setName(`I understand this may send conversation data to ${hosts.join(", ")}`)
        .addToggle(toggle => toggle.setValue(false).onChange(value => { confirmed = value; fullButton?.setDisabled(!value); }));
    }
    if (review.level === "low" && hosts.length === 1) {
      new Setting(contentEl).setName(`Always load low-risk media from ${hosts[0]} without asking`)
        .setDesc("Adds the host to Settings → Privacy → Remote media. Media with any risk signal is still reviewed.")
        .addToggle(toggle => toggle.setValue(false).onChange(value => { allowHost = value; }));
    }
    let fullButton;
    const buttons = new Setting(contentEl);
    buttons.addButton(button => button.setButtonText("Cancel").onClick(() => this.decide(null)));
    buttons.addButton(button => button.setButtonText("Copy link").onClick(async () => {
      try {
        await navigator.clipboard.writeText(review.analyses.map(analysis => analysis.parts.href).join("\n"));
        new Notice("Link copied. It was not loaded.");
      } catch {
        new Notice("Could not copy the link.");
      }
    }));
    if (strippedOffered) {
      buttons.addButton(button => {
        button.setButtonText("Load without query string").onClick(() => this.decide("stripped", allowHost));
        if (review.level !== "low" && review.strippedLevel === "low") button.setCta();
      });
    }
    buttons.addButton(button => {
      fullButton = button;
      button.setButtonText("Load full URL").setDisabled(!confirmed).onClick(() => {
        if (confirmed) this.decide("full", allowHost);
      });
      if (review.level === "low") button.setCta();
      else button.buttonEl.addClass("mod-warning");
    });
  }
  renderUrl(parent, analysis) {
    const { parts, signals } = analysis;
    const section = parent.createDiv({ cls: "llms-media-url" });
    section.createEl("pre", { cls: "llms-media-href", text: parts.href });
    const table = section.createEl("dl", { cls: "llms-media-parts" });
    const row = (label, value) => {
      table.createEl("dt", { text: label });
      table.createEl("dd", { text: value });
    };
    row("Host", parts.host);
    if (parts.subdomains.length) row("Subdomain", parts.subdomains.join("."));
    if (parts.segments.length) row("Path", `/${parts.segments.join("/")}`);
    for (const param of parts.params) row(`Query: ${param.name}`, param.value);
    if (parts.fragment) row("Fragment", parts.fragment);
    if (signals.length) {
      const list = section.createEl("ul", { cls: "llms-media-signals" });
      for (const signal of signals) list.createEl("li", { cls: `is-${signal.level}`, text: signal.detail });
    }
  }
  decide(action, allowHost = false) {
    const resolve = this.resolve;
    this.resolve = null;
    this.close();
    resolve?.({ action, allowHost });
  }
  onClose() {
    this.contentEl.empty();
    if (this.resolve) {
      const resolve = this.resolve;
      this.resolve = null;
      resolve({ action: null, allowHost: false });
    }
  }
}

// The allow and review hooks for renderGatedMarkdown in one chat session.
function remoteMediaGate(plugin, session, app) {
  return {
    // Allowlisted hosts load without a click only when nothing about the URL looks risky.
    allow: (element, { urls }) => {
      const hosts = allowedHosts(plugin.settings);
      if (!hosts.size || !urls.every(url => hosts.has(hostnameOf(url)))) return false;
      return analyze(session, plugin.settings, urls).level === "low";
    },
    review: ({ kind, urls }) => new Promise(resolve => {
      const review = analyze(session, plugin.settings, urls);
      new RemoteMediaReviewModal(app, { kind, review }, async ({ action, allowHost }) => {
        if (action && allowHost) {
          const host = review.analyses[0]?.parts.hostname;
          const hosts = allowedHosts(plugin.settings);
          if (host && !hosts.has(host)) {
            plugin.settings.remoteMediaAllowedHosts = [...hosts, host];
            try { await plugin.saveSettings(); } catch (error) { new Notice(`Could not save the host: ${error.message}`); }
          }
        }
        resolve(action);
      }).open();
    })
  };
}

module.exports = { RemoteMediaReviewModal, modelContextTexts, remoteMediaGate };
