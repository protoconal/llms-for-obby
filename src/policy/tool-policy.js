const { toolPolicyOrAsk } = require("./policy-values");

// Tools without a configured policy use the default policy (except ask_user, which defaults to Allow);
// an invalid stored value is treated as Ask.
function getToolPolicy(settings, toolName) {
  const configured = settings && settings.toolPolicies && settings.toolPolicies[toolName];
  if (configured === undefined) {
    if (toolName === "ask_user") return "allow";
    const fallback = settings && settings.defaultToolPolicy;
    return toolPolicyOrAsk(fallback);
  }
  return toolPolicyOrAsk(configured);
}

async function checkToolCallPolicy(settings, toolName, args, requestPermission) {
  const policy = getToolPolicy(settings, toolName);
  if (policy === "allow") return { allowed: true, policy, reason: "allowed by policy" };
  if (policy === "deny") return { allowed: false, policy, reason: "denied by policy" };
  const allowed = typeof requestPermission === "function" &&
    await requestPermission({ toolName, args }) === true;
  return { allowed, policy, reason: allowed ? "approved by user" : "not approved" };
}

module.exports = { getToolPolicy, checkToolCallPolicy };
