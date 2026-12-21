Releases

Warning
The release name null does not include the version 0.2.5 from manifest.json.

Recommendation
Release contains extra unsupported files
llms-for-obby-darwin-arm64.zip, llms-for-obby-darwin-x64.zip, llms-for-obby-linux-arm64.zip, llms-for-obby-linux-x64.zip, llms-for-obby-windows-arm64.zip, llms-for-obby-windows-x64.zip, SHA256SUMS
All other files will not be downloaded by Obsidian.

Pass
The main.js release asset has a verified GitHub artifact attestation.

Pass
The styles.css release asset has a verified GitHub artifact attestation.

Behavior

Error
Plugin appears to overwrite its own files by extracting an archive (main.js/manifest.json + file write + ZIP extraction)
Extracting and overwriting plugin files at runtime is a self-update mechanism that bypasses Obsidian's plugin update process and can be used to deliver malicious code. Learn more

Warning
Direct Filesystem Access: Uses the Node.js fs module to access the filesystem outside of the Obsidian vault API. Can read and write any file on the system.

Warning
Shell Execution: Executes shell commands via child_process. Gives the plugin full control over the system.

Recommendation
Vault Enumeration: Enumerates all files in the vault (vault.getFiles, getMarkdownFiles, etc.). Gives the plugin access to every file path in the vault.

Recommendation
Clipboard Access: Reads or writes the system clipboard. May expose content copied from outside Obsidian.

Recommendation
Dynamic Code Execution: Executes dynamically generated code via eval() or new Function(). Prevents full static analysis of plugin behavior.

Pass
Vault Read: Reads individual vault files via the Obsidian API (vault.read, vault.cachedRead)

Pass
Vault Write: Creates or modifies vault files via the Obsidian API (vault.modify, vault.create, etc.)

Source code

Warning
A require() style import is forbidden.
eslint.config.js:1
eslint.config.js:2

Warning
Unsafe call of an error or any typed value
@typescript-eslint/no-unsafe-call
eslint.config.js:1
eslint.config.js:2

CSS lint

Warning
Avoid :has — it can cause significant performance issues due to broad selector invalidation.
styles.css:89
styles.css:90
styles.css:91

Dependencies

Pass
No vulnerable dependencies found.

Build verification

Warning
Build output does not match the released main.js artifact
main.js
This may indicate the release asset was modified after building, built with different dependency versions, or built with a different Node version. Releases should be built directly from source via CI/CD with a committed lockfile.

