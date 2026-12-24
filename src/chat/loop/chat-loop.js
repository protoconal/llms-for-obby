const { annotateFileSources } = require("../../policy/pii-scan");
const { DEFAULT_PII_RULES, validatePiiRules } = require("../../policy/pii-rules");
const { checkToolCallPolicy } = require("../../policy/tool-policy");
const { endpoint, jsonRequest, streamChatRequest, isOpenRouter, isAbortError, abortError, requestOptionsFor } = require("../../models/http");
const { estimatedTokens, positiveInteger } = require("../../models/limits");
const { DEFAULT_MAX_TOOL_CALLS, SUBPLUGIN_SOURCE } = require("../../shared/constants");
const { TOOL_DEFINITIONS, availableToolEntries, chatInputEstimate, toolArguments } = require("../../tools/tool-catalog");
const { mcpToolName } = require("../../mcp/chat-tools");
const { createPrivacyGate } = require("./privacy-gate");
const { approveDlp } = require("../../policy/llm-dlp");
const { isLoopbackHost } = require("../../shared/loopback");

// Providers report reasoning under different names; returns the first non-empty one, trimmed.
function reasoningText(message) {
  for (const key of ["reasoning", "reasoning_content", "thinking"]) {
    if (typeof message?.[key] === "string" && message[key].trim()) return message[key].trim();
  }
  return "";
}

function privacyRules(settings, externalTools) {
  const rememberedSubpluginNames = Object.keys(settings.subpluginTools || {})
    .filter(name => /^obsidian_[a-f0-9]{48}$/.test(name));
  const rememberedMcpNames = (Array.isArray(settings.mcpServers) ? settings.mcpServers : [])
    .flatMap(server => Array.isArray(server?.toolSettings) && typeof server.id === "string"
      ? server.toolSettings.filter(tool => typeof tool?.name === "string" && tool.name)
        .map(tool => mcpToolName(server.id, tool.name))
      : []);
  const externalToolNames = (Array.isArray(externalTools) ? externalTools : [])
    .map(tool => tool?.definition?.function?.name).filter(name => typeof name === "string");
  return settings.piiScanEnabled === true
    ? validatePiiRules(settings.piiRules || DEFAULT_PII_RULES,
      [...TOOL_DEFINITIONS.map(tool => tool.function.name), ...rememberedSubpluginNames,
        ...rememberedMcpNames, ...externalToolNames],
      { allowEmptyPatterns: true })
    : [];
}

function requestPayload(settings, conversation, tools, maxTokens) {
  const ollama = settings.chatProvider === "ollama";
  return ollama
    ? { model: settings.chatModel, messages: conversation, stream: false, truncate: false, shift: false,
        ...(tools && { tools }), ...(maxTokens && { options: { num_predict: maxTokens } }) }
    : { model: settings.chatModel, messages: conversation, stream: false, ...(tools && { tools }),
        ...(maxTokens && { max_tokens: maxTokens }), ...(isOpenRouter(settings.chatUrl) && {
          provider: { zdr: true, ...(tools && { require_parameters: true }) }
        }) };
}

// Conversation messages are never mutated once sent (redaction replaces them), so the audit copies handed to
// onRequestSent and onContextEvent are made once per message object and shared between requests and events.
function createAuditCopies() {
  const copies = new WeakMap();
  const copyOf = value => {
    if (value === undefined) return null;
    if (value === null || typeof value !== "object") return value;
    let copy = copies.get(value);
    if (copy === undefined) {
      copy = JSON.parse(JSON.stringify(value));
      copies.set(value, copy);
    }
    return copy;
  };
  return { copyOf, share: (source, copy) => { if (source && typeof source === "object") copies.set(source, copy); } };
}

function disclosedPaths(conversation) {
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
  return { unredactedPaths: [...unredacted], redactedPaths: [...redacted] };
}

function usageReport(result, ollama, estimate, limits) {
  const usage = result.usage || (ollama ? {
    prompt_tokens: result.prompt_eval_count,
    completion_tokens: result.eval_count,
    total_tokens: Number.isFinite(result.prompt_eval_count) && Number.isFinite(result.eval_count)
      ? result.prompt_eval_count + result.eval_count : undefined
  } : null);
  const cost = usage?.cost;
  return {
    promptTokens: positiveInteger(usage?.prompt_tokens),
    completionTokens: positiveInteger(usage?.completion_tokens),
    totalTokens: positiveInteger(usage?.total_tokens),
    cost: typeof cost === "number" && Number.isFinite(cost) ? cost
      : typeof cost === "string" && cost.trim() && Number.isFinite(Number(cost)) ? Number(cost) : null,
    contextEstimate: estimate,
    contextLimit: limits?.context || null
  };
}

function emptyReplyError(result, message, ollama) {
  if (typeof message?.content !== "string" || !message.content.trim()) {
    const finishReason = ollama ? result.done_reason : result.choices?.[0]?.finish_reason;
    const hasReasoning = !!reasoningText(message);
    if (finishReason === "length" && hasReasoning) {
      return new Error("Chat endpoint hit the max tokens limit while reasoning before returning text. Increase Max reply tokens or Test connection max tokens.");
    }
    if (finishReason === "length") {
      return new Error("Chat endpoint hit the max tokens limit before returning text. Increase Max reply tokens or Test connection max tokens.");
    }
    return new Error("Chat endpoint returned no text.");
  }
  return null;
}

function toolTasks(calls, tools, available, ollama) {
  const ids = new Set();
  return calls.map(call => {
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
}

function externalLabels(external) {
  return external.source === SUBPLUGIN_SOURCE
    ? { tool: "Obsidian tool provider", origin: "Obsidian subplugin" }
    : { tool: "MCP tool", origin: "MCP" };
}

async function decideToolCall(task, context) {
  const { settings, sessionToolPolicies, requestToolPermission, requestExternalToolPermission } = context;
  const external = task.tool.external;
  if (external) {
    const externalPolicy = task.tool.policy();
    return {
      externalPolicy,
      policy: externalPolicy,
      allowed: externalPolicy === "allow" || (externalPolicy === "ask" &&
        typeof requestExternalToolPermission === "function" &&
        await requestExternalToolPermission({ ...external, args: task.args }) === true),
      reason: externalPolicy === "deny" ? "denied by policy" : "not approved"
    };
  }
  const sessionPolicy = sessionToolPolicies?.get(task.name);
  if (sessionPolicy === "allow" || sessionPolicy === "deny") {
    return {
      policy: sessionPolicy,
      allowed: sessionPolicy === "allow",
      scope: "session",
      reason: sessionPolicy === "allow" ? "allowed by session policy" : "denied by session policy"
    };
  }
  if (sessionPolicy === "ask") {
    const allowed = typeof requestToolPermission === "function" &&
      await requestToolPermission({ toolName: task.name, args: task.args }) === true;
    return {
      policy: "ask",
      allowed,
      scope: "session",
      reason: allowed ? "approved by user" : "not approved"
    };
  }
  return checkToolCallPolicy(settings, task.name, task.args, requestToolPermission);
}

const MAX_TOOL_ERROR_CHARS = 500;

// Handler failures are reported to the model so it can retry or explain; approvals, privacy checks and
// cancellation are not handler failures and still end the turn.
function toolFailure(error) {
  const message = String(error?.message ?? error).replace(/\s+/g, " ").slice(0, MAX_TOOL_ERROR_CHARS);
  return JSON.stringify({ error: message || "Tool failed." });
}

async function runHandler(signal, run) {
  try {
    return { content: await run(), failed: false };
  } catch (error) {
    if (signal?.aborted) throw isAbortError(error) ? error : abortError("Chat cancelled.");
    if (isAbortError(error)) throw error;
    return { content: toolFailure(error), failed: true };
  }
}

async function runToolCall(task, context) {
  const { options, approveExternalArguments, externalPolicy } = context;
  const external = task.tool.external;
  let content;
  let sources = [];
  let failed = false;
  if (external) {
    await approveExternalArguments(task);
    if (!task.tool.available()) {
      throw new Error(`${externalLabels(external).tool} is no longer available.`);
    }
    if (task.tool.policy() !== externalPolicy) {
      throw new Error(`${externalLabels(external).origin} tool policy changed; request the tool again.`);
    }
    ({ content, failed } = await runHandler(options.signal, () => task.tool.execute(task.args)));
    if (typeof content !== "string") throw new Error(`Tool handler returned invalid results: ${task.name}.`);
  } else if (task.tool.interactive) {
    content = task.tool.format(await options[task.tool.option](task.args));
  } else {
    const handler = options[task.tool.option];
    if (typeof handler !== "function") throw new Error(`Tool handler is unavailable: ${task.name}.`);
    const outcome = await runHandler(options.signal, () => handler(task.args));
    failed = outcome.failed;
    const result = outcome.content;
    if (!failed && result && typeof result === "object" && typeof result.content === "string" && Array.isArray(result.sources)) {
      content = result.content;
      sources = result.sources;
    } else content = result;
    if (typeof content !== "string") throw new Error(`Tool handler returned invalid results: ${task.name}.`);
  }
  return { content, sources, failed };
}

// Runs one chat turn, executing any tool calls the model requests until it returns text.
async function runChat(settings, limitsTracker, messages, options = {}) {
  const { onLimitWarning = null, onUsage = null, onRequestSent = null, onBeforePrivacyScan = null,
    onReasoning = null, onStreamContent = null,
    requestToolPermission = null, onToolPolicyDecision = null, onToolResult = null,
    onSensitiveContent = null, onSensitiveContentAutoAction = null, requestExternalToolPermission = null, onContextEvent = null,
    onExternalSensitiveContent = null, enforceBudget = false, silencedPiiRules = new Map(), notePiiActions = new Map(),
    sessionToolPolicies = new Map(), signal = null } = options;
  const messageSizes = new WeakMap();
  // Messages are never mutated once added (redaction replaces them), so their size is measured once.
  const messageEstimate = message => {
    if (message === null || typeof message !== "object") return estimatedTokens(JSON.stringify(message) ?? "null");
    let size = messageSizes.get(message);
    if (size === undefined) messageSizes.set(message, size = estimatedTokens(JSON.stringify(message)));
    return size;
  };
  const s = settings;
  const piiRules = privacyRules(s, options.externalTools);
  const maxTokens = positiveInteger(s.chatMaxTokens) || 0;
  const bypassToolCallLimit = s.bypassToolCallLimit === true;
  const maxToolCalls = positiveInteger(s.maxToolCalls) || DEFAULT_MAX_TOOL_CALLS;
  const limits = await limitsTracker.discover("chat", onLimitWarning);
  const budget = enforceBudget ? await limitsTracker.chatBudget(onLimitWarning) : null;
  if (s.chatProvider !== "ollama") {
    await limitsTracker.warn("Remote chat providers may truncate inputs without reporting it; exact token counts and routed-provider limits are unavailable.", onLimitWarning);
  }
  const conversation = messages.slice();
  const audit = createAuditCopies();
  const ollama = s.chatProvider === "ollama";
  let toolCount = 0;
  const privacyGate = createPrivacyGate({
    rules: piiRules, conversation, silencedPiiRules, notePiiActions,
    onBeforePrivacyScan, onSensitiveContent, onSensitiveContentAutoAction, onExternalSensitiveContent,
    settings: s, signal
  });
  while (true) {
    if (signal?.aborted) throw abortError("Chat cancelled.");
    const available = availableToolEntries(options);
    const tools = available.length && (bypassToolCallLimit || toolCount < maxToolCalls)
      ? available.map(tool => tool.definition) : undefined;
    if (budget !== null && chatInputEstimate(conversation, tools ? options : {}, messageEstimate) > budget) {
      throw new Error("Chat input exceeds the estimated prompt budget; reduce the context or increase the configured context limit. No content was omitted.");
    }
    const estimate = conversation.reduce((sum, message) => sum + messageEstimate(message), 0);
    if (limits?.promptTokens && estimate > limits.promptTokens) {
      throw new Error(`Chat input may exceed the published ${limits.promptTokens}-token per-request prompt limit; its UTF-8 byte-based estimate is ${estimate} bytes, not an exact token count.`);
    }
    if (limits?.context && estimate + maxTokens >= limits.context) {
      await limitsTracker.warn(`The chat input's UTF-8 byte-based token estimate plus requested reply reaches the published ${limits.context}-token model context; the estimate excludes message framing, is not exact, and the routed provider may have a different limit.`, onLimitWarning);
    }
    await privacyGate.approveConversation();
    const requestUrl = ollama ? endpoint(s.chatUrl, "/api/chat") : endpoint(s.chatUrl, "/chat/completions");
    const payload = requestPayload(s, conversation, tools, maxTokens);
    if (s.dlpEnabled === true && !isLoopbackHost(new URL(requestUrl).hostname)) {
      await approveDlp(s, payload, onSensitiveContent, { signal });
    }
    if (typeof onRequestSent === "function") {
      let providerOrigin = requestUrl;
      try { providerOrigin = new URL(requestUrl).origin; } catch (_) { /* keep raw URL if relative */ }
      const disclosed = disclosedPaths(conversation);
      await onRequestSent({
        url: requestUrl,
        providerOrigin,
        model: s.chatModel,
        messages: conversation.map(audit.copyOf),
        toolNames: tools ? tools.map(tool => tool.function.name) : [],
        unredactedPaths: disclosed.unredactedPaths,
        redactedPaths: disclosed.redactedPaths
      });
    }
    const streaming = s.streamChatResponses === true;
    if (typeof onContextEvent === "function") {
      const { messages: _messages, tools: _tools, ...rest } = payload;
      await onContextEvent({
        type: "request", url: requestUrl,
        payload: { ...JSON.parse(JSON.stringify({ ...rest, stream: streaming })), messages: conversation.map(audit.copyOf),
          ...(tools && { tools: tools.map(audit.copyOf) }) }
      });
    }
    let result;
    const requestOptions = requestOptionsFor(s, signal);
    try {
      result = streaming
        ? await streamChatRequest(requestUrl, payload, s.chatKey, ollama, delta => {
            if (delta.reasoning && typeof onReasoning === "function") onReasoning(delta.reasoning, { streaming: true });
            if (delta.content && typeof onStreamContent === "function") onStreamContent(delta.content);
          }, requestOptions)
        : await jsonRequest(requestUrl, "POST", payload, s.chatKey, requestOptions);
    } catch (error) {
      if (typeof onContextEvent === "function") await onContextEvent({ type: "request-failed", error: error.message });
      throw error;
    }
    const resultCopy = typeof onContextEvent === "function" ? JSON.parse(JSON.stringify(result)) : null;
    if (resultCopy) await onContextEvent({ type: "response", result: resultCopy });
    if (typeof onUsage === "function") {
      await onUsage(usageReport(result, ollama, estimate, limits));
    }
    const message = ollama ? result.message : result.choices?.[0]?.message;
    if (resultCopy) audit.share(message, ollama ? resultCopy.message : resultCopy.choices?.[0]?.message);
    if (!streaming && typeof onReasoning === "function") {
      const nonStreamReasoning = reasoningText(message);
      if (nonStreamReasoning) onReasoning(nonStreamReasoning, { streaming: false });
    }
    const calls = message?.tool_calls;
    if (calls !== undefined && !Array.isArray(calls)) throw new Error("Chat endpoint returned invalid tool calls.");
    if (!calls?.length) {
      const replyError = emptyReplyError(result, message, ollama);
      if (replyError) throw replyError;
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
    const tasks = toolTasks(calls, tools, available, ollama);
    conversation.push(message);
    await privacyGate.approveConversation();
    for (let i = 0; i < calls.length; i++) {
      toolCount++;
      const task = tasks[i];
      const external = task.tool.external;
      if (external && !task.tool.available()) {
        throw new Error(`${externalLabels(external).tool} is no longer available.`);
      }
      const externalPolicy = external ? task.tool.policy() : null;
      const policyDecision = await decideToolCall(task, {
        settings: s, sessionToolPolicies, requestToolPermission, requestExternalToolPermission
      });
      if (external || task.tool.interactive || policyDecision.policy !== "ask") {
        if (typeof onToolPolicyDecision === "function") await onToolPolicyDecision({
          toolName: external ? `${external.provider}: ${external.toolName}` : task.name,
          policy: policyDecision.policy, allowed: policyDecision.allowed,
          ...(policyDecision.scope && { scope: policyDecision.scope }),
          ...(policyDecision.allowed && !external && !task.tool.interactive && { args: task.args })
        });
      }
      let content;
      let sources = [];
      if (!policyDecision.allowed) {
        content = JSON.stringify({ denied: true, reason: `Tool call ${policyDecision.reason}.` });
        if (typeof onToolResult === "function") await onToolResult({ status: "denied" });
      } else {
        let executed;
        try {
          executed = await runToolCall(task, {
            ollama, options, calls, i, approveExternalArguments: privacyGate.approveExternalArguments, externalPolicy
          });
        } catch (error) {
          if (typeof onToolResult === "function") await onToolResult({ status: "failed" });
          throw error;
        }
        content = executed.content;
        sources = executed.sources;
        if (typeof onToolResult === "function") {
          const failed = executed.failed ||
            (typeof task.tool.resultIsError === "function" && task.tool.resultIsError(content));
          await onToolResult({ status: failed ? "failed" : "success" });
        }
      }
      const toolMessage = ollama
        ? { role: "tool", tool_name: task.name, content }
        : { role: "tool", tool_call_id: calls[i].id, content };
      Object.defineProperty(toolMessage, "piiToolName", { value: task.name });
      annotateFileSources(toolMessage, sources);
      if (typeof onContextEvent === "function") await onContextEvent({
        type: "tool-result", name: task.name, allowed: policyDecision.allowed, content
      });
      conversation.push(toolMessage);
    }
  }
}

module.exports = { runChat };
