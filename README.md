# omp-sidetone

Sidetone monitoring for omp: a Live Activity that follows the session's live state, and iPhone notifications for the events that need a person.

No `sidetone` CLI, npm runtime dependency, or agent token is needed. The extension talks to the two webhook APIs directly with `fetch`:

- `POST /hooks/whk_…` — notifications
- `POST/PATCH/END /hooks/whk_…/live-activities` — one Live Activity per omp session

## Install

```bash
git clone https://github.com/kush-js/omp-sidetone.git
omp plugin link ./omp-sidetone
```

Restart omp afterwards. There is no build step: omp loads the TypeScript entry point directly.

Alternatives: `omp --extension ./omp-sidetone`, or symlink the checkout to `~/.omp/agent/extensions/omp-sidetone`.

## Setup

1. In [Sidetone](https://sidetone.page), create a service and copy its **webhook URL** (`https://sidetone.page/hooks/whk_…`). Register an iPhone with the Sidetone app.
2. Start omp with the webhook in the environment:

   ```bash
   export SIDETONE_WEBHOOK_URL='https://sidetone.page/hooks/whk_…'
   omp
   ```

   Or save it in the extension's config file from inside omp:

   ```text
   /sidetone webhook https://sidetone.page/hooks/whk_…
   ```

   The file is `~/.omp/agent/sidetone.json` (or `$PI_CODING_AGENT_DIR/sidetone.json`), written with mode `0600`. An environment URL wins over the file.
3. Check delivery and the current state:

   ```text
   /sidetone status
   /sidetone test
   /sidetone test-activity
   ```

   `test-activity` reports when no iPhone has registered for Live Activities, which is a separate capability from push notifications.

## What the Live Activity shows

One card per omp session, styled as a progress card:

| Field | Source |
| --- | --- |
| Title | `omp · <workspace basename>` |
| Status | `Working 1m 20s`, `Blocked`, `Waiting for answer`, `Retrying 2/5`, `Compacting context`, `Idle 2/5 done` |
| Detail | Up to four concurrent statuses, highest priority first: current tool/command, assistant tail, blockers, todos, status bars, jobs, active modes, high context use; extra statuses collapse into `+N more` |
| Progress bar | First numeric status-bar / working-message / tool-output value (`CI build 42%`, `3/5 tests`), else async-job completion, else todo completion |

Live state changes update the card: prompt received, thinking, streaming, each tool start/result, tool errors, approvals, questions, plan reviews, retries, compaction, session switch/clear, goal/plan modes, background jobs, and session close.

The card is ended and dismissed immediately when the session closes (`session_shutdown`), with `dismissAfterSeconds: 0`. Switching, branching, or navigating to another session ends the previous card before starting the new one. A hard kill (`SIGKILL`) cannot run the close handler; the card then expires after eight hours.

If you dismiss the card on your iPhone, the first prompt of the next turn after a completed turn ends the old activity and starts a fresh one, so the card pops back open. Starts carry a notification alert; set `SIDETONE_REOPEN=0` to keep the old card and only update it.

## Status-bar mirroring

omp has no public "read the status line" API. The extension wraps the host's shared `ctx.ui.setStatus` and `ctx.ui.setWorkingMessage` while the session runs, so status text set by other extensions and commands (CI builds, review commands, indexers, custom monitors) appears in the Live Activity and drives its progress bar when it contains `42%` or `3/5`.

Statuses set before this extension's `session_start` are not replayed. Status bars drawn with `ctx.ui.setWidget` are not status-line text and are not mirrored.

Todos are read from the canonical `todo` entries on the session branch and from every successful `todo` tool result. The card shows `completed/total todos complete`, blocked count, and the active task.

The Activity API exposes one `status` line and one `detail` line, not an array. The extension keeps the concurrent statuses (`Working`, current tool, status-bar keys, todos, jobs, modes, context use) and packs the four highest-priority ones into `detail`, separated by ` · `. Additional statuses appear as `+N more`; `/sidetone status` prints the full packed line.

## Notifications

`SIDETONE_NOTIFY=important` (default) sends:

- a turn finished (the main "omp is done" alert, with duration, tool count, and the last assistant line)
- a tool failure
- an approval request
- the agent waiting for an answer (`ask` tool) or a plan review
- a model fallback
- retries exhausted, compaction failure, a disabled credential

Notifications are composed for display, not dumped raw. The banner/list uses a concise summary such as `Turn 3 complete · 1m 20s · 4 tools`; the detail view uses the assistant's last line or the error excerpt, then a footer like `omp-dooku · omp-sidetone`. ANSI/control bytes and stack frames are stripped, tool names are humanized (`Bash`, `Web search`, `Subagent`), and code fences are removed from previews.

`SIDETONE_NOTIFY=all` adds session start, recovery/success transitions, compaction, context clear, and todo reminders. `off` disables notifications while keeping the Live Activity. Tool-error notifications are throttled to one per 8 seconds; lifecycle (`all`) notices share a one-second guard, while important alerts are not coalesced client-side.

## Commands

| Command | Effect |
| --- | --- |
| `/sidetone` or `/sidetone status` | show webhook, modes, activity id, and current state |
| `/sidetone test` | send a real test notification |
| `/sidetone test-activity` | start a test Live Activity and report whether a capable iPhone accepted it |
| `/sidetone webhook <url>` | validate and save the webhook URL, then reconnect |
| `/sidetone notify important\|all\|off` | change notification level and persist it |
| `/sidetone detail full\|safe` | change detail level and persist it |
| `/sidetone off` / `/sidetone on` | pause/resume monitoring for this process; pausing ends the card |

## Configuration

Environment variables override `sidetone.json`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `SIDETONE_WEBHOOK_URL` | — | secret webhook URL; both APIs use it |
| `SIDETONE_NOTIFY` | `important` | `important`, `all`, `off` |
| `SIDETONE_DETAIL` | `full` | `full` sends commands, prompts, paths, assistant text, and errors; `safe` hides their content |
| `SIDETONE_PROJECT` | `omp` | Sidetone inbox project |
| `SIDETONE_TITLE` | `omp` | notification sender and card title prefix |
| `SIDETONE_MIN_UPDATE_MS` | `1500` | minimum gap between card updates (250–60000) |
| `SIDETONE_REOPEN` | `on` | reopen the card on the first prompt after a completed turn; `0`/`off` disables |
| `SIDETONE_DISABLED` | — | `1`/`true` turns the extension off |

The config file is written with mode `0600`; the webhook URL is a credential, so never commit it.

## Behavior notes

- **One Live Activity per device.** If another app's activity is active, Sidetone returns `409 ACTIVE_ACTIVITY_CONFLICT`; this extension does not displace it and notifications still work. If the blocking activity is this extension's own, it adopts the returned `activityId` and updates it.
- **Bounded chatter.** Card updates are coalesced and sent at most once per `SIDETONE_MIN_UPDATE_MS` (default 1.5 s); notifications have their own throttle. A 429 is retried with the server's `Retry-After`.
- **No remote approvals.** Approval, question, and plan-review events are surfaced as notifications and card states, but answers stay in omp.
- **Live Activity capability.** A working push notification does not prove Live Activities are registered. Sidetone needs an iPhone build that has registered a push-to-start token (iOS 17.2+ for push-to-start, and **Settings → Sidetone → Live Activities** enabled). If no device accepts the start, the API returns `accepted: 0`; the extension warns and keeps sending notifications. Open the updated Sidetone app once, then run `/sidetone test-activity`.
- **One monitor.** Only the main agent drives the card; subagent sessions do not start competing activities. Their work is visible through `task` calls, job status, and tool events in the main session.

## Development

```bash
bun install
bun test
bun run typecheck
SIDETONE_E2E=1 bun test test/e2e.test.ts
```

The end-to-end test starts a local mock webhook, runs `omp -p` with this package and a fixture that sets `CI build 42%` and `Tests 3/5` statuses, then asserts the Live Activity start, the combined status update, a clean turn notification, and the `Session closed` end request.
