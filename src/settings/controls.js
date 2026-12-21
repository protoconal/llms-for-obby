// Adds the Ask / Allow / Deny choices to an Obsidian dropdown and returns it.
function addPolicyOptions(dropdown) {
  return dropdown.addOption("ask", "Ask").addOption("allow", "Allow").addOption("deny", "Deny");
}

module.exports = { addPolicyOptions };
