const { annotateFileSources, checkToolCallPolicy, DEFAULT_PII_RULES, findSensitiveContent, redactSensitiveContent, summarizeSensitiveContent, validatePiiRules } = require("../policy/tool-policy");
const { endpoint, jsonRequest, streamChatRequest, isOpenRouter } = require("../models/http");
const { estimatedTokens, positiveInteger } = require("../models/limits");
const { DEFAULT_MAX_TOOL_CALLS } = require("../constants");
const { TOOL_DEFINITIONS, availableToolEntries, chatInputEstimate, toolArguments } = require("../tools/tools");
const { mcpToolName } = require("../mcp/chat-tools");

// Runs one chat turn, executing any tool calls the model requests until it returns text.
async function runChat(settings, limitsTracker, messages, options = {}) {
  const { onLimitWarning = null, onUsage = null, onRequestSent = null, onBeforePrivacyScan = null,
    onReasoning = null, onStreamContent = null,
    requestToolPermission = null, onToolPolicyDecision = null,
    onSensitiveContent = null, onSensitiveContentAutoAction = null, requestExternalToolPermission = null,
    onExternalSensitiveContent = null, enforceBudget = false, silencedPiiRules = new Map(), notePiiActions = new Map(),
    sessionToolPolicies = new Map() } = options;
  const s = settings;
  const rememberedSubpluginNames = Object.keys(s.subpluginTools || {})
    .filter(name => /^obsidian_[a-f0-9]{48}$/.test(name));
  const rememberedMcpNames = (Array.isArray(s.mcpServers) ? s.mcpServers : [])
    .flatMap(server => Array.isArray(server?.toolSettings) && typeof server.id === "string"
      ? server.toolSettings.filter(tool => typeof tool?.name === "string" && tool.name)
        .map(tool => mcpToolName(server.id, tool.name))
      : []);
  const externalToolNames = (Array.isArray(options.externalTools) ? options.externalTools : [])
    .map(tool => tool?.definition?.function?.name).filter(name => typeof name === "string");
  const piiRules = s.piiScanEnabled === true
    ? validatePiiRules(s.piiRules || DEFAULT_PII_RULES,
      [...TOOL_DEFINITIONS.map(tool => tool.function.name), ...rememberedSubpluginNames,
        ...rememberedMcpNames, ...externalToolNames],
      { allowEmptyPatterns: true })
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
    while (true) {
      if (typeof onBeforePrivacyScan === "function") await onBeforePrivacyScan();
      const findings = findSensitiveContent(conversation, piiRules, approvedSensitiveMessages, silencedPiiRules);
      if (!findings.length) return;
      const blocked = [];
      const redactMap = new Map();
      const autoRedacted = [];
      for (const finding of findings) {
        for (const path of finding.paths || []) {
          const action = notePiiActions?.get(path)?.get(finding.ruleId);
          if (action === "block") {
            if (!blocked.some(item => item.path === path && item.ruleId === finding.ruleId)) {
              blocked.push({ action: "block", path, ruleId: finding.ruleId, ruleName: finding.name });
            }
          } else if (action === "redact") {
            const set = redactMap.get(path) || new Set();
            set.add(finding.ruleId);
            redactMap.set(path, set);
            if (!autoRedacted.some(item => item.path === path && item.ruleId === finding.ruleId)) {
              autoRedacted.push({ action: "redact", path, ruleId: finding.ruleId, ruleName: finding.name });
            }
          }
        }
      }
      if (blocked.length) {
        if (typeof onSensitiveContentAutoAction === "function") {
          await onSensitiveContentAutoAction({ action: "block", entries: blocked });
        }
        const summary = blocked.map(item => `${item.ruleName} on ${item.path}`).join(", ");
        throw new Error(`Chat request blocked by default action (${summary}).`);
      }
      if (redactMap.size) {
        const redacted = redactSensitiveContent(conversation, piiRules, approvedSensitiveMessages, silencedPiiRules, redactMap);
        const changed = redacted.some((msg, idx) => msg !== conversation[idx]);
        if (changed) {
          conversation.splice(0, conversation.length, ...redacted);
          if (typeof onSensitiveContentAutoAction === "function") {
            await onSensitiveContentAutoAction({ action: "redact", entries: autoRedacted });
          }
          continue;
        }
      }
      const approval = typeof onSensitiveContent === "function"
        ? await onSensitiveContent(summarizeSensitiveContent(findings))
        : false;
      if (approval && typeof approval === "object" && approval.action === "silence" &&
          findings.some(finding => finding.ruleId === approval.ruleId && finding.paths.includes(approval.path))) {
        const rules = silencedPiiRules.get(approval.path) || new Set();
        rules.add(approval.ruleId);
        silencedPiiRules.set(approval.path, rules);
        continue;
      }
      if (approval && typeof approval === "object" && approval.action === "redact") {
        const redacted = redactSensitiveContent(conversation, piiRules, approvedSensitiveMessages, silencedPiiRules);
        conversation.splice(0, conversation.length, ...redacted);
        continue;
      }
      if (approval !== true) throw new Error("Chat request blocked: privacy rules matched and the content was not approved.");
      for (const finding of findings) {
        const approvedRules = approvedSensitiveMessages.get(finding.message) || new Set();
        approvedRules.add(finding.ruleId);
        approvedSensitiveMessages.set(finding.message, approvedRules);
      }
      return;
    }
  };
  const approveExternalArguments = async task => {
    if (!piiRules.length) return;
    const message = { role: "assistant", tool_calls: [{ function: {
      name: task.name, arguments: JSON.stringify(task.args)
    } }] };
    const findings = findSensitiveContent([message], piiRules);
    if (!findings.length) return;
    const approval = typeof onExternalSensitiveContent === "function" &&
      await onExternalSensitiveContent(summarizeSensitiveContent(findings), task.tool.external.destination);
    if (approval !== true) {
      const source = task.tool.external.source === "trusted Obsidian subplugin" ? "Obsidian subplugin" : "MCP";
      throw new Error(`${source} request blocked: privacy rules matched and the content was not approved.`);
    }
  };
  while (true) {
    const available = availableToolEntries(options);
    const tools = available.length && (bypassToolCallLimit || toolCount < maxToolCalls)
      ? available.map(tool => tool.definition) : undefined;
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
    const requestUrl = ollama ? endpoint(s.chatUrl, "/api/chat") : endpoint(s.chatUrl, "/chat/completions");
    if (typeof onRequestSent === "function") {
      let providerOrigin = requestUrl;
      try { providerOrigin = new URL(requestUrl).origin; } catch (_) { /* keep raw URL if relative */ }
      const unredacted = new Set();
      const redacted = new Set();
      for (const msg of conversation) {
        if (!Array.isArray(msg?.piiFileSources)) continue;
        const msgRedacted = msg.piiRedactedPaths instanceof Set ? msg.piiRedactedPaths : null;
        for (const source of msg.piiFileSources) {
          if (!source?.path) continue;
          if (msgRedacted?.has(source.path)) redacted.add(source.path);
          else unredacted.add(source.path);
        }
      }
      await onRequestSent({
        url: requestUrl,
        providerOrigin,
        model: s.chatModel,
        messages: JSON.parse(JSON.stringify(conversation)),
        toolNames: tools ? tools.map(tool => tool.function.name) : [],
        unredactedPaths: [...unredacted],
        redactedPaths: [...redacted]
      });
    }
    const payload = ollama
      ? { model: s.chatModel, messages: conversation, stream: false, truncate: false, shift: false,
          ...(tools && { tools }), ...(maxTokens && { options: { num_predict: maxTokens } }) }
      : { model: s.chatModel, messages: conversation, stream: false, ...(tools && { tools }),
          ...(maxTokens && { max_tokens: maxTokens }), ...(isOpenRouter(s.chatUrl) && {
            provider: { zdr: true, ...(tools && { require_parameters: true }) }
          }) };
    const streaming = s.streamChatResponses === true;
    const result = streaming
      ? await streamChatRequest(requestUrl, payload, s.chatKey, ollama, delta => {
          if (delta.reasoning && typeof onReasoning === "function") onReasoning(delta.reasoning, { streaming: true });
          if (delta.content && typeof onStreamContent === "function") onStreamContent(delta.content);
        })
      : await jsonRequest(requestUrl, "POST", payload, s.chatKey);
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
    if (!streaming && typeof onReasoning === "function") {
      const nonStreamReasoning = typeof message?.reasoning === "string" && message.reasoning.trim() ? message.reasoning.trim()
        : typeof message?.reasoning_content === "string" && message.reasoning_content.trim() ? message.reasoning_content.trim()
          : typeof message?.thinking === "string" && message.thinking.trim() ? message.thinking.trim() : "";
      if (nonStreamReasoning) onReasoning(nonStreamReasoning, { streaming: false });
    }
    const calls = message?.tool_calls;
    if (calls !== undefined && !Array.isArray(calls)) throw new Error("Chat endpoint returned invalid tool calls.");
    if (!calls?.length) {
      if (typeof message?.content !== "string" || !message.content.trim()) {
        const finishReason = ollama ? result.done_reason : result.choices?.[0]?.finish_reason;
        const hasReasoning = (typeof message?.reasoning === "string" && message.reasoning.trim()) ||
          (typeof message?.reasoning_content === "string" && message.reasoning_content.trim());
        if (finishReason === "length" && hasReasoning) {
          throw new Error("Chat endpoint hit the max tokens limit while reasoning before returning text. Increase Max reply tokens or Test connection max tokens.");
        }
        if (finishReason === "length") {
          throw new Error("Chat endpoint hit the max tokens limit before returning text. Increase Max reply tokens or Test connection max tokens.");
        }
        throw new Error("Chat endpoint returned no text.");
      }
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
      const tool = available.find(entry => entry.definition.function.name === call.function.name);
      return { name: call.function.name, tool, args: tool.parse(toolArguments(call)) };
    });
    conversation.push(message);
    await approveSensitiveContent();
    for (let i = 0; i < calls.length; i++) {
      toolCount++;
      const task = tasks[i];
      let content;
      let sources = [];
      const external = task.tool.external;
      if (external && !task.tool.available()) {
        const source = external.source === "trusted Obsidian subplugin" ? "Obsidian tool provider" : "MCP tool";
        throw new Error(`${source} is no longer available.`);
      }
      const externalPolicy = external ? task.tool.policy() : null;
      const sessionPolicy = !external ? sessionToolPolicies?.get(task.name) : null;
      let policyDecision;
      if (external) {
        policyDecision = {
          policy: externalPolicy,
          allowed: externalPolicy === "allow" || (externalPolicy === "ask" &&
            typeof requestExternalToolPermission === "function" &&
            await requestExternalToolPermission({ ...external, args: task.args }) === true),
          reason: externalPolicy === "deny" ? "denied by policy" : "not approved"
        };
      } else if (sessionPolicy === "allow" || sessionPolicy === "deny") {
        policyDecision = {
          policy: sessionPolicy,
          allowed: sessionPolicy === "allow",
          scope: "session",
          reason: sessionPolicy === "allow" ? "allowed by session policy" : "denied by session policy"
        };
      } else if (sessionPolicy === "ask") {
        const allowed = typeof requestToolPermission === "function" &&
          await requestToolPermission({ toolName: task.name, args: task.args }) === true;
        policyDecision = {
          policy: "ask",
          allowed,
          scope: "session",
          reason: allowed ? "approved by user" : "not approved"
        };
      } else {
        policyDecision = await checkToolCallPolicy(s, task.name, task.args, requestToolPermission);
      }
      if (external || task.tool.interactive || policyDecision.policy !== "ask") {
        if (typeof onToolPolicyDecision === "function") await onToolPolicyDecision({
          toolName: external ? `${external.provider}: ${external.toolName}` : task.name,
          policy: policyDecision.policy, allowed: policyDecision.allowed,
          ...(policyDecision.scope && { scope: policyDecision.scope }),
          ...(policyDecision.allowed && !external && !task.tool.interactive && { args: task.args })
        });
      }
      if (!policyDecision.allowed) {
        content = JSON.stringify({ denied: true, reason: `Tool call ${policyDecision.reason}.` });
      } else if (external) {
        await approveExternalArguments(task);
        if (!task.tool.available()) {
          const source = external.source === "trusted Obsidian subplugin" ? "Obsidian tool provider" : "MCP tool";
          throw new Error(`${source} is no longer available.`);
        }
        if (task.tool.policy() !== externalPolicy) {
          const source = external.source === "trusted Obsidian subplugin" ? "Obsidian subplugin" : "MCP";
          throw new Error(`${source} tool policy changed; request the tool again.`);
        }
        content = await task.tool.execute(task.args);
        if (typeof content !== "string") throw new Error(`Tool handler returned invalid results: ${task.name}.`);
      } else if (task.tool.interactive) {
        content = task.tool.format(await options[task.tool.option](task.args));
      } else {
        const handler = options[task.tool.option];
        if (typeof handler !== "function") throw new Error(`Tool handler is unavailable: ${task.name}.`);
        const result = await handler(task.args);
        if (result && typeof result === "object" && typeof result.content === "string" && Array.isArray(result.sources)) {
          content = result.content;
          sources = result.sources;
        } else content = result;
        if (typeof content !== "string") throw new Error(`Tool handler returned invalid results: ${task.name}.`);
      }
      const toolMessage = ollama
        ? { role: "tool", tool_name: task.name, content }
        : { role: "tool", tool_call_id: calls[i].id, content };
      Object.defineProperty(toolMessage, "piiToolName", { value: task.name });
      annotateFileSources(toolMessage, sources);
      conversation.push(toolMessage);
    }
  }
}

module.exports = { runChat };
