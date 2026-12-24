// Type definitions only (JSDoc); this module has no runtime exports. Reference them as import("./types").Name.

/**
 * @typedef {object} Chunk
 * @property {string} id      Stable `path:startOffset` identifier.
 * @property {string} path    Vault path of the note.
 * @property {string} text    Chunk content (at most CHUNK_SIZE characters).
 */

/**
 * @typedef {object} VectorStore
 * @property {() => Promise<{id: string, path: string}[]>} list
 * @property {(chunks: Chunk[], vectors: number[][]) => Promise<void>} upsert
 * @property {(ids: string[]) => Promise<void>} delete
 * @property {(vector: number[], limit?: number) => Promise<{path: string, text: string}[]>} search
 * @property {(path: string) => Promise<{id: string, text: string}[]>} [chunksForPath]
 * @property {() => Promise<void>} [flush]
 * @property {() => Promise<void>} [reset]
 * @property {() => Promise<object>} [stats]
 */

/**
 * @typedef {object} Skill
 * @property {string} id
 * @property {string} name
 * @property {string} description
 * @property {"active"|"retrieval"|"none"} context
 * @property {string} instructions
 */

/**
 * @typedef {object} ChatJob
 * @property {string} id
 * @property {string} question
 * @property {"none"|"active"|"retrieval"|"both"} contextMode
 * @property {string|null} activeNotePath
 * @property {Skill|null} skill
 * @property {string[]} [attachments]
 * @property {boolean} [toolsEnabled]
 * @property {"queued"|"running"|"failed"} status
 * @property {string} error
 * @property {boolean} started
 */

/**
 * What plugin.answer() sends: the conversation so far, the context to attach, and this chat's standing decisions.
 * @typedef {object} ChatRequest
 * @property {{role: string, content: string}[]} [history]
 * @property {string} [summary]
 * @property {"none"|"active"|"retrieval"|"both"} [contextMode] Defaults to "retrieval" when the useRetrieval setting is on, otherwise "none".
 * @property {Skill|null} [skill]
 * @property {string|null} [activeNotePath]  undefined means the active file.
 * @property {string[]} [attachmentPaths]
 * @property {Map<string, Set<string>>} [silencedPiiRules] Note path to the rule ids the privacy scan skips for that note.
 * @property {Map<string, Map<string, "allow"|"redact"|"block">>} [notePiiActions] Note path to this chat's default action per rule id.
 * @property {Map<string, "ask"|"allow"|"deny">} [sessionToolPolicies] Built-in tool name to this chat's policy override.
 * @property {AbortSignal|null} [signal] Cancels the turn: in-flight model, embedding and tool requests stop being awaited.
 */

/**
 * Things the caller can do for a chat turn. Leaving one out switches the matching feature off.
 * @typedef {object} ChatCapabilities
 * @property {(question: {question: string, type: "text"|"single"|"multiple"|"boolean", options: string[]}) => Promise<string|boolean|string[]>} [askUser] Without it the ask_user tool is not offered.
 * @property {(request: {toolName: string, args: object|string}) => Promise<boolean>} [requestToolPermission] Decides a built-in tool call whose policy is Ask. Without it no vault tools are offered.
 * @property {(request: {toolName: string, provider: string, destination: string, args: object, source?: string}) => Promise<boolean>} [requestExternalToolPermission] One-time MCP or trusted subplugin call decision. JSON args over 8192 UTF-8 bytes are denied. Without it no external tools are offered.
 * @property {(rules: object[]) => Promise<boolean|{action: "redact"}>} [onSensitiveContent] Asked when an outgoing request matches privacy rules. Without it such a request is blocked.
 * @property {(rules: object[], destination: string) => Promise<boolean>} [onExternalSensitiveContent] Separate one-time approval for the external recipient. Without it a matching external tool call is blocked.
 * @property {(context: {history: object[], summary: string}) => Promise<void>|void} [onCompaction] Receives the compacted conversation to keep. Giving it turns on automatic compaction and prompt-budget enforcement.
 */

/**
 * Notifications about a chat turn. Return values are ignored; leaving one out changes nothing else.
 * @typedef {object} ChatObservers
 * @property {(activity: string) => void} [onSearch] Receives a display-ready line such as "Searching vault: budget".
 * @property {(message: string) => Promise<void>|void} [onLimitWarning]
 * @property {(usage: {promptTokens: number|null, completionTokens: number|null, totalTokens: number|null, cost: number|null, contextEstimate: number, contextLimit: number|null}) => Promise<void>|void} [onUsage] Called after each chat request.
 * @property {(request: {url: string, providerOrigin: string, model: string, messages: object[], toolNames: string[], unredactedPaths: string[], redactedPaths: string[]}) => Promise<void>|void} [onRequestSent] Called just before each chat request is sent.
 * @property {() => Promise<void>|void} [onBeforePrivacyScan] Called before each privacy scan of the outgoing conversation.
 * @property {(text: string, info: {streaming: boolean}) => void} [onReasoning]
 * @property {(text: string) => void} [onStreamContent]
 * @property {(usage: object) => Promise<void>|void} [onCompactionUsage] Like onUsage, for the summary requests made by automatic compaction.
 * @property {(event: {action: "block"|"redact", entries: {action: string, path: string, ruleId: string, ruleName: string}[]}) => Promise<void>|void} [onSensitiveContentAutoAction] A note's default action was applied without asking.
 * @property {(decision: {toolName: string, policy: string, allowed: boolean, scope?: string, args?: object|string}) => Promise<void>|void} [onToolPolicyDecision]
 * @property {(result: {status: "success"|"failed"|"denied"}) => Promise<void>|void} [onToolResult] Reports the outcome of the latest tool decision.
 * @property {(event: object) => Promise<void>|void} [onContextEvent] Receives sensitive request, response and tool data for in-memory full-context export.
 */

/**
 * How a chat turn reaches whoever runs it. src/chat/chat-hooks.js lists the accepted names.
 * @typedef {object} ChatHooks
 * @property {ChatCapabilities} [capabilities]
 * @property {ChatObservers} [observers]
 */

/**
 * Version 1 trusted Obsidian subplugin registration object passed to
 * `plugin.registerToolProvider`. Handlers run in-process with the registering
 * plugin's privileges; registration is not a sandbox.
 * @typedef {object} SubpluginToolProvider
 * @property {1} apiVersion
 * @property {string} id Stable provider identity.
 * @property {string} name Display name.
 * @property {{name: string, description: string, inputSchema: object, handler: (args: object) => Promise<string>|string}[]} tools
 */

module.exports = {};
