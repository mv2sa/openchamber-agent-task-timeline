# Contributing to Agent Task Timeline

## Before you start

- **Bug fixes, docs, and tests:** Open a pull request directly and link the bug report (`Fixes #N`) when applicable.
- **New features or behavior changes:** Open a **Feature request** issue first so we agree on scope before writing code.

## Local setup and checks

You need **Bun `1.4.5`** (matching CI) and **Node.js** (used by `node --check` in the check script).

```sh
bun install --frozen-lockfile
bun run check
```

`bun run check` runs TypeScript type-checking (`bun run typecheck`), rebuilds `panel/main.js` and `service/main.js`, checks their syntax with Node, runs all unit tests, and validates the extension manifest with `@openchamber/sdk`.

### Committed bundles

Because OpenChamber installs this extension directly from GitHub without running a build step, **`panel/main.js` and `service/main.js` are committed in the repository**.

- If your PR changes `panel/*.ts`, `service/*.ts`, or `contract.ts`, run `bun run check` with Bun `1.4.5` and commit the updated `.js` bundle(s). CI verifies that committed bundles match a fresh build.
- **Do not bump `package.json`'s `version`** in feature or bug-fix PRs—the maintainer bumps versions for releases so OpenChamber detects updates cleanly.

### Live verification in OpenChamber

For user-visible changes, load your local checkout in OpenChamber (**Settings → Extensions → Folder, ZIP, or URL**, using the local folder path on the OpenChamber server), reload after rebuilding, and verify both desktop web and mobile web views using synthetic chat data. Attach before/after screenshots or a short GIF in the PR description rather than committing review captures to the branch.

## Security

Do **not** open public issues for suspected vulnerabilities. See [SECURITY.md](SECURITY.md).
