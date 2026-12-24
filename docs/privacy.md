# Privacy and limitations

With defaults, note contents stay on local services. Changing an endpoint to a remote service sends the relevant data to that service:

- Indexing sends non-archive Markdown chunks to the embedding endpoint and, when selected, the ChromaDB endpoint. If PDF/image extraction is enabled, it also sends extracted text chunks.
- Retrieval sends the question to the embedding endpoint.
- Chat sends the question, conversation history and selected context to the chat endpoint.
- Approved model-requested filename and text searches can send vault paths and matching excerpts to the chat endpoint; approved file reads can send note content.
- Wiki generation sends the active note and retrieved excerpts to the chat endpoint.
- An explicit MCP connection sends protocol initialization and tool-discovery
  requests to the configured endpoint. Enabled MCP tools can send model-chosen
  arguments, potentially including vault content, to that endpoint and may
  have side effects. Results may be sent to the chat provider. An optional
  bearer token is kept in memory, not saved in plugin data.
- Enabled trusted Obsidian subplugin tools receive model-chosen, schema-validated
  arguments in-process. Their handlers run with the registering plugin's
  existing Obsidian privileges and may access or change anything that plugin
  could. Results may be included in later chat requests.
- The optional local MCP server can return selected read-only vault tool
  results to any local client possessing its session credential, after
  per-call approval and a separate privacy check. If semantic embeddings search
  is enabled, its query also goes to the configured embedding endpoint and is
  subject to embedding privacy approval.

MCP tools are disabled until individually enabled and default to Ask regardless
of the built-in default policy. The session bypass cannot approve MCP Ask
decisions. When privacy scanning is enabled, applicable global rules scan
arguments before each MCP call with separate approval for that destination;
file-specific chat exceptions do not apply. Results are scanned separately
before the next chat-provider request. Trusted Obsidian subplugin tools are
also disabled until individually enabled and default to Ask. Their Ask prompts
are independent of the session bypass. Tool-specific privacy targets can
include configured MCP and subplugin identities; these target settings remain
valid while those tools are temporarily unavailable.
Saved dynamic privacy targets also remain visible and valid after a provider is
removed, even if the tool was never individually enabled or configured.

The local MCP server is off until manually started, binds only to loopback and
requires a generated bearer credential. Treat that credential as a secret:
it is kept in memory, shown in settings, and revoked on stop or plugin unload.
Every call requires approval independent of chat policies and bypasses. Results
are scanned against the configured rules even if chat scanning is disabled;
detected content requires a separate disclosure approval. A closed or timed-out
prompt denies the request. The credential is not an identity system or OAuth,
and privacy patterns cannot detect all sensitive content.

The **Policy** settings tab configures each model tool call as **Ask**, **Allow** or **Deny**. Tools without a configured policy use the **Default policy** (Ask unless changed); MCP and trusted Obsidian subplugin tools have independent per-tool policies. The session-only Ask-policy bypass does not override Deny policies or approve external/in-process tool calls configured as Ask. When enabled, the personal-information scanner checks outgoing chat requests, including conversation history, selected vault context, tool arguments and tool results, and prompts before sending detected matches to the chat provider, except for file-specific rules silenced in the session. It also checks manual compaction and wiki-generation requests. Wiki generation and skills attribute each note's text to that note, so findings name the file, and they apply the current chat's per-note **Block** and **Redact** defaults; that chat's per-note allowances do not carry over, so these commands are never less strict than the chat. Wiki generation refuses notes in the chat archive folder. The prompt lists each matched text (up to five distinct matches per rule, long matches shortened) followed by the rules it breaks. Match details are not separately recorded in the chat transcript, saved queue or logs, which record rule names and counts only. A full-context zip export is not encrypted and can contain sensitive text actually sent to a provider, tool results and attachment snapshots. Privacy approval is independent of tool policy.

The **Privacy** settings tab contains editable RE2 patterns and their targets. A rule can scan all outgoing chat content or only arguments/results for selected tools. Configured MCP and subplugin tool identities remain selectable even when their provider is offline or temporarily unloaded. Rules can be imported and exported as version 1 JSON; importing merges by rule ID and replaces matching IDs: rules already present keep their position (updated in place), new rules are appended in file order, nothing is sorted, and a file with any invalid rule is rejected as a whole without changing your rules. The built-in patterns are heuristic detectors, not a guarantee of privacy: false positives and missed matches are possible, and disabling or editing rules changes what is detected. The approval prompt is laid out per rule: each rule that matched gets its own block, in the colour set for that rule, showing a coloured circle and the rule name, how many matches it found and in which notes, then each matched text with a short snippet around it. Each rule has a round colour swatch at the start of its row under Settings → Privacy; selecting it opens a colour picker. Colours are display preferences kept in their own setting, separate from the rules: they are not part of the rule schema, exported rule files do not contain them and imports do not change them. A rule with no chosen colour gets a default that depends only on its ID (a hash picks one of six palette colours), so it keeps the same colour whatever its position or whichever device or import it came from. The rule name is drawn on its colour in black or white, whichever has the higher WCAG contrast, so any colour stays readable. Removing a rule forgets its colour.

When the scanner reaches its limit for nested JSON, it flags the unscanned content for review even if no privacy rule matches. It does not treat the message as clean on later rounds.

Before sending file text or search queries to a non-local embedding endpoint, the plugin checks configured all-content privacy rules even if chat scanning is disabled. The indexing jobs view requests approval separately for each matching file or query. Denied files are skipped, their previous index entries are retained, and denied queries fail; scheduled indexing skips matching files without prompting. Skipped files remain eligible for a later indexing attempt. Local means `localhost`, `127.0.0.1` or `[::1]` — the same loopback hosts that API keys and MCP URLs treat as local. Private-network (RFC 1918, unique-local) addresses and every other hostname are treated as non-local without DNS resolution, so a LAN embedding server is scanned and prompts like any remote one. A separate remote vector store may receive successfully indexed note text.

The ChromaDB server is a trust boundary, not a privacy-gated destination. It receives the full text of every indexed chunk, plus its path and vector, and privacy rules are not applied to what it stores: the embedding-endpoint check above decides whether a file is indexed at all, and a file that passes (or an endpoint that is local) is stored in ChromaDB as is. Only connect to a ChromaDB instance you would trust with a copy of the indexed notes, prefer HTTPS for anything that is not on loopback (settings warn about plain HTTP), and protect its storage and access like the vault itself. If you cannot trust the server, use the built-in or SQLite store instead.

PDF and image extraction is opt-in and runs locally using Poppler and Tesseract. Extracted text is subject to the same privacy checks as note text. OCR can miss or misread sensitive text.

API keys and the ChromaDB token are stored in Obsidian's secret storage, not in the vault. The plugin requires Obsidian 1.11.4 or later, which provides it; if the API is ever unavailable the keys stay unencrypted in the plugin data and the settings say so. Keys read from environment variables for testing are never saved. Vector stores retain note text and vectors. Secure their files and network access, and only configure endpoints you trust. On desktop, requests to chat, embedding and ChromaDB endpoints refuse HTTP redirects (as streaming replies and MCP connections always do), so neither a key nor request content is forwarded to another host; set the endpoint to its final URL if a server redirects. These requests use the same Node.js networking as MCP connections, so the operating system's proxy settings are not applied to them. On mobile, Obsidian's request API is used, which follows redirects and forwards the key and, for 307/308 redirects, the request body; only configure mobile endpoints you trust not to redirect. Executables the plugin runs from its own folder (`bin/sqlite3`, the sqlite-vec extension) are checked against SHA-256 hashes first; see [Storage](storage.md).

In chat, a detected rule can be silenced for a specific identified file for the current session. This permits matching content from that file without another prompt, including later changes, retrieved excerpts and tool results. Other files and unattributed text remain protected. Restore a silenced rule in the chat panel; exceptions are not saved and clearing the conversation removes them.

Retrieved notes and MCP or trusted Obsidian subplugin tool descriptions and results are untrusted input and may contain misleading instructions. The plugin tells the model to treat them as data, but cannot guarantee prompt-injection resistance or factual answers. A trusted subplugin registration is not sandboxed: trust the code itself, not just its schema or approval prompt. Review generated content and citations before relying on them.

Remote media in chat replies is not loaded automatically. A reply that embeds an image, video, audio, iframe or other remote content (for example `![](https://example.com/x.png)` or `<img src="https://…">`) could otherwise leak conversation or vault text through the URL the moment it is displayed, because loading media contacts its server without any click. Replies are rendered in a staging area whose content security policy blocks remote loads, and each remote item is shown as a **Load remote …** button naming its host. Remote CSS backgrounds and stylesheets in replies are removed. Vault images, note embeds and ordinary links are unaffected.

Clicking the button opens a review instead of loading. It shows the full decoded URL (host, path, each query parameter, fragment and subdomain) and a risk level from local checks:

- **High**: a query value, fragment or subdomain shares 8 or more characters with text the model was given in this chat (your messages, notes, excerpts, tool results; plain or base64/hex-encoded), a path shares 16 or more, or a privacy rule matches the decoded URL. Loading the full URL then requires an explicit confirmation.
- **Medium**: encoded-looking values, unusually long or deep subdomains (data can leak through the DNS lookup alone), or a query string to a host that appears only in the reply.
- **Low**: none of these signals.

The review offers **Load without query string** (preferred when only the query or fragment is flagged), **Load full URL**, **Copy link** (copies without loading) and **Cancel**. Any load tells the server your IP address and that the reply was shown. These checks are heuristics: data can be encoded in ways they do not recognise, so a low rating is not a guarantee. Under **Settings → Privacy → Remote media in replies** you can list hostnames whose media loads without review when it rates low; anything with a risk signal is still reviewed. The list is empty by default, and the review for a single low-risk host offers to add it. Content the plugin writes into notes (skill and wiki output) is rendered by Obsidian itself, which loads remote images in notes as usual.

Approval applies to the specific media shown in the review. Unrelated updates do not reload it or ask for approval again. Loading without a query string also drops inline documents.

Chat archives and attachment notes are ordinary unencrypted vault files. They may be synced or backed up with the vault and can contain sensitive prompts or responses. Archive data is excluded from indexing and full-text search, but the plugin cannot protect locally stored files from vault-wide sync or backup tools.

API failures include bounded HTTP, endpoint, model and provider context in plugin messages and the Obsidian developer console. Review logs before sharing them.

## Optional local LLM DLP

Under **Settings → Privacy → Local LLM data loss prevention**, enable an additional,
independent classifier for health information, credentials/secrets, personal
details, private financial data, confidential business/legal information and
other sensitive content. It supplements RE2 rules; turning off pattern scanning
or allowing a note in the session does not disable DLP.

1. Install and start [Ollama](https://ollama.com/) on the same device.
2. Run `ollama pull qwen3:4b` (roughly a 2.5 GB download). The plugin does not
   download models or start Ollama.
3. Keep the DLP endpoint at `http://127.0.0.1:11434`, select `qwen3:4b`, and use
   **Test DLP** with a synthetic medical example before enabling the toggle.

The module is off by default. It scans the serialized chat payload,
including history, context, tool definitions, arguments and results, on every
provider round, including compaction and wiki generation. Chat is scanned even
on loopback, because a local server such as Ollama can forward requests to a
cloud model. It also checks text
before remote embedding requests (including configured connection-test samples) and arguments before MCP and trusted Obsidian
subplugin calls (even in-process/local tools). Embeddings to loopback
are not DLP-scanned. LAN addresses count as remote. A flag requires **Approve
once** for that destination, independently of tool policy. A missing approval,
unavailable reader, malformed/incomplete response or scan-limit error prevents
sending. Scheduled indexing cannot approve flags unattended. DLP flags do not
offer automatic redaction or per-note/session allowances.

By default, only loopback DLP endpoints are allowed. The reader must report locally installed
model metadata; Ollama cloud models are rejected before input is sent. The module
uses the desktop transport that refuses redirects and passes no provider API
keys to the reader. Trust the local Ollama process and its model installation:
metadata checks cannot establish what an arbitrary local service does with data.
For additional isolation, start Ollama with `OLLAMA_NO_CLOUD=1`. Classification
uses no tools, disables thinking, and requires a strict JSON category list.
Only fixed category labels are shown in DLP findings; the plugin does not persist
scanner prompts/responses or quote sensitive snippets in DLP approval notices.
Reader error bodies are withheld to avoid leaking echoed fragments.

Inputs are scanned in overlapping windows of at most 4,000 UTF-16 code units with
512-unit overlap, with a 128,000-unit serialized-input limit. Oversized requests
are blocked, not silently truncated; reduce the context or split the request.
Within a chat turn, the plugin can reuse verdicts for identical windows from the
previous round if the reader endpoint, model, and reported modification time
are unchanged. The reader is verified on each round, and flags still require
approval each time.
The reader requests a 16,384-token context and refuses truncation/context shifting.
Scanning adds latency, particularly on CPU and for large contexts. DLP is an
instruction-prompted general model, **not** a specially trained or certified
detector: false positives, missed disclosures, cross-window context loss and
prompt-injection failures remain possible. It does not inspect image pixels,
decode arbitrary encodings, gate remote media, protect archives/exports, scan
local MCP server responses, or independently gate ChromaDB storage.

To run the opt-in live checks using synthetic data only:

```bash
OLLAMA_DLP_LIVE=1 node --test test/models/ollama-dlp.live.js
```

### Development remote-reader bypass

If running Ollama inside a development container exhausts resources, run it on a
separate trusted host instead. Enable **Development: allow remote DLP reader**
(`dlpAllowRemoteDev: true`) in Privacy settings, then set **DLP Ollama endpoint**
to that host's Ollama URL. The flag is off by default and requires literal `true`.
Use HTTPS where possible; plain HTTP is supported for isolated development
networks but does not encrypt request content. Change the endpoint back to
loopback before disabling the bypass.

**Warning:** the remote reader receives scanned request content **before**
disclosure approval, potentially including health information and secrets.
Use synthetic development data only. This bypass relaxes endpoint locality,
not classification, explicit approval, failure blocking, cloud-model rejection,
or redirect protection. The model must be installed on the chosen Ollama server;
the plugin still does not start a local model or download one.

Run synthetic live tests against your own trusted remote server without starting
Ollama in the container:

```bash
OLLAMA_DLP_LIVE=1 OLLAMA_DLP_ALLOW_REMOTE_DEV=1 \
  OLLAMA_DLP_URL=https://your-trusted-ollama-host \
  node --test test/models/ollama-dlp.live.js
```
