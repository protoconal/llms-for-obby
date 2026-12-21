const { groupMatchesByText } = require("../policy/pii-scan");

const MORE_MATCHES_TEXT = "More matches were found than are shown here.";

// Lists each matched text with the rules it breaks, using Obsidian's createEl helpers on `el`.
function renderSensitiveMatches(el, rules, { label = "Breaks", contexts = true, ruleClass = "" } = {}) {
  const list = el.createEl("ul");
  for (const group of groupMatchesByText(rules)) {
    const item = list.createEl("li");
    item.createEl("code", { text: group.text });
    item.createEl("div", { text: `${label}: ${group.rules.join(", ")}`, ...(ruleClass && { cls: ruleClass }) });
    if (contexts) for (const context of group.contexts) item.createEl("div", { text: `Context: ${context}` });
  }
  if (rules.some(rule => rule.moreMatches)) el.createEl("p", { text: MORE_MATCHES_TEXT });
}

module.exports = { MORE_MATCHES_TEXT, renderSensitiveMatches };
