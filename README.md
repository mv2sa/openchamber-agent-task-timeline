# Agent Task Timeline

See which agent a chat called, when the call started, and what happened. The agent name appears on the tool row as soon as the call specifies it. **Work Status → Agent tasks** lists each recorded invocation in the current chat.

## Install

Requires OpenChamber 2.11.1 or later with OpenCode 2.x. Native subagent calls work without OMOS. VS Code does not load OpenChamber extensions.

1. Open **Settings → Extensions**.
2. Paste `https://github.com/mv2sa/openchamber-agent-task-timeline` into **Folder, ZIP, or URL** and choose **Add**.
3. Review the requested permissions and choose **Allow and enable**.

The GitHub repository ships the built panel and service. Installing needs no Bun or build step. On mobile, the extension is installed on the OpenChamber server you're connected to.

## Demos

### Agent Task Timeline 0.4.0 (Collapsed Work Status summary & native settings)

Captured in stock OpenChamber 2.11.1 (dark mode) with synthetic chat and timeline data. Folding **Agent tasks** keeps a live summary (`1 running · 3 tasks`) in the section header on desktop and emulated phone, and **Settings → Extensions → Agent Task Timeline** exposes history depth, timestamp display, and workflow run visibility.

<img src="docs/demos/v0.4-collapsed-desktop.png" alt="Desktop Work Status panel showing folded Agent tasks section with live 1 running and 3 tasks header summary" width="320"> <img src="docs/demos/v0.4-collapsed-mobile.png" alt="Emulated phone Work Status drawer showing folded Agent tasks section with live 1 running and 3 tasks summary" width="360">

![Desktop OpenChamber Extensions settings showing Agent Task Timeline auto-load depth, timestamp display, and workflow run toggle](docs/demos/v0.4-settings-desktop.png)

<img src="docs/demos/v0.4-settings-mobile.png" alt="Emulated phone OpenChamber Extensions settings showing Agent Task Timeline native settings" width="360">

### Agent Task Timeline 0.3.0 (Show call & Open chat)

Captured in stock OpenChamber 2.11.0 (dark mode) with synthetic chat and timeline data. The phone view uses browser emulation.

<img src="docs/demos/v0.3-desktop.png" alt="Agent Task Timeline 0.3.0 on desktop Work Status showing numbered reviewer instances with Show call and Open chat actions" width="320"> <img src="docs/demos/v0.3-mobile.png" alt="Agent Task Timeline 0.3.0 in the mobile Work Status drawer showing Show call and Open chat actions" width="360">

### Recorded walkthroughs (0.2.1)

These recordings show Agent Task Timeline 0.2.1 in stock OpenChamber 2.9.0 with OpenCode 2.4.4, using an isolated synthetic chat. The phone view uses browser emulation. Loading pauses are slowed for readability; they are not performance measurements.

### Desktop web

Open Work Status to load earlier calls automatically. Both **review (1)** rows point to the same child chat; **review (2)** points to a different one. Expand a timestamp to see milliseconds and the time zone, or choose **Refresh** to check for updates.

![Agent Task Timeline on desktop automatically loads earlier calls, numbers reused review chats, reveals a precise timestamp, and refreshes the results](docs/demos/desktop.gif)

### Mobile web

Open the workspace drawer to see the same timeline. Tap **Open chat** on a task to jump to its child conversation.

<img src="docs/demos/mobile.gif" alt="Agent Task Timeline on mobile auto-loads older calls, distinguishes reused child chats, refreshes the timeline, and opens a child conversation" width="390">

## Use the timeline

- Open **Work Status → Agent tasks**. On a phone, open the workspace drawer first.
- Select a timestamp to see milliseconds and the time zone. If OpenCode didn't record the start, the row still appears with **Invocation time unknown**.
- Choose **Show call** to scroll directly to the invocation message in the current chat. On a phone, close the workspace drawer to see it.
- Choose **Open chat** to select a linked child. On a phone, close the workspace drawer to see it. When the same agent name has more than one linked call, a numbered suffix such as **reviewer (1)** identifies rows that share the same child chat.
- When a chat runs OpenChamber workflows and the **See workflow runs** permission is enabled, **Workflow runs** appears below the agent task list with phase and agent progress. Choose **Open run** to jump to that run in the Workflows panel (or the phone Workflows tab).
- Opening **Agent tasks** automatically loads earlier calls in the current chat up to the auto-load limit and reacts to session lifecycle updates while visible. Choose **Refresh** to reload immediately or retry after an error.

- Folding **Agent tasks** keeps a compact summary (such as `2 running · 5 tasks`) in the collapsed Work Status section header on desktop and mobile.

A background launch can return while the child is still working. If OpenCode's records can't tie a result to this invocation, the row says **Unknown**. That can happen with older records or when an agent continues an existing child chat. The timeline covers recorded `subagent` and `task` tool calls plus local session workflow runs.

Configure history auto-load depth, workflow run visibility, and local vs UTC timestamp display under **Settings → Extensions → Agent Task Timeline**. Use **Work Status → Choose sections** to hide **Agent tasks** and keep the inline labels. Use **Disable** in **Settings → Extensions** to turn off both.

## Permissions

OpenChamber runs the local service under the server user's account without a sandbox. Approve it only if you trust its code. The service uses OpenChamber's read-only OpenCode connection to check the selected chat and linked children. It returns task metadata to the panel, keeps no transcript log, and sends nothing to external services. It uses session access to open child chats or scroll to an invocation message, and optional read-only workflow access to show and open the session's workflow runs. The extension does not run agents or change their settings.

## My extensions

- [OMOS queues](https://github.com/mv2sa/omos-queues) lets you reorder model fallbacks and review changes before saving.
- [Codex reset forecast](https://github.com/mv2sa/openchamber-codex-reset-forecast) shows the odds of a global usage limit reset in the next 24 and 48 hours.

## Build from source

```sh
bun install --frozen-lockfile
bun run check
```

In **Settings → Extensions**, add the built folder by its path on the OpenChamber server.
