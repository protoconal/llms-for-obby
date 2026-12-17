# Features

## Chat, search and archives

The chat panel has independent **Active note** and **Vault embeddings** toggles. Active note is enabled by default. Active note sends the entire current Markdown note to the chat endpoint. Vault embeddings performs an automatic retrieval search.

When both are enabled, both are sent and the model is instructed to prioritize the active note. Large notes may exceed the model's context limit. Archive-folder notes cannot be selected as active-note context. Toggle changes affect subsequent messages, not jobs already queued.

The model has separate read-only tools for semantic **vault embeddings search**, filename lookup, literal text search, and bounded Markdown reads. Filename lookup returns up to 50 paths; literal text search returns up to 50 paths with short excerpts. It uses the same case-insensitive text matching as **Search vault text**, not embeddings or Obsidian's advanced search operators. File reads return up to 4,000 characters at a time and can continue from the returned offset. Archive-folder notes are excluded.

Each model-requested tool call follows its configurable **Policy** setting: **Ask**, **Allow** or **Deny**. New tools default to Ask. **Ignore Ask policies** automatically approves Ask decisions for the current chat session; it does not override Deny or personal-information approval. The initial automatic embedding search is authorized by the **Vault embeddings** toggle. The `vault_embeddings_search` tool is only available when vault embeddings are enabled; the local filename, text search and file-read tools do not require embeddings. Denied calls tell the model that no operation was performed. Tool names and policy decisions appear in the chat, without logging tool arguments.

The **Policy** settings tab also controls the personal-information scan for outgoing chat requests, manual compaction and wiki generation. When enabled, matching content must be approved before it is sent; this approval is separate from tool policies and cannot be bypassed. The **Privacy** tab lets you edit named RE2 patterns, choose whether each applies to all outbound content or selected tools, and import or export JSON rules. The default rules cover email, phone, street-address-like, Canadian postal-code, SSN/SIN and payment-card-like patterns. Detection is pattern-based and can produce false positives or miss sensitive data.

The model may ask structured questions: free text, single choice, multiple choice or yes/no. Canceling a question pauses the job. The model can make at most five tool calls per message by default; configure this under Settings -> **Max tool calls**.

Set **Max tool calls** to `0` to restore the default of five. The **Bypass tool call limit** toggle is disabled by default. The model cannot edit notes or run commands with these tools. Tool calling requires a compatible chat model and provider.

Enter a literal phrase in the chat input and choose **Search vault text** for a local, case-insensitive linear scan of Markdown contents. Results include an excerpt and open the matching note. The first 50 matching files are shown. This search does not require embeddings or an index.

Open **Sessions** at the top of chat, or use **Open LLM chat sessions**, to create, open, rename or delete conversations. Each chat has its own conversation, queue and usage totals. Switching chats does not stop a running request in another chat.

Messages can be queued while a response is in progress. A chat's queue runs in order. A failure pauses the queue until the failed item is retried or removed.

The message box accepts up to 25,000 UTF-16 code units. A paste that exceeds the limit is saved as a Markdown note in `LLM Chat Attachments/`. The note is indexed before the message is sent, and vault retrieval is enabled for that message. The model receives the note path and can request bounded reads with the existing approval controls.

Responses over 25,000 UTF-16 code units are saved to the attachment folder and linked in chat. Removing an attachment from the composer does not delete its note.

The chat header shows compact context and cost indicators. **Last chat request** reports provider-reported prompt tokens or an estimated UTF-8 byte count when token usage is unavailable. Provider-reported usage and cost are accumulated for chat and compaction requests, but not embeddings.

Tool activity can be shown, collapsed to a details row or hidden. The display mode applies only to the current chat panel session.

## Archives

Successful chat turns are saved as JSON in `LLM Chat Archives/`, including the full transcript and compacted context needed to continue. **Restore archive** opens a picker. **Clear conversation** starts a new chat without deleting the archive.

Use **Export chat to Markdown** in the chat header menu to create a readable note in `LLM Chat Archives/`. Each export creates a new file and is not a restorable JSON archive.

The archive folder, including Markdown files and subfolders, is excluded from indexing and full-text search. Archive JSON files are unencrypted and may contain sensitive prompts and responses. Protect or delete them accordingly.

## Conversation compaction and model guidance

Before a queued chat request, the plugin estimates the prompt, including selected context and tool definitions. When a context limit is known, it reserves capacity for reply and safety margins and incrementally summarizes older exchanges.

The estimate uses UTF-8 bytes as a conservative heuristic, not an exact token count. The most recent exchange is retained. If the remaining prompt still cannot fit, the job pauses instead of silently dropping content.

**Compact conversation** manually summarizes older messages when more than four exist. Summaries are lossy and may omit or misrepresent information. Compaction sends older conversation to the configured chat endpoint and can incur charges.

The panel provides local keyword guidance for embedding, coding, reasoning, vision or general-purpose models. This is heuristic guidance only and does not change settings or guarantee the best model.

## Skills

A skill is reusable instructions plus a context mode (`active`, `retrieval` or `none`). Built-ins include Summarize note, Extract action items and Find related notes.

Add Markdown skills in `<vault>/LLM Skills/` or `<vault>/.obsidian/plugins/llms-for-obsidian/skills/`. The file name is the skill name and the body is the instruction. Optional front matter supports `description:` and `context:`. Run one with **Run skill** or select it in the chat panel.
