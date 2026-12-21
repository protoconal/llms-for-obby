const TOOL_POLICY_VALUES = ["ask", "allow", "deny"];
const NOTE_PII_ACTIONS = ["allow", "redact", "block"];

// A missing or unrecognised stored policy is treated as Ask.
function toolPolicyOrAsk(value) {
  return TOOL_POLICY_VALUES.includes(value) ? value : "ask";
}

module.exports = { TOOL_POLICY_VALUES, NOTE_PII_ACTIONS, toolPolicyOrAsk };
