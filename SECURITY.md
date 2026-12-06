# Security Policy

## Reporting a vulnerability

**Please do not open public GitHub issues or pull requests for security vulnerabilities.**

Report suspected vulnerabilities privately through GitHub's **Security → Advisories → Report a vulnerability** form on this repository. Include the affected version or commit, minimal reproduction steps using synthetic data, and the security impact.

## Threat model

OpenChamber runs `service/main.js` on the host under the server user's account without a sandbox, using OpenChamber's read-only OpenCode connection.

What counts as a vulnerability here:
- Escalating beyond the documented read-only scope (mutating OpenCode sessions/settings, running arbitrary commands, or reading local files outside OpenCode metadata)
- Exfiltrating transcripts, metadata, or credentials to external destinations
- Cross-site scripting (XSS), HTML injection, or unsafe DOM rendering in `panel/` from untrusted session titles, prompts, descriptions, or tool metadata
- Supply-chain or packaging flaws in committed bundles (`panel/main.js`, `service/main.js`) diverging from their TypeScript sources

## Supported versions

Security fixes apply to the latest release on `main`.
