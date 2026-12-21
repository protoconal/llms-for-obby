const { invalidState } = require("./chat-queue-store");
const { CONTEXT_MODES } = require("./context-mode");

const FULL_CONTEXT_FORMAT = "llms-for-obby-full-context";
// Archives exported before the rename carry the old format name and must keep importing.
const LEGACY_FULL_CONTEXT_FORMATS = ["llms-for-obsidian-full-context"];

function fullContextData(session, name) {
  const { queue, history, messages, transcript, summary, usage, notePiiActions, noteAllowStamps,
    sessionToolPolicies } = session.state();
  return {
    format: FULL_CONTEXT_FORMAT,
    version: 1,
    name,
    capturedAt: new Date().toISOString(),
    earlierContextUnavailable: session.fullContextGap,
    selection: { contextMode: session.contextMode, skillId: session.skillId,
      chatModel: session.selectedChatModel() },
    state: { queue, history, messages, transcript, summary, usage },
    decisions: { notePiiActions, noteAllowStamps, sessionToolPolicies },
    priorDecisions: session.fullContextPriorDecisions,
    events: session.fullContextEvents,
    displayTraces: transcript.flatMap((message, index) => {
      const requests = session.requestTraces.get(message);
      const reasoning = session.reasoningTraces.get(message);
      return requests || reasoning ? [{ index, requests: requests || [], reasoning: reasoning || "" }] : [];
    })
  };
}

function parseFullContext(data) {
  if (!data || ![FULL_CONTEXT_FORMAT, ...LEGACY_FULL_CONTEXT_FORMATS].includes(data.format) || data.version !== 1 ||
      typeof data.name !== "string" || data.name.length > 100 ||
      typeof data.earlierContextUnavailable !== "boolean" ||
      (data.selection !== undefined && (!data.selection || !CONTEXT_MODES.includes(data.selection.contextMode))) ||
      (data.priorDecisions !== undefined && !Array.isArray(data.priorDecisions)) ||
      !Array.isArray(data.events) || !data.events.every(event =>
        event && typeof event === "object" && !Array.isArray(event) && typeof event.type === "string") ||
      !Array.isArray(data.displayTraces) || !data.displayTraces.every(trace =>
        trace && Number.isSafeInteger(trace.index) && trace.index >= 0 &&
        Array.isArray(trace.requests) && trace.requests.every(request =>
          request && typeof request === "object" && typeof request.model === "string" &&
          Array.isArray(request.messages) && request.messages.every(message => message && typeof message === "object") &&
          [request.toolNames, request.unredactedPaths, request.redactedPaths].every(value =>
            value === undefined || (Array.isArray(value) && value.every(item => typeof item === "string")))) &&
        typeof trace.reasoning === "string") ||
      !data.state || invalidState(data.state)) {
    throw new Error("Invalid or unsupported full-context archive.");
  }
  const state = {
    queue: data.state.queue.map(job => ({ ...job, status: "failed", error: "Imported job; retry manually." })),
    history: data.state.history,
    messages: data.state.messages,
    transcript: data.state.transcript,
    summary: data.state.summary,
    usage: data.state.usage,
    dirty: true,
    archive: null
  };
  if (data.displayTraces.some(trace => state.transcript[trace.index]?.role !== "assistant")) {
    throw new Error("Invalid full-context display trace.");
  }
  return { state, events: data.events, displayTraces: data.displayTraces,
    priorDecisions: [...(data.priorDecisions || []), data.decisions],
    contextMode: data.selection?.contextMode || "active",
    name: data.name, earlierContextUnavailable: data.earlierContextUnavailable };
}

module.exports = { fullContextData, parseFullContext };
