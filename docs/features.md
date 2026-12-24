# Features

## MCP server connections

The **MCP** settings tab lets you add named Streamable HTTP endpoints, connect
manually, inspect discovered tools, refresh the list and disconnect. HTTPS is
required except on loopback. URLs cannot contain credentials or query strings.
An optional bearer token is kept in memory only for the connection and is not
saved. Connections do not start automatically.
The bundled SDK negotiates MCP protocol versions `2025-11-25`, `2025-06-18`,
`2025-03-26`, `2024-11-05` and `2024-10-07`; peers must support Streamable
HTTP. Legacy HTTP+SSE transport is not supported.

Enable individual discovered tools in the MCP tab to make them available to a
tool-capable chat model. Each tool has its own **Ask**, **Allow** or **Deny**
policy; new tools are disabled and default to Ask. Ask shows the server,
destination, tool and arguments and is never bypassed by **Ignore Ask policies**.
Changing a server URL clears its enabled tools and policies.

Trusted Obsidian subplugin tools are registered by other installed plugins
through the versioned API on the LLM plugin instance. They are disabled by
default and have a separate per-tool **Ask**, **Allow** or **Deny** policy in
the **Policy** tab. Ask requires a one-time approval for every call and is not
bypassed by **Ignore Ask policies**. Tool definitions are included in the chat
context estimate only when enabled and available. Tool-specific privacy targets
remain configured while a registered provider is temporarily unavailable.
These tools execute inside Obsidian with the registering plugin's existing
privileges: registration, schema validation and approval prompts do not sandbox
or make a subplugin trustworthy.

MCP input schemas support object roots, basic types, properties, required
fields, additional properties, arrays, numeric and size constraints, scalar
enums and constants, and title, description, default and examples annotations.
Other keywords (including references, alternatives, patterns and formats) are
rejected and shown as unsupported. Annotations are removed before a schema is
sent to the model, and property names (which cannot be removed) must be 1 to 64
ASCII letters, digits, `_`, `.` or `-`, so a server cannot smuggle instructions
through them; a tool with other names is shown as unsupported. Arguments are limited to 8 KiB. Text and
structured tool results are supported; image, audio and resource content are
reported as unsupported. An MCP tool may have side effects, including modifying
external data. Calls are not automatically retried after uncertain failures;
manually retrying a failed chat can repeat a call. OAuth is not yet available.

### Optional local MCP server

On desktop, the **MCP** tab can start a local Streamable HTTP server after you
select at least one built-in read-only semantic embeddings search, filename
search, directory listing, text search or file-read tool. Embeddings search requires an indexed
vault and uses the configured embedding provider, subject to embedding privacy
approval. It binds to `127.0.0.1` on an automatically assigned port, validates
Host and Origin, and requires the displayed session-only bearer credential. Configure
the client with the displayed URL and `Authorization: Bearer <credential>`.
The credential is not saved; stopping the server revokes it and closes sessions.
If you also add this endpoint to the plugin's MCP client connections, its tools
are omitted from chat to avoid duplicating the built-in vault tools.
The server never starts automatically.

Each call requires a separate Obsidian approval. Results are checked against
privacy rules even when chat scanning is disabled; matching results require a
second approval before disclosure. Closing or timing out an approval denies it.
Chat-session bypasses do not apply. Archive exclusions and the existing bounded
read limits remain in force. External and subplugin tools are not exposed.
This credential is not OAuth and cannot identify individual local clients.

## Chat, search and archives

The chat panel has independent **Active note** and **Vault embeddings** toggles. Active note is enabled by default. Active note sends the entire current Markdown note to the chat endpoint. Vault embeddings performs an automatic retrieval search.

Go to **Settings → LLMs for Vaults → Panels → Text size** to resize chat messages, the message box, and the indexing jobs queue together without changing the rest of Obsidian. **100%** uses your theme's UI font sizes; choose **85%** for smaller text or up to **200%** for larger text. The setting is saved for the vault and starts at **100%** rather than inheriting the old chat-only size.

![Chat panel showing default tool actions and session-specific policies](images/chat-controls.png)

*Example using fictional note content and an illustrative chat response.*

When both are enabled, both are sent and the model is instructed to prioritize the active note. Large notes may exceed the model's context limit. With no note open, Active note has nothing to send and the message goes out without it. A non-Markdown file or an archive-folder note cannot be used as active-note context, and the message is rejected. Toggle changes affect subsequent messages, not jobs already queued.

The model has separate read-only tools for semantic **vault embeddings search**, filename lookup, directory listing (`vault_list_files`), literal text search, and bounded Markdown reads. Filename lookup returns up to 50 paths; directory listing returns files and folders (with trailing `/` on folders) in the requested directory, optionally recursively, up to 200 entries; literal text search returns up to 50 paths with short excerpts. It uses the same case-insensitive text matching as **Search vault text**, not embeddings or Obsidian's advanced search operators. Text search normally uses RE2, which has a fixed 16 MiB memory limit and fails on files of roughly 6 MB or more. Files larger than **Max file size for fast search** (Settings → Chat → Vault text search; 2 MB by default, 0 for no limit) are handled by the **Large file fallbacks**, tried in the order you choose. **Indexed chunks** searches the file's stored embedding chunks one at a time, but only when the file has not changed since it was last indexed, and finds matches that cross a chunk boundary. **JavaScript search** searches the whole file with JavaScript regular expressions. A large file that no enabled fallback can search is skipped. If RE2 runs out of memory on a file under the limit, the same fallbacks are used. File reads return up to 4,000 characters at a time and can continue from the returned offset. Archive-folder notes are excluded.

The **OCR** setting **Include PDFs and images** opts in to local text extraction for PDF, PNG and JPEG files in indexing, retrieval and vault search/read tools. It is off by default. PDF pages without embedded text are OCRed; pages with embedded text do not have their images separately OCRed. OCR uses the locally installed English Tesseract data and can be inaccurate. Extracted text, not the original binary, is used as context. Active-note context and chat attachments remain Markdown-only.

Each model-requested tool call follows its configurable **Policy** setting: **Ask**, **Allow** or **Deny**. New tools use the **Default policy**, which is Ask unless changed (except `ask_user`, which defaults to Allow). Ask prompts show the requested query or file path. For built-in tools, a two-option switch on the same line as the Allow and Deny buttons chooses the scope: **This Call** (the default) decides only this call, and **This Session** remembers the decision for the rest of the chat session. The buttons say "Allow once" / "Deny" or "Allow for session" / "Deny for session" to match. MCP and subplugin tool prompts have no slider and always decide one call. **Ignore Ask policies** automatically approves Ask decisions for the current chat session; it does not override Deny or personal-information approval. The initial automatic embedding search is authorized by the **Vault embeddings** toggle. The `vault_embeddings_search` tool is only available when vault embeddings are enabled; the local filename, text search and file-read tools do not require embeddings. Denied calls tell the model that no operation was performed. If an allowed tool's handler itself fails, the error (shortened to 500 characters) is returned to the model as the tool result, so it can retry or explain, and the call is shown as failed; approval, privacy and cancellation problems still end the turn. Tool names and policy decisions appear in the chat, with a short bounded query or file trace for approved built-in calls (external tool arguments are never logged).

The **Policy** settings tab also controls the personal-information scan for outgoing chat requests, manual compaction and wiki generation. When enabled, matching content must be approved before it is sent unless the rule is silenced for the source file in the chat session; privacy approval is separate from tool policies. The **Privacy** tab lets you edit named RE2 patterns, choose whether each applies to all outbound content or selected tools, and import or export JSON rules. The default rules cover email, phone, street-address-like, Canadian postal-code, SSN/SIN and payment-card-like patterns. Detection is pattern-based and can produce false positives or miss sensitive data.

The model may ask structured questions: free text, single choice, multiple choice or yes/no. Canceling a question pauses the job. The model can make at most five tool calls per message by default; configure this under Settings -> **Max tool calls**.

Set **Max tool calls** to `0` to restore the default of 20. The **Bypass tool call limit** toggle is disabled by default. The built-in tools cannot edit notes or run commands; external MCP tools have the capabilities granted by their servers. Tool calling requires a compatible chat model and provider.

Enter a literal phrase in the chat input and choose **Search vault text** for a local, case-insensitive linear scan of Markdown contents and, when enabled, extracted PDF/image text. Results include an excerpt and open the matching file. The first 50 matching files are shown. This search does not require embeddings or an index.

Open **Sessions** at the top of chat, or use **Open LLM chat sessions**, to create, open, rename or delete conversations. Each chat has its own conversation, queue and usage totals. Switching chats does not stop a running request in another chat.

Use **Branch** on a completed response to start an independent chat from that point. Finish or remove queued work first; the original does not need to be saved, so a branch can itself be branched straight away. Responses from older chats without recorded turn boundaries have no **Branch** button. A branch starts with an empty queue, new usage totals and no session-specific tool or privacy approvals; linked attachment notes are shared, not copied. The branch is saved as a session immediately and gets its own archive when saved or continued.

The branch rebuilds model history from the full messages up to the chosen response rather than reusing a summary that might include later turns. Its context may therefore differ from the original chat's compacted context and may need compaction before the next request.

Messages can be queued while a response is in progress. A chat's queue runs in order. A failure pauses the queue until the failed item is retried or removed.

The message box accepts up to 25,000 UTF-16 code units. A paste that exceeds the limit is saved as a Markdown note in `LLM Chat Attachments/`. The note is indexed before the message is sent, and vault retrieval is enabled for that message. The model receives the note path and can request bounded reads with the existing approval controls.

Responses over 25,000 UTF-16 code units are saved to the attachment folder and linked in chat. Removing an attachment from the composer does not delete its note.

The chat header shows compact context and cost indicators. **Last chat request** reports provider-reported prompt tokens or an estimated UTF-8 byte count when token usage is unavailable. Provider-reported usage and cost are accumulated for chat and compaction requests, but not embeddings.

Tool activity can be shown, collapsed to a details row or hidden. The display mode applies only to the current chat panel session.
Tool-call notices show the approval and scope separately from the execution status. A successful status means the handler returned without an error; older or interrupted calls may have an unknown status.

## Archives

Successful chat turns are saved as JSON in `LLM Chat Archives/`, including the full transcript and compacted context needed to continue. In the conversation menu, **Sync Chat to Archives** saves the chat to its linked archive file (creating it the first time; if that file was moved, deleted or edited outside the plugin, it is left unchanged and the chat is saved to a new archive that it syncs to from then on), **Backup Snapshot to Archives** writes the chat to a new archive file that is never updated afterwards (the chat stays linked to its own archive), and **Restore Chat from Archives** opens a picker and loads an archive into the current chat. **Clear conversation** starts a new chat without deleting the archive.

Use **Export chat to Markdown** in the chat header menu to create a readable note in `LLM Chat Archives/`. Each export creates a new file and is not a restorable JSON archive.

**Export full context (zip)** creates a regular, unencrypted zip archive in the same folder. It includes the chat state, tool notices, available provider requests and responses, reasoning and attachment snapshots; configured API keys are not deliberately included, but secrets present in chat content can be. Anyone who can read the archive can read this content, so store and share it accordingly.

Extra request details and attachment snapshots are held only in memory until export. They are lost on restart, and old chats cannot recover details that were never captured. The export warns when earlier details are unavailable. **Import full context (zip)** creates a new chat without enabling archived permissions, switching the configured model or skill, or automatically rerunning queued work. The archived context-source selection is restored for the current session. Imported chat data and attachments are stored unencrypted in the vault; attachments are restored to their original `LLM Chat Attachments/` paths only if absent or identical. Conflicting versions stop the import. Request traces and reasoning are restored in memory and disappear again after restart.

The archive folder, including Markdown files and subfolders, is excluded from indexing and full-text search. Archive JSON files are unencrypted and may contain sensitive prompts and responses. Protect or delete them accordingly.

## Conversation compaction and model guidance

Before a queued chat request, the plugin estimates the prompt, including selected context and tool definitions. When a context limit is known, it reserves capacity for reply and safety margins and incrementally summarizes older exchanges.

The estimate uses UTF-8 bytes as a conservative heuristic, not an exact token count. The most recent exchange is retained. If the remaining prompt still cannot fit, the job pauses instead of silently dropping content.

**Compact conversation** manually summarizes older messages when more than four exist. Summaries are lossy and may omit or misrepresent information. Compaction sends older conversation to the configured chat endpoint and can incur charges.

The panel provides local keyword guidance for embedding, coding, reasoning, vision or general-purpose models. This is heuristic guidance only and does not change settings or guarantee the best model.

## Skills

A skill is reusable instructions plus a context mode (`active`, `retrieval` or `none`). Built-ins include Summarize note, Extract action items and Find related notes.

Add Markdown skills in `<vault>/LLM Skills/` or `<vault>/.obsidian/plugins/llms-for-vaults/skills/`. The file name is the skill name and the body is the instruction. Optional front matter supports `description:` and `context:`. Run one with **Run skill** or select it in the chat panel.
Open **Skills** from the chat's conversation actions menu to manage skills.
