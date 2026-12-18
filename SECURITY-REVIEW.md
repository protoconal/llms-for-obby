# Security Review Summary

## Summary

Two findings were identified and fixed:

| Severity | Area | Status |
|---|---|---|
| High | GitHub Actions secret exposure | Fixed |
| Medium | MCP prompt injection | Fixed |

## High: Pull-request secret exposure

The test workflow previously passed `OPENROUTER_API_KEY` to `npm test` for pull-request events. Pull-request code could read that secret and potentially exfiltrate it.

### Fix

- Added explicit `permissions: contents: read`.
- Added `workflow_dispatch`.
- Moved live OpenRouter tests into a separate `live-test` job.
- The live job is skipped for `pull_request` events, so no live API secret is exposed to pull-request code.

## Medium: MCP metadata and result prompt injection

MCP server names, tool descriptions, schema annotations, and tool results are external data and could contain instructions intended to influence the model.

### Fix

- MCP tool definitions now use a generic description and do not expose server-controlled tool descriptions.
- MCP schema annotations (`title`, `description`, `examples`, and `default`) are removed recursively before sending schemas to the model.
- MCP text results are prefixed with an explicit untrusted-result marker.
- Targeted tests verify untrusted schema metadata is removed and tool results are marked.
