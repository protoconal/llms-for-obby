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
 * @typedef {object} AnswerOptions
 * @property {{role: string, content: string}[]} [history]
 * @property {string} [summary]
 * @property {"none"|"active"|"retrieval"|"both"} [contextMode]
 * @property {Skill|null} [skill]
 * @property {string|null} [activeNotePath]  undefined means the active file.
 * @property {string[]} [attachmentPaths]
 * @property {(query: string) => void} [onSearch]
 * @property {(question: object) => Promise<string|boolean|string[]>} [askUser]
 * @property {(request: object) => Promise<boolean>} [requestToolPermission]
 * @property {(message: string) => Promise<void>|void} [onLimitWarning]
 * @property {(usage: object) => Promise<void>|void} [onUsage]
 * @property {(context: {history: object[], summary: string}) => Promise<void>|void} [onCompaction]
 * @property {(usage: object) => Promise<void>|void} [onCompactionUsage]
 * @property {(rules: object[]) => Promise<boolean>} [onSensitiveContent]
 * @property {(decision: object) => Promise<void>|void} [onToolPolicyDecision]
 */

module.exports = {};
