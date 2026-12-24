const test = require("node:test");
const assert = require("node:assert/strict");
const { requireWithMocks } = require("../../test-support/obsidian-mock");

class Setting {
  constructor() { this.buttons = []; Setting.instances.push(this); }
  setName(name) { this.name = name; return this; }
  setHeading() { return this; }
  setDesc(description) { this.description = description; return this; }
  addButton(callback) {
    const button = {
      setButtonText(text) { this.text = text; return this; },
      setWarning() { return this; },
      setCta() { return this; },
      setDisabled() { return this; },
      onClick(handler) { this.click = handler; return this; }
    };
    this.buttons.push(button);
    callback(button);
    return this;
  }
  addToggle(callback) {
    this.toggle = {
      setValue(value) { this.value = value; return this; },
      onChange(handler) { this.change = handler; return this; }
    };
    callback(this.toggle);
    return this;
  }
  addText(callback) {
    this.addTextArea(callback);
    this.input = this.textArea;
    return this;
  }
  addTextArea(callback) {
    const listeners = {};
    const area = {
      value: "",
      inputEl: { rows: 0, addEventListener(type, handler) { listeners[type] = handler; } },
      blur: () => listeners.blur(),
      setPlaceholder() { return this; },
      setValue(value) { this.value = value; return this; },
      getValue() { return this.value; }
    };
    this.textArea = area;
    callback(area);
    return this;
  }
}
Setting.instances = [];

const notices = [];
class Notice { constructor(message) { notices.push(message); } }
class Modal {}

// A minimal stand-in for the Obsidian element helpers the panel uses, enough to find inputs and fire their handlers.
class FakeElement {
  constructor(tag, options = {}) {
    this.tag = tag;
    this.cls = options.cls ?? "";
    this.attr = options.attr ?? {};
    this.text = options.text ?? "";
    this.children = [];
    this.value = "";
    this.hidden = false;
  }
  createEl(tag, options) { const child = new FakeElement(tag, options); this.children.push(child); return child; }
  createDiv(options) { return this.createEl("div", options); }
  setText(text) { this.text = text; }
  toggleClass() {}
  click() { this.clicked = true; }
  remove() { this.removed = true; }
  find(predicate, found = []) {
    for (const child of this.children) { if (predicate(child)) found.push(child); child.find(predicate, found); }
    return found;
  }
}

const { privacyPanel } = requireWithMocks("src/settings/privacy-panel", { obsidian: { Setting, Notice, Modal } });

const ALL = "all_vault_content";
const rule = (id, name = id, pattern = id) => ({ id, name, pattern, targets: [ALL] });

function setup(rules, colors = {}) {
  Setting.instances = [];
  notices.length = 0;
  let saves = 0, redraws = 0;
  const plugin = {
    settings: { piiRules: rules, piiRuleColors: colors, subpluginTools: {}, mcpServers: [] },
    saveSettings: async () => { saves++; }
  };
  const el = new FakeElement("div");
  privacyPanel(el, plugin, { app: {}, redraw: () => { redraws++; } });
  const file = el.find(child => child.tag === "input" && child.attr.type === "file")[0];
  const button = text => Setting.instances.flatMap(setting => setting.buttons).find(candidate => candidate.text === text);
  const importText = async text => {
    file.files = [{ text: async () => text }];
    await file.onchange();
  };
  return { plugin, el, file, importText, button, counts: () => ({ saves, redraws }) };
}

const file = rules => JSON.stringify({ version: 1, rules });

test("privacy sections are rendered as open collapsible cards", () => {
  const { el } = setup([]);
  const cards = el.find(child => child.tag === "details");
  assert.equal(cards.length, 3);
  assert.deepEqual(cards.map(card => card.open), [true, true, true]);
  assert.deepEqual(
    cards.map(card => card.find(child => child.tag === "summary")[0].text),
    ["Local LLM data loss prevention", "Personal-information patterns", "Remote media in replies"]
  );
});

test("a good import merges by ID, saves once, announces the total and redraws", async () => {
  const { plugin, importText, counts } = setup([rule("keep"), rule("update", "Old")]);
  await importText(file([{ ...rule("update", "New"), pattern: "changed" }, rule("added")]));
  assert.deepEqual(plugin.settings.piiRules.map(item => item.id), ["keep", "update", "added"]);
  assert.equal(plugin.settings.piiRules[1].name, "New");
  assert.deepEqual(notices, ["Imported privacy rules. 3 rule(s) are now configured."]);
  assert.deepEqual(counts(), { saves: 1, redraws: 1 });
});

test("DLP settings reject remote readers and roll back failed saves", async () => {
  const { plugin } = setup([]);
  const endpoint = Setting.instances.find(setting => setting.name === "DLP Ollama endpoint").input;
  endpoint.setValue("https://remote.example/dlp");
  await endpoint.blur();
  assert.equal(plugin.settings.dlpUrl, undefined);
  assert.equal(endpoint.value, "http://127.0.0.1:11434");
  assert.match(notices.at(-1), /must be on loopback/);

  const toggle = Setting.instances.find(setting => setting.name === "Enable local LLM DLP").toggle;
  plugin.saveSettings = async () => { throw new Error("disk full"); };
  await toggle.change(true);
  assert.equal(plugin.settings.dlpEnabled, undefined);
  assert.equal(toggle.value, false);
  assert.match(notices.at(-1), /disk full/);
});

test("development bypass allows saving a remote endpoint and cannot be silently disabled for it", async () => {
  const { plugin } = setup([]);
  const toggle = Setting.instances.find(setting => setting.name === "Development: allow remote DLP reader").toggle;
  const endpoint = Setting.instances.find(setting => setting.name === "DLP Ollama endpoint").input;
  assert.equal(toggle.value, false);
  await toggle.change(true);
  assert.equal(plugin.settings.dlpAllowRemoteDev, true);
  endpoint.setValue("https://remote.example");
  await endpoint.blur();
  assert.equal(plugin.settings.dlpUrl, "https://remote.example");
  await toggle.change(false);
  assert.equal(plugin.settings.dlpAllowRemoteDev, true);
  assert.equal(toggle.value, true);
  assert.match(notices.at(-1), /loopback/);
  endpoint.setValue("http://127.0.0.1:11434");
  await endpoint.blur();
  await toggle.change(false);
  assert.equal(plugin.settings.dlpAllowRemoteDev, false);
  plugin.saveSettings = async () => { throw new Error("disk full"); };
  await toggle.change(true);
  assert.equal(plugin.settings.dlpAllowRemoteDev, false);
  assert.equal(toggle.value, false);
  assert.match(notices.at(-1), /disk full/);
});

test("a failed import leaves the rules, colours and saved settings untouched and says why", async () => {
  const original = [rule("one"), rule("two")];
  const colors = { one: "#112233" };
  const { plugin, importText, file: input, counts } = setup(original, colors);
  const snapshot = JSON.stringify(plugin.settings);
  const bad = [
    ["{not json", /Could not import privacy rules: Could not parse privacy rules JSON/],
    [JSON.stringify({ version: 2, rules: [] }), /Unsupported privacy rules file/],
    [file([rule("one"), rule("one")]), /invalid or duplicate ID/],
    [file([{ ...rule("x"), pattern: "(" }]), /invalid RE2 pattern/],
    [file([{ ...rule("x"), targets: ["no_such_tool"] }]), /invalid tool targets/],
    // One bad rule rejects the whole file, even when the others are fine.
    [file([rule("fine"), { ...rule("broken"), name: "" }]), /needs a name/]
  ];
  for (const [text, message] of bad) {
    notices.length = 0;
    await importText(text);
    assert.equal(notices.length, 1, text);
    assert.match(notices[0], message);
    assert.equal(JSON.stringify(plugin.settings), snapshot, `settings changed after: ${text}`);
    assert.equal(input.value, "", "the file input is cleared so the same file can be chosen again");
  }
  assert.deepEqual(counts(), { saves: 0, redraws: 0 }, "nothing was saved or redrawn");
});

test("choosing no file does nothing, and the same file can be imported again afterwards", async () => {
  const { plugin, file: input, importText, counts } = setup([rule("one")]);
  input.files = [];
  await input.onchange();
  input.files = null;
  await input.onchange();
  assert.deepEqual(counts(), { saves: 0, redraws: 0 });
  assert.deepEqual(notices, []);
  await importText("{bad");
  await importText(file([rule("two")]));
  assert.deepEqual(plugin.settings.piiRules.map(item => item.id), ["one", "two"]);
});

test("rule colours are display preferences: imports never read or change them, and exports never contain them", async () => {
  const rules = [rule("one"), rule("two")];
  const colors = { one: "#112233", gone: "#445566" };
  const { plugin, importText, button } = setup(rules, colors);
  await importText(file([{ ...rule("two", "Two"), color: "#ff0000" }, rule("three")]));
  assert.deepEqual(plugin.settings.piiRuleColors, colors);
  assert.equal(plugin.settings.piiRules.some(item => "color" in item), false);

  const blobs = [];
  const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = blob => { blobs.push(blob); return "blob:test"; };
  URL.revokeObjectURL = () => {};
  try {
    button("Export JSON").click();
    const exported = await blobs[0].text();
    assert.equal(exported, JSON.stringify({ version: 1, rules: plugin.settings.piiRules }, null, 2) + "\n");
    assert.equal(exported.includes("#112233"), false);
    assert.equal(exported.includes("color"), false);
    assert.deepEqual(JSON.parse(exported).rules.map(item => item.id), ["one", "two", "three"]);
  } finally { URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke; }
});

test("the colour circle shows the chosen or default colour, saves a new choice, and removing a rule forgets its colour", async () => {
  const { plugin, el, counts } = setup([rule("one"), rule("two")], { one: "#112233" });
  const swatches = el.find(child => child.cls === "llms-rule-color");
  assert.equal(swatches.length, 2);
  assert.equal(swatches[0].value, "#112233");
  assert.equal(swatches[1].value, require("../../src/settings/rule-colors").defaultRuleColor("two"));

  swatches[1].value = "#AABBCC";
  await swatches[1].onchange();
  assert.deepEqual(plugin.settings.piiRuleColors, { one: "#112233", two: "#aabbcc" });
  assert.equal(counts().saves, 1);

  const remove = el.find(child => child.tag === "button" && child.text === "Remove")[0];
  await remove.onclick();
  assert.deepEqual(plugin.settings.piiRules.map(item => item.id), ["two"]);
  assert.deepEqual(plugin.settings.piiRuleColors, { two: "#aabbcc" });
  assert.equal(counts().redraws, 1);
});

test("a colour that cannot be saved is rolled back with a notice", async () => {
  const { plugin, el } = setup([rule("one")], { one: "#112233" });
  plugin.saveSettings = async () => { throw new Error("disk full"); };
  const [swatch] = el.find(child => child.cls === "llms-rule-color");
  swatch.value = "#aabbcc";
  await swatch.onchange();
  assert.deepEqual(plugin.settings.piiRuleColors, { one: "#112233" });
  assert.match(notices.at(-1), /Rule colour not saved: disk full/);
});

test("the remote media host list is sanitized and saved when the field loses focus", async () => {
  const { plugin, counts } = setup([rule("keep")]);
  plugin.settings.remoteMediaAllowedHosts = [];
  const area = Setting.instances.find(setting => setting.name === "Hosts loaded without review").textArea;
  area.setValue("Upload.Wikimedia.org\nhttps://bad.test\n\nupload.wikimedia.org, cdn.example.com");
  await area.blur();
  assert.deepEqual(plugin.settings.remoteMediaAllowedHosts, ["upload.wikimedia.org", "cdn.example.com"]);
  assert.equal(area.getValue(), "upload.wikimedia.org\ncdn.example.com");
  assert.equal(counts().saves, 1);
});
