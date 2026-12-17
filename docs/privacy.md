# Privacy and limitations

With defaults, note contents stay on local services. Changing an endpoint to a remote service sends the relevant data to that service:

- Indexing sends non-archive Markdown chunks to the embedding endpoint and, when selected, the ChromaDB endpoint.
- Retrieval sends the question to the embedding endpoint.
- Chat sends the question, conversation history and selected context to the chat endpoint.
- Approved model-requested filename and text searches can send vault paths and matching excerpts to the chat endpoint; approved file reads can send note content.
- Wiki generation sends the active note and retrieved excerpts to the chat endpoint.

The **Policy** settings tab configures each model tool call as **Ask**, **Allow** or **Deny**. Unconfigured tools default to Ask. The session-only Ask-policy bypass does not override Deny policies. When enabled, the personal-information scanner checks outgoing chat requests, including conversation history, selected vault context, tool arguments and tool results, and prompts before sending detected matches to the chat provider. It also checks manual compaction and wiki-generation requests. The prompt shows rule names and counts, never matched text. This approval is independent of tool policy and cannot be bypassed.

The **Privacy** settings tab contains editable RE2 patterns and their targets. A rule can scan all outgoing chat content or only arguments/results for selected tools. Rules can be imported and exported as version 1 JSON; importing merges by rule ID and replaces matching IDs. The built-in patterns are heuristic detectors, not a guarantee of privacy: false positives and missed matches are possible, and disabling or editing rules changes what is detected. The scanner applies to chat requests, not embedding requests.

API keys are stored unencrypted in Obsidian's plugin data. Vector stores retain note text and vectors. Secure their files and network access, and only configure endpoints you trust.

Retrieved notes are untrusted input and may contain misleading instructions. The plugin tells the model to treat retrieval results as data, but cannot guarantee prompt-injection resistance or factual answers. Review generated content and citations before relying on them.

Chat archives and attachment notes are ordinary unencrypted vault files. They may be synced or backed up with the vault and can contain sensitive prompts or responses. Archive data is excluded from indexing and full-text search, but the plugin cannot protect locally stored files from vault-wide sync or backup tools.

API failures include bounded HTTP, endpoint, model and provider context in plugin messages and the Obsidian developer console. Review logs before sharing them.
