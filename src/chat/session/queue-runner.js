const { Notice } = require("obsidian");
const { diagnostic, failureDetails } = require("../../shared/diagnostics");
const { MESSAGE_LIMIT, createAttachment } = require("./chat-attachments");

function clearActivity(session) {
  session.busy = false;
  session.toolActivity = "";
  session.streamingReasoning = "";
  session.streamingContent = "";
}

// Runs queued chat jobs for a ChatSession one at a time, persisting state around each step.
async function processQueue(session) {
  await session.ready;
  if (session.processing || session.busy || session.storageError || session.loadFailed) return;
  session.processing = true;
  try {
    while (!session.busy && !session.storageError && session.queue[0] && session.queue[0].status === "queued") {
      const job = session.queue[0];
      session.busy = true;
      await session.exclusive(async () => {
        job.status = "running";
        if (!job.started) {
          session.transcript = [...session.transcript, { role: "user", content: job.question }];
          job.started = true;
        }
        try { await session.persist(); } catch (_) { job.status = "queued"; }
      });
      session.emit();
      if (session.storageError) break;
      try {
        let result = job.pendingResult;
        if (!result) {
          for (const path of job.attachments || []) {
            session.toolActivity = `Indexing attachment: ${path}`;
            session.emit();
            await session.plugin.indexChatAttachment(path);
          }
          const interactions = [];
          const sentRequests = [];
          let turnReasoning = "";
          let lastReasoningStreamed = false;
          session.streamingReasoning = "";
          session.streamingContent = "";
          let compacted = { history: session.history, summary: session.summary };
          let wasCompacted = false;
          const tools = job.toolsEnabled;
          const answer = await session.plugin.answer(job.question, {
            history: session.history,
            summary: session.summary,
            contextMode: job.contextMode,
            skill: job.skill,
            activeNotePath: job.activeNotePath,
            attachmentPaths: job.attachments || [],
            silencedPiiRules: session.silencedPiiRules,
            notePiiActions: session.notePiiActions,
            sessionToolPolicies: session.sessionToolPolicies
          }, {
            capabilities: {
              askUser: tools ? question => session.askQuestion(question, interactions) : null,
              requestToolPermission: tools ? query => session.requestToolPermission(query) : null,
              requestExternalToolPermission: tools ? request => session.requestExternalToolPermission(request) : null,
              onSensitiveContent: rules => session.requestSensitiveContentPermission(rules),
              onExternalSensitiveContent: (rules, destination) =>
                session.requestSensitiveContentPermission(rules, destination ?? "the external tool destination"),
              onCompaction: context => { compacted = context; wasCompacted = true; }
            },
            observers: {
              onSearch: tools ? activity => { session.toolActivity = activity; session.emit(); } : null,
              onLimitWarning: message => session.reportLimitWarning(message),
              onUsage: usage => session.reportUsage(usage),
              onRequestSent: request => {
                sentRequests.push(request);
                session.recordUnredactedDisclosure(request.unredactedPaths, request.providerOrigin);
                session.streamingContent = "";
                if (turnReasoning && lastReasoningStreamed) {
                  turnReasoning += "\n\n";
                  session.streamingReasoning = turnReasoning;
                }
              },
              onBeforePrivacyScan: () => session.pruneStaleNoteDefaults(),
              onReasoning: (chunk, { streaming } = {}) => {
                if (!streaming && turnReasoning) turnReasoning += "\n\n";
                turnReasoning += chunk;
                lastReasoningStreamed = !!streaming;
                session.streamingReasoning = turnReasoning;
                session.emit();
              },
              onStreamContent: chunk => {
                session.streamingContent += chunk;
                session.emit();
              },
              onCompactionUsage: usage => session.reportUsage(usage, false),
              onSensitiveContentAutoAction: event => session.reportSensitiveContentAutoAction(event),
              onToolPolicyDecision: decision => session.reportToolPolicyDecision(decision)
            }
          });
          result = { answer, history: compacted.history, summary: compacted.summary, interactions, wasCompacted, sentRequests, reasoning: turnReasoning.trim() };
          if (answer.length > MESSAGE_LIMIT) {
            job.pendingResult = {
              answer: result.answer, history: result.history, summary: result.summary,
              interactions: result.interactions, wasCompacted: result.wasCompacted
            };
            await session.exclusive(() => session.persist());
          }
        }
        let answer = result.answer;
        if (answer.length > MESSAGE_LIMIT) {
          const file = await createAttachment(session.plugin.app.vault, answer, "response", job.id);
          new Notice(`Large response saved to ${file.path}; indexing it with the configured embedding provider.`);
          session.toolActivity = `Indexing response: ${file.path}`;
          session.emit();
          await session.plugin.indexChatAttachment(file.path);
          answer = `Response saved and indexed: [[${file.path}]]`;
        }
        await session.exclusive(async () => {
          const exchange = [{ role: "user", content: job.question }, ...result.interactions, { role: "assistant", content: answer }];
          session.history = [...result.history, ...exchange];
          session.summary = result.summary;
          session.messages = [...session.messages, ...exchange];
          const assistantEntry = { role: "assistant", content: answer };
          if (result.sentRequests?.length) session.requestTraces.set(assistantEntry, result.sentRequests);
          if (result.reasoning) session.reasoningTraces.set(assistantEntry, result.reasoning);
          session.transcript = [...session.transcript,
            ...(result.wasCompacted ? [{ role: "notice", content: "Earlier conversation was summarized for context; the full transcript is retained." }] : []),
            assistantEntry];
          session.dirty = true;
          session.queue.shift();
          await session.persistQuietly();
        });
        if (!session.storageError) {
          await session.trySave();
          await session.exclusive(() => session.persistQuietly());
        }
      } catch (error) {
        diagnostic("Chat failed; see chat or API error for details", failureDetails(error), true);
        await session.exclusive(async () => {
          job.status = "failed"; job.error = error.message;
          await session.persistQuietly();
        });
      }
      clearActivity(session);
      session.emit();
    }
  } finally {
    clearActivity(session);
    session.processing = false;
    session.emit();
    if (!session.storageError && session.queue[0]?.status === "queued") processQueue(session);
  }
}

module.exports = { processQueue };
