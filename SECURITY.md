# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's
[private vulnerability reporting](https://github.com/protoconal/llms-for-obsidian/security/advisories/new)
instead of opening a public issue. Include the plugin version, steps to reproduce and the impact you expect.

The plugin runs inside Obsidian with access to your vault, so issues involving path traversal, unintended
disclosure of note content to a model or MCP server, bypassed tool approvals or privacy rules, and unsafe handling of
imported archives or MCP schemas are treated as security issues.

## Automated checks

CI runs CodeQL, `npm audit`, dependency review and property-based fuzz tests (`test/fuzz/`). See
[docs/development.md](docs/development.md#fuzzing-and-security-scanning).
