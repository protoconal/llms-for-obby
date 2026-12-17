const { checkToolCallPolicy, DEFAULT_PII_RULES, findSensitiveContent, summarizeSensitiveContent, validatePiiRules } = require("./tool-policy");
const { endpoint, jsonRequest, isOpenRouter } = require("./http");
const { estimatedTokens, positiveInteger } = require("./limits");
const { DEFAULT_MAX_TOOL_CALLS } = require("./constants");
const { TOOL_DEFINITIONS, availableTools, chatInputEstimate, toolArguments, toolByName } = require("./tools");

// Runs one chat turn, executing any tool calls the model requests until it returns text.
async function runChat(settings, limitsTracker, messages, options = {}) {
  const { onLimitWarning = null, onUsage = null, requestToolPermission = null, onToolPolicyDecision = null,
    onSensitiveContent = null, enforceBudget = false } = options;
  const s = settings;
  const piiRules = s.piiScanEnabled === true
    ? validatePiiRules(s.piiRules || DEFAULT_PII_RULES,
      TOOL_DEFINITIONS.map(tool => tool.function.name), { allowEmptyPatterns: true })
    : [];
  const approvedSensitiveMessages = new WeakMap();
  const maxTokens = Number.isSafeInteger(s.chatMaxTokens) && s.chatMaxTokens > 0 ? s.chatMaxTokens : 0;
  const bypassToolCallLimit = s.bypassToolCallLimit === true;
  const maxToolCalls = Number.isSafeInteger(s.maxToolCalls) && s.maxToolCalls > 0
    ? s.maxToolCalls
    : DEFAULT_MAX_TOOL_CALLS;
  const limits = await limitsTracker.discover("chat", onLimitWarning);
  const budget = enforceBudget ? await limitsTracker.chatBudget(onLimitWarning) : null;
  if (s.chatProvider !== "ollama") {
    await limitsTracker.warn("Remote chat providers may truncate inputs without reporting it; exact token counts and routed-provider limits are unavailable.", onLimitWarning);
  }
  const conversation = messages.slice();
  const ollama = s.chatProvider === "ollama";
  let toolCount = 0;
  const approveSensitiveContent = async () => {
    if (!piiRules.length) return;
    const findings = findSensitiveContent(conversation, piiRules, approvedSensitiveMessages);
    if (!findings.length) return;
    const approval = typeof onSensitiveContent === "function"
      ? await onSensitiveContent(summarizeSensitiveContent(findings))
      : false;
    if (approval !== true) throw new Error("Chat request blocked: privacy rules matched and the content was not approved.");
    for (const finding of findings) {
      const approvedRules = approvedSensitiveMessages.get(finding.message) || new Set();
      approvedRules.add(finding.ruleId);
      approvedSensitiveMessages.set(finding.message, approvedRules);
    }
  };
  while (true) {
    const available = availableTools(options);
    const tools = available.length && (bypassToolCallLimit || toolCount < maxToolCalls) ? available : undefined;
    if (budget !== null && chatInputEstimate(conversation, tools ? options : {}) > budget) {
      throw new Error("Chat input exceeds the estimated prompt budget; reduce the context or increase the configured context limit. No content was omitted.");
    }
    const estimate = conversation.reduce((sum, message) =>
      sum + estimatedTokens(JSON.stringify(message ?? {})), 0);
    if (limits?.promptTokens && estimate > limits.promptTokens) {
      throw new Error(`Chat input may exceed the published ${limits.promptTokens}-token per-request prompt limit; its UTF-8 byte-based estimate is ${estimate} bytes, not an exact token count.`);
    }
    if (limits?.context && estimate + maxTokens >= limits.context) {
      await limitsTracker.warn(`The chat input's UTF-8 byte-based token estimate plus requested reply reaches the published ${limits.context}-token model context; the estimate excludes message framing, is not exact, and the routed provider may have a different limit.`, onLimitWarning);
    }
    await approveSensitiveContent();
    const result = ollama
      ? await jsonRequest(endpoint(s.chatUrl, "/api/chat"), "POST",
        { model: s.chatModel, messages: conversation, stream: false, truncate: false, shift: false,
          ...(tools && { tools }), ...(maxTokens && { options: { num_predict: maxTokens } }) }, s.chatKey)
      : await jsonRequest(endpoint(s.chatUrl, "/chat/completions"), "POST",
        { model: s.chatModel, messages: conversation, stream: false, ...(tools && { tools }),
          ...(maxTokens && { max_tokens: maxTokens }), ...(isOpenRouter(s.chatUrl) && {
            provider: { zdr: true, ...(tools && { require_parameters: true }) }
          }) }, s.chatKey);
    if (typeof onUsage === "function") {
      const usage = result.usage || (ollama ? {
        prompt_tokens: result.prompt_eval_count,
        completion_tokens: result.eval_count,
        total_tokens: Number.isFinite(result.prompt_eval_count) && Number.isFinite(result.eval_count)
          ? result.prompt_eval_count + result.eval_count : undefined
      } : null);
      const cost = usage?.cost;
      await onUsage({
        promptTokens: positiveInteger(usage?.prompt_tokens),
        completionTokens: positiveInteger(usage?.completion_tokens),
        totalTokens: positiveInteger(usage?.total_tokens),
        cost: typeof cost === "number" && Number.isFinite(cost) ? cost
          : typeof cost === "string" && cost.trim() && Number.isFinite(Number(cost)) ? Number(cost) : null,
        contextEstimate: estimate,
        contextLimit: limits?.context || null
      });
    }
    const message = ollama ? result.message : result.choices?.[0]?.message;
    const calls = message?.tool_calls;
    if (calls !== undefined && !Array.isArray(calls)) throw new Error("Chat endpoint returned invalid tool calls.");
    if (!calls?.length) {
      if (typeof message?.content !== "string" || !message.content.trim()) throw new Error("Chat endpoint returned no text.");
      return message.content;
    }
    if (!tools) {
      if (available.length && !bypassToolCallLimit && toolCount >= maxToolCalls) {
        throw new Error(`Chat exceeded the configured tool call limit of ${maxToolCalls}.`);
      }
      throw new Error("Chat endpoint requested an unavailable tool.");
    }
    if (!bypassToolCallLimit && toolCount + calls.length > maxToolCalls) {
      throw new Error(`Chat exceeded the configured tool call limit of ${maxToolCalls}.`);
    }
    if (message.role !== "assistant") throw new Error("Chat endpoint returned an invalid tool call message.");
    const ids = new Set();
    const tasks = calls.map(call => {
      if (!call || call.type !== "function" && !(ollama && call.type === undefined) ||
          !tools.some(tool => tool.function.name === call.function?.name)) {
        throw new Error("Chat endpoint requested an unknown or invalid tool.");
      }
      if (!ollama && (typeof call.id !== "string" || !call.id || ids.has(call.id))) {
        throw new Error("Chat endpoint returned invalid tool call IDs.");
      }
      ids.add(call.id);
      const tool = toolByName(call.function.name);
      return { name: call.function.name, tool, args: tool.parse(toolArguments(call)) };
    });
    conversation.push(message);
    await approveSensitiveContent();
    for (let i = 0; i < calls.length; i++) {
      toolCount++;
      const task = tasks[i];
      let content;
      const policyDecision = await checkToolCallPolicy(s, task.name, task.args, requestToolPermission);
      if (task.tool.interactive || policyDecision.policy !== "ask") {
        if (typeof onToolPolicyDecision === "function") await onToolPolicyDecision({
          toolName: task.name, policy: policyDecision.policy, allowed: policyDecision.allowed
        });
      }
      if (!policyDecision.allowed) {
        content = JSON.stringify({ denied: true, reason: `Tool call ${policyDecision.reason}.` });
      } else if (task.tool.interactive) {
        content = task.tool.format(await options[task.tool.option](task.args));
      } else {
        const handler = options[task.tool.option];
        if (typeof handler !== "function") throw new Error(`Tool handler is unavailable: ${task.name}.`);
        content = await handler(task.args);
        if (typeof content !== "string") throw new Error(`Tool handler returned invalid results: ${task.name}.`);
      }
      const toolMessage = ollama
        ? { role: "tool", tool_name: task.name, content }
        : { role: "tool", tool_call_id: calls[i].id, content };
      Object.defineProperty(toolMessage, "piiToolName", { value: task.name });
      conversation.push(toolMessage);
    }
  }
}

module.exports = { runChat };
