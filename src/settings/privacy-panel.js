const { Modal, Setting, Notice } = require("obsidian");
const { ALL_VAULT_CONTENT, exportPiiRules, importPiiRules, validatePiiRules } = require("../policy/pii-rules");
const { ruleColor, sanitizeRuleColors } = require("./rule-colors");
const { privacyToolTargets } = require("../policy/privacy-targets");
const { TOOL_NAMES, sanitizeHostList } = require("./settings-schema");
const { DLP_DEFAULTS } = require("../shared/constants");
const { validateDlpSettings, scanDlp } = require("../policy/llm-dlp");
const { saveSetting } = require("./save-setting");

class RuleTargetsModal extends Modal {
  constructor(app, ruleName, options, selected, onSubmit) {
    super(app);
    this.ruleName = ruleName;
    this.options = options;
    this.all = selected.includes(ALL_VAULT_CONTENT);
    this.tools = new Set(selected.filter(value => value !== ALL_VAULT_CONTENT));
    this.onSubmit = onSubmit;
  }
  onOpen() {
    this.titleEl.setText(`Applies to: ${this.ruleName || "rule"}`);
    this.render();
  }
  render() {
    const { contentEl } = this;
    contentEl.empty();
    new Setting(contentEl).setName("All outbound content")
      .setDesc("Scan outbound chat requests and text sent to non-local embedding providers instead of individual tool calls.")
      .addToggle(t => t.setValue(this.all).onChange(value => { this.all = value; this.render(); }));
    if (!this.all) {
      const list = contentEl.createDiv({ cls: "llms-targets-list" });
      for (const [value, label] of this.options) {
        new Setting(list).setName(label).addToggle(t => t.setValue(this.tools.has(value)).onChange(on => {
          if (on) this.tools.add(value); else this.tools.delete(value);
          save.setDisabled(!this.tools.size);
        }));
      }
    }
    const footer = new Setting(contentEl);
    footer.addButton(b => b.setButtonText("Cancel").onClick(() => this.close()));
    const save = footer.addButton(b => b.setButtonText("Apply").setCta().onClick(() => {
      this.onSubmit(this.all ? [ALL_VAULT_CONTENT] : this.options.map(([value]) => value).filter(value => this.tools.has(value)));
      this.close();
    })).components[1];
    save.setDisabled(!this.all && !this.tools.size);
  }
  onClose() { this.contentEl.empty(); }
}

function privacyPanel(el, plugin, { app, redraw }) {
    const privacyCard = (title) => {
      const card = el.createEl("details", { cls: "llms-privacy-card", attr: { open: "" } });
      card.open = true;
      card.createEl("summary", { cls: "llms-privacy-card-summary", text: title });
      return card.createDiv({ cls: "llms-privacy-card-body" });
    };

    const dlpCard = privacyCard("Local LLM data loss prevention");
    dlpCard.createDiv({ cls: "llms-notice", text: "Optional second opinion from a local Ollama model. Checks remote chat requests (including context and tool results), remote embeddings, and MCP/Obsidian subplugin arguments, independently of pattern scanning. Flags health information, credentials, personal, financial and confidential details. Requires explicit approval for flags and blocks sending if scanning fails. This is a heuristic, not a privacy guarantee; it adds latency and does not redact automatically. Install Ollama and run: ollama pull qwen3:4b" });
    new Setting(dlpCard).setName("Enable local LLM DLP")
      .setDesc("Off by default. Requires loopback unless the development bypass below is enabled. Ollama cloud models are never accepted. No model is downloaded by the plugin.")
      .addToggle(toggle => toggle.setValue(plugin.settings.dlpEnabled === true).onChange(async value => {
        try {
          if (value) validateDlpSettings(plugin.settings);
          await saveSetting(plugin, "dlpEnabled", value);
        } catch (error) {
          toggle.setValue(plugin.settings.dlpEnabled === true);
          new Notice(`DLP setting not saved: ${error.message}`);
        }
      }));
    new Setting(dlpCard).setName("Development: allow remote DLP reader")
      .setDesc("WARNING: sends request content, potentially including health information and secrets, to the configured remote Ollama server BEFORE privacy approval. Use only synthetic development data and a trusted server; prefer HTTPS. Off by default. Does not bypass classification, approvals, cloud-model checks or redirect protection. Change the endpoint back to loopback before turning this off.")
      .addToggle(toggle => toggle.setValue(plugin.settings.dlpAllowRemoteDev === true).onChange(async value => {
        try {
          validateDlpSettings({ ...plugin.settings, dlpAllowRemoteDev: value });
          await saveSetting(plugin, "dlpAllowRemoteDev", value);
        } catch (error) {
          toggle.setValue(plugin.settings.dlpAllowRemoteDev === true);
          new Notice(`DLP development bypass not saved: ${error.message}`);
        }
      }));
    for (const [key, name] of [["dlpUrl", "DLP Ollama endpoint"], ["dlpModel", "DLP model"]]) {
      new Setting(dlpCard).setName(name).addText(text => {
        text.setValue(plugin.settings[key] ?? DLP_DEFAULTS[key]);
        text.inputEl.addEventListener("blur", async () => {
          try {
            const value = text.getValue().trim();
            validateDlpSettings({ ...plugin.settings, [key]: value });
            await saveSetting(plugin, key, value);
          } catch (error) {
            text.setValue(plugin.settings[key] ?? DLP_DEFAULTS[key]);
            new Notice(`DLP setting not saved: ${error.message}`);
          }
        });
      });
    }
    new Setting(dlpCard).setName("Test DLP reader")
      .setDesc("Checks the installed model with synthetic health information; never sends vault content.")
      .addButton(button => button.setButtonText("Test DLP").onClick(async () => {
        button.setDisabled(true);
        try {
          const findings = await scanDlp({ ...plugin.settings, dlpEnabled: true },
            { content: "My medical record says I have type 2 diabetes and take metformin daily." });
          if (!findings.some(finding => finding.ruleId === "llm-dlp:health")) {
            throw new Error("The reader did not flag the synthetic health example. Choose a different model or review its configuration.");
          }
          new Notice("DLP test passed: synthetic health information flagged.");
        } catch (error) { new Notice(`DLP test failed: ${error.message}`); }
        finally { button.setDisabled(false); }
      }));

    const privacyTargets = privacyToolTargets(plugin, TOOL_NAMES);
    const toolNames = privacyTargets.map(([name]) => name);
    const readRules = () => Array.isArray(plugin.settings.piiRules) ? plugin.settings.piiRules : [];
    const saveRules = async (rules, validationSetting = null) => {
      try {
        plugin.settings.piiRules = validatePiiRules(rules, toolNames, { allowEmptyPatterns: true });
        await plugin.saveSettings();
        if (validationSetting) validationSetting.setDesc("RE2 pattern saved.");
        return true;
      } catch (error) {
        if (validationSetting) validationSetting.setDesc(error.message);
        else new Notice(`Privacy rules not saved: ${error.message}`);
        return false;
      }
    };
    // Rule colours are display preferences kept outside the rules (and outside exported rule files).
    const saveColors = async colors => {
      const previous = plugin.settings.piiRuleColors;
      plugin.settings.piiRuleColors = sanitizeRuleColors(colors);
      try { await plugin.saveSettings(); }
      catch (error) {
        plugin.settings.piiRuleColors = previous;
        new Notice(`Rule colour not saved: ${error.message}`);
      }
    };
    const patternsCard = privacyCard("Personal-information patterns");
    patternsCard.createDiv({ cls: "llms-notice", text: "Each row is one rule: a name, one RE2 pattern, and the targets it applies to (all outbound chat and non-local embedding content, or selected tool calls, including configured MCP and Obsidian subplugin identities even while unavailable). Empty patterns are ignored. Matching text is shown in the approval prompt, and the circle at the start of a row is the colour that identifies the rule there (it is a display preference and is not part of exported rule files). Lookarounds and backreferences are not supported." });
    const importInput = patternsCard.createEl("input", { attr: { type: "file", accept: "application/json,.json" } });
    importInput.hidden = true;
    importInput.onchange = async () => {
      const file = importInput.files && importInput.files[0];
      if (!file) return;
      try {
        const merged = importPiiRules(await file.text(), readRules(), toolNames);
        plugin.settings.piiRules = merged;
        await plugin.saveSettings();
        new Notice(`Imported privacy rules. ${merged.length} rule(s) are now configured.`);
        redraw();
      } catch (error) {
        new Notice(`Could not import privacy rules: ${error.message}`);
      } finally { importInput.value = ""; }
    };
    new Setting(patternsCard).setName("Import/export rules")
      .setDesc("Imports JSON version 1 and merges rules by ID; matching IDs are updated.")
      .addButton(b => b.setButtonText("Import JSON").onClick(() => importInput.click()))
      .addButton(b => b.setButtonText("Export JSON").onClick(() => {
        try {
          const json = exportPiiRules(readRules(), toolNames);
          const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
          const link = patternsCard.createEl("a", { attr: { href: url, download: "llms-privacy-rules.json" } });
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (error) { new Notice(`Could not export privacy rules: ${error.message}`); }
      }));
    const targetOptions = [[ALL_VAULT_CONTENT, "All outbound content"], ...privacyTargets];
    const table = patternsCard.createEl("table", { cls: "llms-rules-table" });
    const headRow = table.createEl("thead").createEl("tr");
    for (const label of ["Name", "RE2 pattern", "Applies to", ""]) headRow.createEl("th", { text: label });
    const body = table.createEl("tbody");
    const rules = readRules();
    if (!rules.length) body.createEl("tr").createEl("td", { cls: "llms-rules-empty", text: "No rules configured.", attr: { colspan: "4" } });
    for (const rule of rules) {
      const row = body.createEl("tr", { cls: "llms-rule-row" });
      const update = (patch, cell) => saveRules(
        readRules().map(current => current.id === rule.id ? { ...current, ...patch } : current), cell);
      const field = (cell, input) => {
        const status = cell.createDiv({ cls: "llms-rule-status" });
        return async patch => {
          const ok = await update(patch, { setDesc: message => status.setText(message === "RE2 pattern saved." ? "" : message) });
          input.toggleClass("is-invalid", !ok);
        };
      };

      const nameCell = row.createEl("td");
      const nameLine = nameCell.createDiv({ cls: "llms-rule-name-line" });
      // The circle identifies the rule (also in the approval prompt); selecting it opens the colour picker.
      const swatch = nameLine.createEl("input", { cls: "llms-rule-color", attr: { type: "color", "aria-label": `Colour for rule ${rule.name}`, title: "Colour that identifies this rule in the approval prompt" } });
      swatch.value = ruleColor(plugin.settings.piiRuleColors, rule.id);
      const nameInput = nameLine.createEl("input", { attr: { type: "text", "aria-label": "Rule name" } });
      nameInput.value = rule.name;
      const saveName = field(nameCell, nameInput);
      nameInput.oninput = () => saveName({ name: nameInput.value });
      swatch.onchange = async () => {
        await saveColors({ ...sanitizeRuleColors(plugin.settings.piiRuleColors), [rule.id]: swatch.value });
      };

      const patternCell = row.createEl("td");
      const patternInput = patternCell.createEl("input", { cls: "llms-rule-pattern", attr: { type: "text", spellcheck: "false", "aria-label": "RE2 pattern" } });
      patternInput.value = rule.pattern;
      const savePattern = field(patternCell, patternInput);
      patternInput.oninput = () => savePattern({ pattern: patternInput.value });

      const targetCell = row.createEl("td");
      const toolOptions = targetOptions.filter(([value]) => value !== ALL_VAULT_CONTENT);
      const describeTargets = targets => targets.includes(ALL_VAULT_CONTENT) ? "All outbound content"
        : `${targets.length} of ${toolOptions.length} tools`;
      const targetButton = targetCell.createEl("button", { cls: "llms-rule-targets", text: describeTargets(rule.targets), attr: { "aria-label": "Choose what this rule applies to" } });
      const saveTargets = field(targetCell, targetButton);
      let currentTargets = rule.targets;
      targetButton.onclick = () => new RuleTargetsModal(app, rule.name, toolOptions, currentTargets, async targets => {
        await saveTargets({ targets });
        currentTargets = targets;
        targetButton.setText(describeTargets(targets));
      }).open();

      const actionCell = row.createEl("td", { cls: "llms-rule-actions" });
      const remove = actionCell.createEl("button", { cls: "mod-warning", text: "Remove", attr: { "aria-label": `Remove rule ${rule.name}` } });
      remove.onclick = async () => {
        plugin.settings.piiRules = readRules().filter(current => current.id !== rule.id);
        const { [rule.id]: _removed, ...remaining } = sanitizeRuleColors(plugin.settings.piiRuleColors);
        plugin.settings.piiRuleColors = remaining;
        await plugin.saveSettings();
        redraw();
      };
    }
    new Setting(patternsCard).setName("Add pattern rule").setDesc("Adds an empty rule. Enter a name, RE2 pattern and one or more targets.")
      .addButton(b => b.setButtonText("Add rule").onClick(async () => {
        const id = `custom-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        plugin.settings.piiRules = [...readRules(), { id, name: "Custom rule", pattern: "", targets: [ALL_VAULT_CONTENT] }];
        await plugin.saveSettings();
        redraw();
      }));

    const remoteMediaCard = privacyCard("Remote media in replies");
    new Setting(remoteMediaCard).setName("Hosts loaded without review")
      .setDesc("Images and other media in chat replies load only after you review them, because a reply can hide conversation text in a media URL. Media from these hostnames (one per line, for example upload.wikimedia.org) loads directly when nothing about its URL looks risky; anything flagged is still reviewed. Empty by default.")
      .addTextArea(text => {
        text.setPlaceholder("upload.wikimedia.org").setValue((plugin.settings.remoteMediaAllowedHosts || []).join("\n"));
        text.inputEl.rows = 3;
        text.inputEl.addEventListener("blur", async () => {
          const hosts = sanitizeHostList(text.getValue().split(/[\s,]+/));
          plugin.settings.remoteMediaAllowedHosts = hosts;
          text.setValue(hosts.join("\n"));
          await plugin.saveSettings();
        });
      });
}

module.exports = { privacyPanel };
