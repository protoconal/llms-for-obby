# MCP and tool extension implementation plan

## Scope and defaults

- Support MCP tools over Streamable HTTP on desktop. Stdio, scripts, resources,
  prompts, sampling and elicitation are outside the initial scope.
- External servers and the optional local server are disabled until configured.
- External tools require explicit enablement and default to Ask, independently
  of the global default policy and session bypass.
- Trusted Obsidian subplugins run in-process with Obsidian's existing
  privileges; the extension API is not a sandbox.

## 1. Shared tool-provider API

- Introduce a versioned registry with stable provider and tool identities,
  schemas, handlers, registration, unregistration and lifecycle cleanup.
- Preserve built-in names, policies, attachment restrictions and behavior.
- Namespace external model-facing names and reject collisions and unsupported
  schemas.
- Snapshot available definitions per model request; recheck provider
  availability, identity, schema and policy before invocation.
- Include dynamic definitions in context-budget estimates and privacy settings.
  Preserve settings for temporarily unavailable tools.

## 2. Trusted subplugin integration

- Expose a documented versioned registration API on the plugin instance with
  provider identity, tool definition, async handler and disposal.
- Require user enablement and per-tool policy. Clean up on provider unload and
  fail clearly when a provider disappears during a chat.
- Provide an example Obsidian plugin demonstrating registration and cleanup.

## 3. Streamable HTTP MCP client

- Use a compatible official MCP SDK after verifying Electron and bundle
  compatibility.
- Configure multiple named endpoints, connection status, tool selection and
  disconnect/reconnect.
- Implement initialization, version negotiation, paginated discovery,
  list-change updates, JSON/SSE responses and tool calls.
- Validate schemas and arguments. Report unsupported result types and protocol
  capabilities explicitly rather than silently dropping them.
- Apply timeouts, response-size limits and cancellation. Never automatically
  retry a tool call after an uncertain failure: it may have side effects.
- Require HTTPS except for loopback. Initially support unauthenticated endpoints
  and user-supplied bearer credentials; report OAuth-protected servers as
  unsupported until an OAuth phase. Never forward credentials across origins.

## 4. Approval and privacy boundaries

- Show provider, destination, tool and bounded arguments before approval.
- Scan outbound tool arguments before sending them to an external server,
  separately from scanning results before sending them to the chat provider.
- Treat descriptions and results as untrusted. Do not infer safety from server
  annotations, or log credentials, arguments or result content.
- Explain that heuristic scanning cannot prevent all disclosure or prompt
  injection.

## 5. Optional local MCP server

- Keep the server disabled by default, bind only to loopback, require a
  generated revocable client credential and validate HTTP Origin/Host.
- Initially expose only explicitly selected built-in read-only vault tools, not
  external or subplugin tools. Preserve archive exclusions and bounded reads.
- Bind requests to the running vault and require approval per call independent
  of chat-session bypasses. Deny when approval cannot be obtained.
- Check outbound results against privacy rules before sending them to the
  client; permission to execute a tool does not approve data disclosure.
- Stop the listener and close sessions on disable or plugin unload. Document
  that local credentials are not a general OAuth server.

## 6. Verification and documentation

- Test registry lifecycle, collisions, permissions, privacy scanning, schema
  changes and unavailable providers.
- Test Streamable HTTP interoperability with JSON/SSE, pagination, errors,
  disconnects and uncertain side effects.
- Test server authentication, Origin rejection, vault restrictions, denied
  approvals and shutdown. Exercise a real Obsidian desktop session.
- Update feature, privacy and development documentation with supported protocol
  versions and credential-storage limitations.

Delivery order: registry, subplugin API, HTTP client, optional server, then
interoperability and release validation. OAuth and arbitrary scripts are
separate follow-up work.

## Current progress

The internal registry foundation and HTTP client transport are in place.
Discovery rejects more than 100 pages, 500 tools, or 1 MiB of serialized
tool definitions across pages, and its timeout covers all pages; it does not
truncate results. The HTTP transport caps decoded responses and individual SSE
events at 2 MiB and closes the connection if a limit is exceeded. The MCP
settings tab supports manual connections with session-only bearer tokens and
per-tool chat enablement and policies. MCP chat calls use bounded schema
validation, destination-specific approval and privacy checks, and reject
unsupported content types. Trusted Obsidian subplugins can register version 1
tools in-process with namespaced identities, disabled-by-default per-tool
settings, independent Ask policies and lifecycle cleanup. Dynamic tool
definitions are included in request estimates and their privacy targets persist
while configured providers are unavailable. This registration API runs trusted
code with the host plugin's existing privileges and is not a sandbox. The
supported JSON Schema subset and remaining limitations are documented in
[features.md](features.md) and [development.md](development.md). The optional
desktop local server binds to loopback with a session-only credential, exposes
only selected built-in read-only tools, including semantic embeddings search,
and requires per-call and separate privacy approvals. It is started manually
and shuts down with the plugin.
