# Copilot Review Instructions

Focus on correctness, contract safety, and packaging invariants:

- **Committed bundles:** Because OpenChamber installs this extension directly from GitHub without running a build step, any PR editing `panel/*.ts`, `service/*.ts`, or `contract.ts` must include matching rebuilt `panel/main.js` and/or `service/main.js` outputs produced by `bun run check`.
- **Read-only host service:** `service/` runs unsandboxed under the server user's account and must remain strictly read-only against OpenCode. Flag any new write paths, shell execution, network egress outside OpenChamber's OpenCode connection, transcript persistence, or added capabilities.
- **Privacy in tests and demos:** Tests and demo assets must use synthetic data only—never real transcripts, user paths, or tokens.
- **Keep scope tight:** Check that status attribution remains conservative (`Unknown` when records cannot tie a result to a specific invocation) and that desktop and mobile panel behavior stays responsive.
