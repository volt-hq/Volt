# Using Volt

This page collects day-to-day usage details that do not fit on the quickstart page.

## Interactive Mode

<p align="center"><img src="images/interactive-mode.png" alt="Volt runs node check.js, fixes how slug.js handles accented letters, and reruns the tests. All three pass." width="720"></p>
<p align="center"><em>Volt 0.9.2 fixing a failing test in a sample project. A scripted demo provider drives the session.</em></p>

The interface has four main areas:

- **Startup header** - shortcuts, loaded context files, prompt templates, skills, and extensions
- **Messages** - user messages, assistant responses, tool calls, tool results, notifications, errors, and extension UI
- **Editor** - where you type; border color indicates the current thinking level
- **Footer** - working directory, session name, token/cache usage, prompt-cache expiry, cost, context usage, current model, and active Fast mode

Consecutive tool calls and short thinking blocks appear together without blank rows. Successful reads, writes, edits, and file searches show counts instead of file contents, diffs, or listings. Warnings stay visible. Failed calls preview up to three rows of error output. Use Ctrl+O to expand or collapse tool details and Ctrl+T to hide or show thinking. In regular mode, these shortcuts also open `/transcript` if earlier rows are already in scrollback.

The editor can be replaced temporarily by built-in UI such as `/settings` or by an extension's dialogs and forms.

When the provider documents how long it retains the prompt cache, the footer counts down to expiry (`cache 4m`). `cache expired`, or `cache cold` after a model switch, means your next message resends the whole conversation without cache hits, which costs more tokens than usual. Providers that publish no retention window show no countdown. Where the provider supports it, Volt keeps the cache warm while work runs and for 15 minutes after it finishes, shown as `cache warm 12m` (see [prompt-cache keepalive](settings.md#prompt-cache)). After a response has sat idle for a minute, the transcript records how long the work took and when it finished, for example `Worked for 3m 12s · done 3:42 PM`.

### Editor Features

| Feature | How |
|---------|-----|
| File reference | Type `@` to fuzzy-search project files |
| Path completion | Press Tab to complete paths |
| Multi-line input | Shift+Enter, or Ctrl+Enter on Windows Terminal |
| Images | Paste with Ctrl+V, Alt+V on Windows, or drag into the terminal |
| Shell command | `!command` runs and sends output to the model |
| Hidden shell command | `!!command` runs without sending output to the model |
| External editor | Ctrl+G opens `$VISUAL` or `$EDITOR` |

For the external editor, `VISUAL` comes before `EDITOR`. Arguments follow the program, as in `code --wait`, which keeps Volt waiting until you close the file. On Windows, put a path with spaces in double quotes, as in `"C:\Program Files\Notepad++\notepad++.exe" -multiInst`. On macOS and Linux the value is split at spaces and quotes have no meaning, so an editor whose path has spaces needs a link or a wrapper script at a path without them.

See [Keybindings](keybindings.md) for all shortcuts and customization.

## Slash Commands

Type `/` in the editor to open command completion. Extensions can register custom commands, skills are available as `/skill:name`, and prompt templates expand via `/templatename`.

| Command | Description |
|---------|-------------|
| `/login`, `/logout` | Manage OAuth or API-key credentials |
| `/model` | Switch models |
| `/fast [on\|off]` | Toggle Fast mode or set it on or off, and remember the choice for new sessions |
| `/profile` | Show, switch, or create the active settings profile |
| `/scoped-models` | Enable/disable models for Ctrl+P cycling |
| `/settings` | Thinking level, theme, message delivery, transport |
| `/resume` | Pick from previous sessions |
| `/clear` | Start a new session |
| `/name <name>` | Set session display name |
| `/session` | Show session store, ID, messages, tokens, and cost |
| `/usage` | Show remaining subscription quota and local reset times |
| `/goal [objective]` | Work on an objective until it is met, or resume the last goal (see [Goals](#goals)) |
| `/work` | Inspect work (background jobs, subagents, reviews, host actions, extension work): output, cancel, open, or resume |
| `/tree` | Jump to any point in the session and continue from there |
| `/fork` | Create a new session from a previous user message |
| `/clone` | Duplicate the current active branch into a new session |
| `/compact [prompt]` | Manually compact context, optionally with custom instructions |
| `/discard-stuck` | Discard a message Volt stopped while sending (it may or may not have reached the model), so later messages can run |
| `/review [target] [options]` | Snapshot and independently verify uncommitted, branch (with or without uncommitted changes), PR, or commit changes |
| `/copy` | Copy last assistant message to clipboard |
| `/export [file]` | Export session to HTML |
| `/share` | Upload as private GitHub gist with shareable HTML link |
| `/reload` | Reload keybindings, extensions, skills, prompts, and context files |
| `/extensions` | Show extensions, enable or disable them, and edit their settings |
| `/store` | Search, inspect, install, remove, and update store packages |
| `/hotkeys` | Show all keyboard shortcuts |
| `/transcript` | Open the transcript in a scrollable, searchable viewer on the alternate screen (regular mode) |
| `/redraw` | Redraw the screen and, in regular mode, the transcript in terminal scrollback |
| `/remote` | Manage the daemon: status, conversation workers, pairing, devices, workspaces, and phone tool policy |
| `/changelog` | Display version history |
| `/quit` | Quit volt |

`/usage` fetches quota status on demand for stored Anthropic Claude and OpenAI ChatGPT/Codex subscription logins. API keys are not queried. The active eligible provider is shown first, provider failures are reported independently, and results are cached briefly without background polling. Headless and paired Iroh clients can request the same normalized data with `get_subscription_usage`; remote access requires `host.manage.v1` and excludes credentials, account identity, and raw provider payloads.

Fast mode requests priority processing on supported OpenAI and OpenAI Codex models and may cost more. You can use `/fast` while the agent runs. It takes effect on the next model request, even within the same turn, without interrupting the current response or changing the thinking level. The footer shows `fast` while it is on.

Volt saves your choice in global settings or the active global profile. New sessions on supported models use that default. Resuming a session or switching branches restores that branch’s own setting. Review workflows inherit the current Fast setting for review inference and carry it into the fresh findings session. A subagent starts with the Fast setting of the conversation that started it, not the saved default.

## Message Queue

You can submit messages while the agent is still working:

- **Enter** queues a steering message, delivered after the current assistant turn finishes executing its tool calls.
- **Alt+Enter** queues a follow-up message, delivered after the agent finishes all work.
- **Escape** aborts and restores queued messages to the editor.
- **Alt+Up** retrieves the messages shown as `Steering:` and `Follow-up:` back to the editor. Notices of finished work and messages extensions sent to the model stay queued.

On Windows Terminal, Alt+Enter is fullscreen by default. Remap it as described in [Terminal setup](terminal-setup.md) if you want volt to receive the shortcut.

Configure delivery in [Settings](settings.md) with `steeringMode` and `followUpMode`.

## Goals

`/goal <objective>` has the agent work on an objective without you, turn after turn, until it is met:

```text
/goal Complete the CSV export, with tests and docs
```

An objective has at most 8,000 characters. The agent lists the outcomes that must hold for it to be met, works through them, and records what shows that each one holds. It decides instead of asking, and records those decisions as assumptions. Whenever a turn ends and the goal is still active, Volt starts the next one.

A goal runs in Build mode, and starting one in Plan mode switches to it. `/goal` is refused while a run is going, without a model, while a goal is active, and while a plan is not finished or discarded. A refused objective goes back into the editor unless you have already started typing something else.

If a draft blocks your goal, leave the restored command in the editor. Press Alt+P (`app.plan.togglePane`) and choose **Discard Draft**. Check the title and revision, then choose **Discard Draft** again to confirm, or **Keep draft** (the default) or Escape to cancel. After discarding, press Enter in the editor to start the goal in the same conversation.

You can also open the plan with `/plan-details` or go straight to confirmation with `/plan-close`. A ready plan needs **Change Plan** first; for an active plan, use `/plan` to return it to draft. Wait for any running turn to finish. Discarding preserves the current mode and history. Neither `/build` nor `/goal` discards a draft.

- **Steer**: messages you send go to the running turn, or run between two turns. They do not stop the goal.
- **Stop**: Escape stops the goal, also while it waits between two turns. A `!` command that runs between them is cancelled first. `/clear` stops the goal too, before it starts the new session.
- **Resume**: `/goal` without an objective resumes the last goal that is stopped or incomplete, with its outcomes.
- **Drop**: `/plan`, `/build`, and Shift+Tab drop the goal.

A goal has no time or spending limit. It ends in one of these ways:

- **Complete**: every outcome holds, and a separate read-only check of the current state found no gaps.
- **Incomplete**: some outcomes could not be finished, three of those checks found gaps, or 5 turns in a row made no progress. A turn makes progress when it changes the goal or you say something in it.
- **Stopped**: you stopped it, or moved to a branch in `/tree` that had left it active.

The editor's top border shows how the goal stands:

| Label | The goal |
|-------|----------|
| `GOAL · 2/5` | Works on a turn. Two of its five outcomes are done; there is no count while it has no outcomes |
| `GOAL · 2/5 · waiting · Escape stop` | Is active between two turns. The label names your key for `app.interrupt` |
| `GOAL · 2/5 · stopped · /goal resumes` | Is stopped, or `incomplete` |

While you type during a turn, the border shows the keys for steering instead.

The transcript has a card for the start, a resume, and an end the host decides, and one for each change the agent makes to the goal. Collapsed, a card shows the objective, how the goal ended, or the outcomes that changed. Ctrl+O (`app.tools.expand`) also shows the whole objective, every outcome with its evidence or reason, and the assumptions. When the agent finishes the goal, the card says what the final check used, for example `Final check · 12.3k tokens · $0.0421`. A card of a very large goal counts the outcomes and assumptions it has no room for.

With [`terminal.turnDoneAlert`](settings.md#terminal--images) on, a goal alerts once: when it is complete or incomplete and its last turn has ended. Its other turns do not alert, and neither does a goal you stop or drop. The terminal's program status stays `working` until then. A paired phone that started or resumed the goal gets one notification at that point. Other devices get none, and prompts sent while the goal is active do not notify.

A turn that fails after its [retries](settings.md#retry) does not end the goal. The next one follows after 1 minute, and after 2, 4, 8, and then 15 minutes each for further failures in a row. A turn that does not fail ends the waiting. Rate limits, a used-up quota, timeouts, and a provider that is overloaded, broken, or out of reach do not count as turns without progress, so a goal waits them out however long they last. Any other failure counts, and the reason the goal ends with names the last one.

While background jobs run, a goal waits up to 5 minutes before its next turn. A job that finishes starts a turn right away, as it does without a goal.

An active goal keeps its conversation open in the [background daemon](daemon.md#retention-and-background), also between two turns. Quitting Volt asks whether to **Stop goal and quit** (the default) or **Leave running in background**. `/resume` and the other commands that switch sessions leave it running. A `--no-session` conversation, `volt --mode rpc`, and SDK hosts refuse to switch sessions until the goal is stopped.

While a goal is active in the daemon, Volt keeps the computer awake for it, and lets go when the goal ends or stops. This is separate from [`volt daemon keep-awake`](daemon.md#retention-and-background).

When a conversation with an active goal closes, for example because the daemon restarts or its worker crashes, the goal goes on once you open the conversation again. Messages that were still queued run first, and a message that got stuck holds the goal back until you run `/discard-stuck`. Volt tells the agent to check the current state before it repeats anything. A goal you stopped stays stopped, and in a copy of the conversation (`/fork`, `/clone`, or an import) the goal is stopped. `volt -p` and `--mode json` leave an active goal as it is, and run only the prompt you give them.

With `--no-session`, a goal you leave running goes on until it ends. Once its terminal is gone, nobody can see or stop such a goal from Volt. `volt daemon status` lists its worker with the pid. On macOS and Linux, `kill <pid>` ends that conversation only: a turn that runs may finish first, for up to 60 seconds, and other conversations go on. What the goal reports is lost with the conversation. For a goal that is to run unattended, start Volt without `--no-session`.

Nobody watches a goal's turns. They have the usual Build tools except `request_user_input` and `present`. Volt tells the model not to publish, deploy, force-push, or delete data unless you asked for it. That is an instruction to the model, not a sandbox: limit the tools or use a [container](containerization.md) when a goal must not be able to do something.

## Background Jobs

Native `bash` and `subagent` spawning calls accept `background: true`. Volt returns a job ID so the model can continue independent work instead of waiting for the entire tool call. Ordinary calls still wait for completion. This is separate from parallel tool batches, which wait for all calls before the model continues.

```json
{ "command": "./run-checks.sh", "background": true, "description": "Run the repository checks" }
```

The `description` is a short label for the job. Job lists, the work status, `jobs` cards, and completion notices show it instead of the raw command or task. Without one, the job is labeled by its command or task.

`bash` requires `description` on every call, not only background ones, unless the `requireBashDescription` [setting](settings.md#shell) is `false`; then it is optional. In the terminal, a foreground call shows the command while it runs and if it fails. After success, the collapsed row shows the description (or the command if there's no description), the outcome, and the duration for calls lasting at least a second. Press Ctrl+O to see the command and retained output. For `subagent`, `description` is optional and applies only to background calls.

A foreground `bash` command that produces no output for its silence timeout (`stallTimeout`, 300 seconds by default) is not killed while `jobs` is active. It keeps running as a background job, and the call returns only the handoff status and job ID, without partial output or its details. Use `jobs wait` to collect the final output after the original tool's result hooks have run. A moved command is not killed for further silence, but its wall-clock `timeout` still applies. Without `jobs`, or while the conversation already runs 8 jobs, the command is killed as hung.

A command started with `background: true` is not killed for silence either, so it can send its output to a file or through a filter such as `tail`. Its wall-clock `timeout`, a cancellation, or the end of the session stops it; `stallTimeout` has no effect on it.

Subagent confirmation is unchanged. The first spawning call returns the registry preflight directly without starting a job. Repeat the exact request with its `confirm` token and `background: true` to start a background single, parallel, or chain job. Child concurrency, budget, tool-policy, and duplicate-request safeguards still apply. Background mode does not apply to registry list/follow/resume operations.

The `jobs` tool controls the conversation's background jobs:

```json
{ "action": "list" }
{ "action": "read", "id": "<job id>" }
{ "action": "wait", "ids": ["<job id>", "<job id>"], "mode": "any" }
{ "action": "cancel", "id": "<job id>" }
```

- `read` returns the latest output without consuming it. For a running job, this is live output before the original tool's result hooks run at completion. Output is capped at the last 50 KB or 2000 lines; repeated reads may contain the same text.
- `wait` takes 1–64 unique job `ids` and waits for terminal events without a default deadline. `mode: "any"` (the default) returns when at least one selected job is terminal; `"all"` waits for every selected job. Already-terminal jobs return immediately. An optional integer `timeoutMs` from 0 to 300000 supplies an explicit deadline; it never cancels the jobs. Use `id` only for `read` and `cancel`.
- `cancel` requests cancellation. Status remains `cancelling` until the worker settles, then becomes `cancelled`. A cancellation request is not proof that a process has already stopped.
- Terminal statuses are `completed`, `failed`, `cancelled`, and `interrupted`. Read the result before relying on the work or reporting success.
- A conversation runs at most 8 jobs at once; `list` shows the newest 64. Bash wall-clock timeouts apply to background jobs; silence does not end them.

After completing useful independent work, call `wait` once rather than polling or issuing shell `sleep` commands. The parent makes no model requests while the tool call waits. Worker output can update the UI without ending the wait. User steering interrupts the wait but leaves jobs running; completion notices of other jobs do not, and follow-up messages remain queued. Ordinary tool-batch boundaries still apply when sibling foreground tools are executing.

A wait returns `terminal`, `steered`, or `timeout` with terminal results and metadata-only pending statuses. Failed, cancelled, and interrupted workers are terminal, not successful work. Simultaneously available results are returned together. Combined result text is capped at 50 KiB/2000 lines, including metadata, with output capacity shared across returned terminal jobs; use `read` for a specific job's full kept output.

Both the originating tool and `jobs` must be active. Explicit tool allowlists must include `jobs`; removing either grant cancels the affected running jobs. Plan mode does not expose jobs. Running jobs block Plan entry, `/reload`, and `/tree` navigation until they finish or are aborted. Compaction preserves running jobs and their IDs.

Jobs are work items of the conversation: each job's start and result are recorded in its log. A finished job's output stays readable by ID, also after a restart or tree navigation. Session abort cancels running jobs even when the model is idle; Escape uses this path when no foreground Bash command has interrupt priority. A job still running when the runtime stops ends `interrupted`, whether the runtime closed or the conversation is opened again after it ended without closing. An interrupted job keeps none of the lines it printed: its output says that it was not kept, or is empty when the runtime ended without closing. A client disconnect is detach, not cancellation: quitting the TUI or a phone losing its connection leaves the conversation running in its worker. Running jobs keep the conversation open with no client attached; its retention period starts after work settles (see [Sessions](sessions.md#when-a-conversation-closes)). Switching sessions (`/clear`, `/resume`, `/fork`, `/clone`, `/import`) while work runs leaves the work running in the session's worker; `/clear` stops a running turn or an active goal first, which also cancels the background jobs running then (see [Work and Switching Sessions](sessions.md#work-and-switching-sessions)). Use tmux for independent long-lived terminals.

Launching background work authorizes Volt to handle its outcome without another user message. A completed or failed job queues a notice that resumes an idle conversation; when the conversation is busy, the notice enters its next request. A notice names the job and its outcome, never its output. A job that finishes while a `jobs wait` watches it queues no notice, since the wait returns its result, and reading a finished job withdraws a notice still waiting for delivery. Taking queued messages back with Alt+Up leaves a waiting notice queued. Cancelled and interrupted jobs never notify. A turn that ends on a forced final response, a policy stop, or a tool stop also fences the notices of the jobs it started, and Session Stop cancels running jobs. Job output is untrusted data. Volt must read the result before relying on it, and outcome handling remains within the original task and the user's latest instructions.

In the TUI, the main background-job card shows the command or task, worker status, job duration, and the latest three non-empty output lines. Waiting calls identify the target job instead of showing a generic tool timer. Returned `jobs` reads and cancellation results collapse to one line with the action, worker status, truncation warning when needed, and expansion shortcut. Wait results show terminal-state counts and pending counts, omit the redundant `terminal` reason, and show `any`/`all` only for multiple selected jobs. Timeout and steering reasons remain visible. Ctrl+O expands captured commands or tasks, full job IDs, and returned output, with one `/work` hint per inspection. A result an extension hook changed is shown as its literal text. These post-hook results remain fixed; launch cards, pending waits, and the `/work` inspector remain live. Running jobs captured in a result show their state "at capture" without an advancing timer; a launch card whose job finished shows the recorded outcome, also after a restart. Output previews are literal worker output, not inferred test progress. The original launch card also preserves the full submitted command or task. Completion notices appear in the transcript as the model receives them.

Background support applies only to native tools in `AgentSession`. Extension and SDK execution overrides are not automatically detached. Final native results pass through `tool_result` hooks once at completion; the initial job acknowledgement is not a completed native result. The output of a cancelled job is kept and passes the hooks once too, with `ctx.signal` already aborted. Live output is available before those completion hooks run. Hooks for `jobs` can inspect or transform reads of that output.

## Work

Jobs, subagents, reviews, host actions (such as a language server install you approve), and extension work are the conversation's work items. In regular mode, a list in the footer shows the open ones, independently of model activity. Work that one tool call started shares a row, such as a parallel call's children; a row shows its state and elapsed time (of its most active item: running before cancelling, awaiting approval, and suspended), kind, title, and newest progress (a job's last output line, or the tool a subagent runs: a shell command by its description, or by the command when it has none), and `+N` for the other items of a call with more than two open. A background subagent is one `subagent` row under the short description its job was given. A parallel or chained background call is one `subagent` row too, where `+N` counts the open subagents after the first, not the job. Other background jobs show as `job`. One row shows on one line. Several show a line of counts by state, then up to three rows; past three, the last line says how many more there are. Terminals shorter than 20 rows show only the counts. The configured inspector shortcut stays at the right of the first line, with `/work` as the fallback when unbound. When no work is open, the list disappears. Work that delivers no notice to the model and that no tool call waits on says how it ended in a status line. Notices of finished work waiting for the next turn show above the editor until the turn takes them; an extension's own notice text renders as Markdown.

In fullscreen mode, the editor's top border shows the live subagent count, for example `⠋ 3 agents ▴`. Click the count or press Alt+A to open a list above it without moving the conversation. Scroll with the wheel and click a row to read its transcript, or use Up, Down, Page Up, Page Down and Enter. Escape, Alt+A or a click outside closes the list. When the editor is hidden or its border has no room, look for the count on the work tab row.

Each subagent leaves the list as soon as it finishes, fails, is cancelled or is interrupted. The count and list disappear when none are left. A transcript you're reading stays open until you leave it or the item drops out of the work history. Use `/work` to revisit recent runs.

Jobs, reviews and other work have clickable tabs above the editor, oldest first, with state, kind, title and elapsed time. A tab awaiting approval uses the warning color. On a narrow terminal, click `+N` to open `/work` for the remaining tabs. Alt+J cycles through `Main`, live subagents and other open work in start order.

A work tab shows a subagent's transcript or the newest output of other work. The row above it says how the work stands and whether the view follows the latest text; scrolling up holds the lines in view, and End follows again. A tab is read-only: a one-line bar takes the editor's place, names the keys of the tab, and ignores what else you type. `f` holds the view while new text comes in, and a second `f` follows the latest text again. `d` opens the work's details in the `/work` inspector, and closing that returns to the tab. `c` asks in the bar whether to cancel the work: Enter cancels it; Escape, or anything else you type, keeps it. For a single background subagent it cancels the job with it, and of several subagents in one call only the one shown. The bar names `c` only while there is something to cancel. Escape, Ctrl+C, or a click on `Main` brings back the conversation where you left it and the editor with your draft; neither key stops a run from a tab. The main conversation goes on meanwhile, and its working line and queued messages stay visible. A question or an approval shows at once, and leads back to `Main`. A plan that becomes ready does the same once the run has ended, while the editor holds no draft.

Open `/work` or press Alt+Shift+J to inspect work without starting inference; Alt+J opens it too in regular mode, or when there is no work to cycle through. The list shows open work first (running, cancelling, awaiting approval, and suspended since a restart), then the conversation's newest 64 finished items. A background subagent is one `subagent` row under its job's short description, during the run and after it. A background call that started several subagents, in parallel or as a chain, has one row per subagent and the job's row, which cancels or reads the whole batch. Enter shows an item's details: its progress, kind detail (such as a review's accounting so far), result summary or error, and the newest part of its output, which follows new output until you scroll; End resumes following. In the details, Enter opens the conversation the work runs in or produced: a subagent's conversation opens read-only, also after it ended or a restart suspended it, and a finished review opens a session seeded with its findings. Ctrl+K cancels the selected item after confirmation; on the row of a single background subagent it cancels the job and the subagent with it, and the row says running until the subagent has stopped. Ctrl+R resumes suspended work, and Escape goes back or closes the inspector without stopping work. When a subagent that the agent had started and you resumed completes or fails, the agent learns of it with your next message and can then read its result. Until then, `Notice for the next turn: ...` stands above the editor, and no turn starts by itself. Each action shows only when the item's kind allows it. These shortcuts are configurable; see [Keybindings](keybindings.md#work).

Job output uses the latest-50-KB/2000-line retention limit, with a visible notice when older output was dropped. Task labels use a 200-character bound; the full submitted command remains in the original launch card.

## Sessions

Sessions of every working directory are saved automatically in one `sessions.sqlite` database in `~/.volt/agent/sessions/`. A custom session directory contains its own authoritative database. The current folder in `volt -c`, `volt -r`, and `/resume` is exactly the directory Volt runs in. Live sessions are addressed by stable IDs. Listing, exact-ID resolution, continuation candidate selection, and RPC discovery use materialized SQLite summaries without reading transcript payloads. Deep search scans extracted searchable text one session at a time, so its cost still grows with searchable history and query complexity.

```bash
volt -c                  # Continue the most recent session of this directory
volt -r                  # Browse and select a session
volt --no-session        # Ephemeral mode; do not save
volt --name "my task"    # Set session display name at startup
volt --session <id|path> # Resume by partial ID, or import a JSONL snapshot by path
volt --fork <id|path>    # Fork by partial ID, or import a JSONL snapshot as a new session
```

Volt looks up a partial ID among this directory's sessions first, and only when none of them fits, among all sessions of the store. When exactly one session of this directory fits, Volt opens it, even if sessions of other directories fit too. When several fit, Volt opens none of them: it lists up to ten, newest first, each with its whole ID and its name or first message, and exits with code 1. Give more of the ID, or choose the session with `volt -r`.

A path argument is always a one-time JSONL snapshot import; Volt never uses that file as live storage. Imports require the current `snapshotVersion: 1` format.

Useful session commands:

- `/session` shows the current store directory and session ID.
- `/tree` navigates the current session tree and can summarize abandoned branches.
- `/fork` creates a new session from an earlier user message.
- `/clone` duplicates the current active branch into a new session.
- `/compact` summarizes older messages to free context.

Interactive conversations run in the background daemon's conversation workers, not in the terminal ([Where Conversations Run](sessions.md#where-conversations-run)). Quitting while a turn runs asks whether to **Stop turn and quit** (the default) or **Leave running in background**, and asks the same about an active [goal](#goals); other running work keeps running without asking, and `volt -c` or `/resume` attaches again, also to a turn still running. Several terminals and paired phones can show the same conversation at once: an extension's dialog goes to each of them, and the first answer counts.

See [Sessions](sessions.md) and [Compaction](compaction.md) for details.

## Code Review

`/review` opens the Review screen, and `/review <target>` starts a review and opens the screen on it. A review runs as work of the conversation: the screen shows its progress, stages, and cost as it captures the selected change as an exact Git snapshot, then runs candidate discovery and independent verification in separate isolated contexts. Every engine runs this way. Press Ctrl+K on the screen to cancel the review at any time, also while it captures the snapshot or the pull request's GitHub context; Volt asks first. Close the screen (Escape) and keep working: the footer's work list, or the review's tab in fullscreen mode, follows the review, up to three reviews run at once, and a status line says how each ended. A review that completes does not move you to another conversation: the screen shows its result, and its findings open from there or from the review's item in `/work`. A paired Volt app that can open the conversation (see [Remote Access over Iroh](#remote-access-over-iroh-preview)) sees the same running review and can cancel it, inspect its progress, list its changed files once they are captured, and act on the durable result. Host-owned paged tools read only that snapshot. For PR runs with newly accepted findings, a third context-blind pass uses the verifier model to render code-derived finding prose from host-validated anchors; it receives immutable repository tools but no GitHub context or private discovery/verifier prose. Runs without new findings or unresolved code concerns skip presentation. Optional auxiliary tools selected with `/review tools` run in a disposable checkout for analysis only; mutable workspace `read`/`video_read`/`grep`/`find`/`ls`/edit tools are never used by a review. The screen offers `Current PR` with its number when the current branch has one unambiguous pull request. In a conversation the [background daemon](daemon.md#change-and-pull-request-association) hosts, that is the pull request the daemon already linked the conversation to, while the conversation is on its branch and the PR is in the repository a numbered review would use; otherwise Volt makes a short best-effort code-host lookup, which the screen does not wait for, and a lookup failure leaves the list without that target. Explicit review targets and RPC actions never perform or inherit this lookup.

Volt refuses a review before it starts for what it can tell without capturing the change: an unknown engine, option, tool, or earlier run, an engine that does not review the target, an untrusted project where the review needs trust, no available model, or three reviews already running. What only the capture shows, such as no changes to review, an unknown commit, or a base branch that cannot be fetched, ends the review as failed instead, with the reason on the Review screen, in `/work`, and in a status line. A review that fails or is cancelled during the capture leaves no run record.

```
/review                                      # the Review screen: start a review, follow one, fix its findings
/review uncommitted                          # staged, unstaged, deleted, and nonignored untracked files
/review branch [base]                        # captured HEAD vs a refreshed upstream merge base
/review branch-uncommitted [base]            # the same, plus staged, unstaged, and untracked changes
/review pr [number]                          # fetched PR base/head OIDs (GitHub via gh, or Azure DevOps)
/review commit <sha>                         # commit vs first parent, or empty tree for a root commit
/review branch main --focus "authorization" # add a focused question
/review uncommitted --scope "src/**,test/**" # restrict changed paths
/review branch main --effort high --full     # low|standard|high; incremental|full
/review uncommitted --include-optional=false # leave out P3 suggestions (included by default)
/review tools                                # choose the auxiliary tools reviews may use
/review branch main --engine swarm --workers 10 # review on an extension's engine, with its own options
```

`/review tools` opens `/settings` on the **Auxiliary tools** checklist of its Review category. The checklist offers the tools a review can use: `bash`, others of Volt's own that work in a review, and extension tools, including an extension's version of a built-in tool. It does not offer the workspace file tools (`read`, `video_read`, `grep`, `find`, `ls`, `edit`, `write`) or MCP, subagent, and SDK tools. A saved name the conversation does not offer stays in the checklist until you uncheck it. When a saved name is not one a review can use, `/review` names it in a warning and starts without it.

With auxiliary tools such as `bash` (`/review tools`), a review runs its checks and tests in disposable checkouts of the reviewed head, never in your working tree. A fresh checkout has no dependencies or build output; the `reviewSetup` setting (**Checkout setup** in `/settings` › Review sets its command) names a shell command Volt runs in each one first, with your shell and permissions:

```json
{ "reviewTools": ["bash"], "reviewSetup": { "command": "npm ci --ignore-scripts", "timeoutMs": 600000 } }
```

A setup that fails or runs past `timeoutMs` (ten minutes by default, an hour at most) fails the built-in review with its output. In a trusted project, `.volt/settings.json` can set both for everyone who works on it.

A checkout needs every file name of the reviewed head on disk. When your system cannot hold one (a name that is too long, one that is not UTF-8 on macOS or Windows, or on Windows a name such as `aux.c` or two names that differ only in case), the built-in review goes on without the auxiliary tools and the setup command, and its residual risk gives the reason and the file. A review on an engine that needs a checkout fails with the same reason; run the built-in review instead.

With no arguments, `/review` opens the screen on **New review**, a list of what you can review: the branch against its base, the branch with its uncommitted changes, the uncommitted changes, the current branch's pull request, a pull request by number, or a commit. This conversation's reviews are listed below the targets. The other pane shows the highlighted target: its parameter (the base branch, the pull request number, or the commit), one form for the options (focus, scope, effort, optional findings, and scope mode), what the review takes from the review settings (its models, auxiliary tools, and checkout setup), and the command you could type for the same review. At 100 columns and wider, Enter on a target starts its review with the values shown, and Tab moves to its parameter and form. Narrower, the list shows alone: Enter opens the target, and **Start review** at the end of the form starts the review. Enter on the parameter opens a picker. It lists the branches or the recent commits the host offers for what you have typed, and takes a name the host does not list as typed; a pull request's number is typed. The base starts as `auto-detected` (the host uses the repository's default branch), a pull request without a number is the current branch's, and a commit must be chosen before its review starts. When the review starts, the screen selects it and Volt shows its command in the conversation, such as `Equivalent command: /review branch main --effort high`. The form opens with the effort, optional findings, and scope mode you last started a review with from it, and an engine's own options likewise for each engine (the `reviewLastOptions` setting); focus and scope start empty, since they follow the target. The models are not in the form: they are review settings (below). Arguments skip the form: the review starts at once, and `/review commit` needs its commit. A flag is `--name value` or `--name=value`, a boolean is a bare flag (or `--name=false`), and `--scope` may repeat. The slash menu completes the target word, the base branches and recent commits the host offers, the flags not yet used, and the values of `--effort`. The words and flags are the ones the host declares for its review command ([RPC mode](rpc.md#built-in-intents)), so the menu and the form stay in step with it.

Select a review in the list to follow it. A running review shows what it is doing, the stages of the built-in review (Snapshot, Discovery, Verification, Report), its requests, tokens, and estimated cost, and the changed files once they are captured; `o` shows the review's output in place of the files, and `o` again the files. A review that failed or was cancelled says so, with the error when there is one. A complete review shows its result: how many findings block (open or accepted, P0 to P2) and how many are optional, the findings by priority, what the review covered, and what it used. Enter opens its findings. Their list has each finding with its priority and status, then the coverage and the usage, and the other pane has the highlighted finding's location, explanation, trigger, impact, and evidence. Space selects a finding, and Enter opens a new conversation on the selected findings, or on the highlighted one when none is selected, to fix them (50 at most). `d` dismisses the highlighted finding after asking why it needs no fix, and restores a dismissed one. `r` reviews the same target again, incrementally. It is offered for reviews of the built-in pipeline only, the host asks you to confirm it, and the rerun does not use the auxiliary tools. Escape goes back a step, then closes the screen. `s` opens `/settings` on its Review category, and Escape there returns to the screen. The letters act while a list has the focus, not while you type in the form, and each can be changed ([Keybindings](keybindings.md#review)).

`--engine <name>` runs the review on an engine an extension registered instead of the built-in pipeline (`standard`, the default). Type `--engine ` in the slash menu to see the engines, with what each costs; once the line names one, its own options are flags too (`--workers 10`, shown in the usage line and completed like the review's), and an unknown engine is refused with the names that exist. An engine reviews a pull request's code, not its linked issues or discussion. It runs as `review` work like any review, opens the same findings conversation, and its runs are recorded under its name: a rerun of one is refused, and the built-in review's incremental scope never builds on it. The auxiliary tools of `/review tools`, and the `reviewSetup` below, apply to every engine. See [Extensions](extensions.md#voltregisterreviewenginename-engine) to write an engine.

When an extension offers an engine for the target, the form starts with an **Engine** field: Left and Right step between the standard review and the engines, and the field shows the chosen engine's description and what it costs. The engine's own options follow the review's in the form. An option the engine marks as a model lists your models (type on the field to search its list; Left and Right step through the matches), with `Default` to leave it unset unless the engine requires it or has a default of its own. The command the screen shows names the engine and the options you changed. With no engine offered for the target, there is no Engine field. The `reviewEngine` setting (**Default engine** in `/settings` › Review, or `"reviewEngine": "swarm"` in `settings.json`) makes an engine the default: the form starts on it, and a command line that does not name an engine runs on it, with its flags completed, after a status line that says so and gives its cost. `--engine standard` runs the built-in review once. A setting that names an engine no extension offers is reported, and the review runs on the standard engine. See [Settings](settings.md).

For branch targets, Volt captures local `HEAD` first. `branch-uncommitted` compares the same merge base with the workspace itself, so a branch with uncommitted edits is reviewed as one change; it captures the workspace the way `uncommitted` does and leaves your index and files untouched. A plain branch such as `main` resolves through its configured upstream, then a matching `origin/main` or sole matching remote branch, and fetches that remote source ref into an isolated snapshot using the host's Git credentials and network. Short remote targets such as `origin/main` are refreshed the same way. The fetch does not move the working tree, local branches, remote-tracking refs, or the workspace's `FETCH_HEAD`; a failed refresh stops the review instead of falling back to stale state. When the remote no longer has the branch, or you give a name such as `origin/main` that is left over from a remote that is no longer configured, the review stops and names the full ref of this checkout's copy, if there is one. Use an explicit full ref such as `refs/heads/main` or `refs/remotes/origin/main` to intentionally review against local or cached state. Durable branch reruns recapture that resolved source: remote-backed targets refresh the same remote branch again, while explicit full refs remain local or cached.

With `/review pr` or an empty PR number in the app, Volt resolves the current branch's configured remote tracking branch, including when its name differs from the local branch. It searches that remote's GitHub repository explicitly, prefers one open PR over historical matches, and otherwise accepts only one historical match. Missing tracking, unsupported or ambiguous remotes, no matching PR, and multiple matching PRs stop with recovery guidance rather than guessing. Configure the intended upstream on the host or supply a PR number. Explicitly numbered reviews use the current branch's configured remote; without a remote tracking configuration (including detached HEAD), they use `origin`, or the sole remote if there is no `origin`. Unsupported, missing, or ambiguous repository URLs stop the review rather than falling back to GitHub CLI's fork-parent/default selection. Numbered reviews do not require the PR to match the current branch. Metadata and subsequent context reads stay pinned to the selected PR and GitHub host. Volt queries authoritative PR metadata through `gh api graphql`, so it does not require `baseRefOid` support in `gh pr view --json`. Failed or invalid metadata stops the review rather than substituting local branch tips. Snapshot fetching uses that same selected remote and its validated fetch URL, preserving the host's Git transport settings rather than assuming `origin`.

For PR targets, Volt uses the host's `gh` credentials and network to capture the authoritative closing/manual-linked issues, PR issue comments, submitted review summaries, inline review threads and replies, and linked-issue comments. It does not infer links from arbitrary text or follow relationships recursively. GitHub text is capped at 32 KiB per field, capture is capped at 20 linked issues and 200 total discussion entries, and the rendered context is capped at 256 KiB. Truncation, limits, malformed responses, and ancillary API failures are recorded as capture limitations. PR identity or fetch failures are fatal before inference, and Volt rechecks the exact head OID after context capture; if it moved, retry the review.

Azure DevOps Services pull requests are reviewed the same way, through the Azure DevOps REST API instead of a CLI. Volt recognizes `https://dev.azure.com/{org}/{project}/_git/{repo}` remotes (including the `{org}@dev.azure.com` clone form), `https://{org}.visualstudio.com/...` remotes, and `ssh.dev.azure.com:v3/...` SSH remotes. It authenticates with a personal access token from `VOLT_ADO_PAT` or `AZURE_DEVOPS_EXT_PAT` that can read code and work items, or otherwise with the account signed in to the Azure CLI (`az login`). When an organization does not accept the token, for example because it expired or was created for another organization, Volt uses the Azure CLI account for that organization until Volt restarts; when the token only lacks permission for a request, the Azure CLI account sends that request. It captures linked work items and their comments as linked issues, comment threads as discussion (system threads such as votes and pushes are left out), PR statuses and enabled branch policy evaluations as checks, and the merge status as mergeability, within the same limits. Azure Repos publishes no PR head ref, so the snapshot fetches the source branch and requires it to be at the PR's last merge source commit: if the branch moved, retry the review; a PR whose source branch was deleted cannot be reviewed. Publishing a review posts each inline finding as its own comment thread, placed on its lines in the PR iteration that was reviewed, and then one thread with the summary; a personal access token needs the Code (Read & write) scope for it. A paired phone lists the repository's active pull requests with the same credentials (each with its branch policies as checks, where its reviewers' votes stand, and whether Azure DevOps would complete it), starts a review of one in an isolated worktree, and, with merge access, completes one: with a merge type the target branch's policy allows, only when every required policy is met, never bypassing a policy, keeping the source branch and leaving linked work items as they are. Completing also needs the Code (Read & write) scope. Pull requests from forks are not listed, reviewed in a worktree, or completed, and work items are not listed. Azure DevOps has no single review to post at once, so a failure partway can leave part of the review on the PR. Publishing again posts only the threads that are missing, and publishing a review that is already posted in full posts nothing. Pull requests from forks and daemon review worktrees are not supported yet.

Both context-aware analysis passes must page the same host-captured context to completion. GitHub-authored text is untrusted evidence: it can establish intent or prior discussion, but cannot change review policy, direct tools, or support a retained finding without independently verified changed-code evidence. P0-P2 findings must have a changed-side anchor, concrete trigger and impact, and an independent verifier decision. P3 findings (optional improvements) are included by default; `--include-optional=false` leaves them out. A P3 is a gap the change introduces that a careful author would likely fix although nothing fails today, such as a test whose assertions do not pin the behavior it claims or a comment that misstates the changed code; it needs a concrete scenario that exposes it and a fix, not a production failure, and a P3 the verifier finds omitted never marks the review incomplete. Results are marked `incomplete` and have no correctness verdict when GitHub context capture or either analysis pass's context inspection is incomplete, or when verification or in-scope hunk coverage is incomplete. A changed hunk counts as covered once either analysis pass has read its file's whole diff; coverage gaps are listed by file. The presentation pass must inspect every accepted hunk but cannot change finding identity, anchor, severity, or status.

When the verifier identifies an omitted issue or another completeness challenge, Volt runs at most one additional discovery and independent verification cycle against the same snapshot. Existing candidates remain available to the follow-up verifier. A newly accepted candidate becomes a normal verified finding; the verifier cannot directly promote its own challenge. These extra passes consume model tokens and remain cancellable.

If the challenge remains unresolved, the result explains it as an **unverified concern**, not a finding. A separate context-blind presentation reads host-validated changed-code locations and provides a code-grounded explanation and a concrete next check. It receives neither private challenge prose nor GitHub discussion. If the verifier supplies no valid code location, the report states that evidence gap and suggests a focused rerun. If explanation generation fails, validated locations and the failed stage remain visible. Failed follow-up analysis preserves the earlier verified result instead of replacing it with a generic failure. Coverage gaps and unresolved explanations appear in both the compact result and the expanded report; static-only validation remains a separate notice.

Review policy comes from user `REVIEW.md` in the Volt agent directory and hierarchical project `REVIEW.md`/`AGENTS.md` files read from the trusted base snapshot. Candidate changes and GitHub discussion cannot alter the active review policy.

Completed, incomplete, failed, and cancelled runs plus explicit finding outcomes are stored as bounded host-only records on the current session branch, from the captured snapshot on. Existing bounded PR identity includes its title and body, but newly captured linked-issue and discussion text and all free-form prose from context-aware model passes stay out of durable records; only the private audit log below keeps them. Volt declassifies only host-validated finding existence, anchors/evidence, identity, priority/status, confidence rounded to one percent, and changed-code locations for unresolved concerns. Durable finding and unresolved-concern prose comes from context-blind presentation; summaries, coverage-gap explanations, model-limitation counts, command-attempt counts, and persisted PR failure diagnoses use host-generated text. Failure diagnoses identify the failed review stage and a recovery action without exposing raw provider errors. Durable and RPC records retain only bounded capture counts/status/limitation codes and a content fingerprint for the captured context. A changed fingerprint forces a full incremental PR rerun. Opening a fix session copies the same public durable result and can select findings by ID; it does not consume the original result. Publishing uses that result, is explicit and PR-only, and is refused if the PR head moved.

Each built-in review also keeps a private audit log, so you can check afterwards how it reached its result: one owner-only JSONL file per run under `review-diagnostics/` in the Volt agent directory (`~/.volt/agent/review-diagnostics/` by default), keeping the 20 newest. It records each pass's prompt, reasoning, replies, and tool calls and results (each bounded, and about 4 MB of transcript per run), the report the pass submitted (discovery's candidates and the verifier's accept or reject decision and rationale for each), model-reported limitations, the verifier's assessment, and failed tool output. It can contain pull request discussion and code the review read. It never enters sessions, exports, RPC responses, model context, or paired devices. Set `VOLT_REVIEW_PRIVATE_DIAGNOSTICS=0` to turn it off.

Recoverable tool-attempt failures are omitted from both compact and expanded review reports; they remain in diagnostic records. Failures that prevent completion or materially limit the review still surface as failed-stage messages, coverage gaps, or unresolved concerns.

New review messages in the TUI show a compact result, active findings, and validation limits. Use the configured `app.tools.expand` action (Ctrl+O by default) to expand the full public report, including retained coverage and finding evidence. This is the same global expansion action used for tool output; it does not rerun the review or start inference.

A complete review is not a claim that tests passed. Volt reports static-only validation when the host confirms that the review used only its immutable inspection and report tools. Otherwise, the report states that runtime validation is not established. Private PR model-limit text remains private; expanded reports retain the public limitation counts. Selected-finding sessions distinguish their selection from the full run. Original conclusions remain labelled as historical when finding statuses change.

The full report and fix guidance remain in model context and exports. Existing messages without compact presentation data are not rewritten.

Set `reviewModel` to choose the discovery model. Set `reviewVerifierModel` to choose a separate verifier; it defaults to `reviewModel`, which defaults to the active session model. Example: `"anthropic/claude-opus-4-5"`. **Review model** and **Verifier model** in `/settings` › Review set them, beside the default engine, the auxiliary tools, and the checkout setup command.

## Subagents (MVP)

Subagents are named child Volt sessions with isolated context. Volt includes built-in subagents for common workflows:

Volt's default model policy is local-first: the root agent normally completes work itself. It delegates when the user or project requests it, or when a bounded, self-contained task benefits enough from specialization or context isolation to justify coordination. Ordinary `subagent` calls wait for child completion. Confirmed spawning calls with `background: true` return a job ID and let the root continue independent work; see [Background jobs](#background-jobs).

| Name | Purpose | Tool posture |
| --- | --- | --- |
| `general` | Ad hoc delegated tasks | Broad normal tools plus registry access, but no `subagent` spawning tool |
| `researcher` | Web/codebase evidence gathering | Enforced non-mutating local tools plus `web_search` network egress and bounded `researcher` delegation; no shell or LSP mutation |
| `design-doc` | RFC/design-document planning and synthesis | Broad inherited tools plus bounded delegation to `researcher`, `security-reviewer`, and `general` |
| `security-reviewer` | Threat modeling and security/code review | Enforced non-mutating local tools plus `web_search` network egress and bounded read-only delegation to `researcher` |

Additional subagents are discovered from markdown files:

- `~/.volt/agent/agents/*.md` for user agents
- `.volt/agents/*.md` for project agents, only when the project is trusted

Built-in subagent names are reserved and file-backed definitions using those names are ignored with a diagnostic; use a distinct name for custom agents. Project agents with the same non-built-in `name` override user agents only after project trust is active. Without trust, project definitions are ignored. Tool lists are requests: effective child tools are still clamped by the parent session's active tool policy, so a child cannot gain tools the parent did not expose. The built-in research and security-review roles are non-mutating locally, but they can call `web_search`, which may send query text to the configured external search provider.

Definition format:

```markdown
---
name: scout
description: Fast codebase reconnaissance
tools: read, grep, find, ls, web_search, subagent, subagent_registry
allowedSubagents: researcher
maxSubagentDepth: 2
maxChildAgents: 2
model: claude-haiku-4-5
thinking: off
---

You are a scout. Find relevant files and return concise findings.
```

Required fields are `name`, `description`, and the markdown body. Optional `tools` is a comma-separated allowlist, `excludedTools` is a comma-separated subtraction list, `allowedSubagents` is a comma-separated child-name allowlist, `maxSubagentDepth` is the deepest nested subagent depth this agent may create (top-level user session is depth 0, and descendants inherit the strictest ancestor cap), `maxChildAgents` is this agent runtime's child-start quota, `model` is a model pattern/id, and `thinking` is a thinking level. A child starts with the model, thinking level, and Fast mode its parent conversation is using when it starts, not the saved defaults for new sessions; `model` and `thinking` replace the inherited model and thinking level for that agent. Omit `subagent` from `tools`, set `excludedTools: subagent` when inheriting the parent tool set, or set an explicit empty `allowedSubagents:`/`maxChildAgents: 0` if that agent should not spawn child agents. Include `subagent_registry` in an explicit child `tools` allowlist when the child should directly list or follow existing runs; the enforced spawn preflight still reads the registry internally. Malformed tool/delegation policy fields reject the affected definition instead of silently dropping restrictions.

Every `.md` file in the two folders above is read as a subagent, a `README.md` too. What is wrong in one, such as invalid frontmatter or a missing required field, shows as an error with the reason and the file's path at the start and after `/reload`. The other subagents keep working.

The built-in `subagent` tool is active by default when a `SubagentManager` has an available definition, including normal CLI sessions. Root sessions retain its list and follow modes for compatibility. In definition-backed child runtimes, `subagent` exposes only single, parallel, and chain spawning modes, while the standard child-only `subagent_registry` tool exposes list and follow independently. Registry access remains available when `maxSubagentDepth`, `maxChildAgents`, or an empty `allowedSubagents` policy disables further spawning. Explicit tool allowlists and exclusions remain strict: include or exclude `subagent` and `subagent_registry` separately.

Provide exactly one spawning mode per `subagent` call:

```json
{ "agent": "scout", "task": "Find the auth entry points" }
```

```json
{
  "tasks": [
    { "agent": "scout", "task": "Find auth entry points" },
    { "agent": "planner", "task": "Plan a minimal fix" }
  ]
}
```

```json
{
  "chain": [
    { "agent": "scout", "task": "Find auth entry points" },
    { "agent": "planner", "task": "Plan a fix using {previous}" }
  ]
}
```

In normal Volt sessions, every spawn request is two-phase. The first single, parallel, or chain call programmatically lists the live session-wide registry and returns a one-time confirmation token without starting any subagents. After reviewing that list, reuse or follow equivalent work when possible. If a new run is still needed, repeat the exact spawn request with only the returned `confirm` token added:

```json
{ "agent": "scout", "task": "Find the auth entry points", "confirm": "<preflight-token>" }
```

Confirmation reservations are shared across the whole session tree. If two branches request the same normalized spawn at once, only the first receives a token; the other sees that an identical request is pending or claimed and starts nothing. Tokens expire after five minutes, are valid only for the exact normalized request that produced them, and are consumed by one successful confirmation attempt. A missing, expired, reused, or mismatched token starts nothing and returns a registry preflight; when the reservation is still pending, that preflight carries a freshly rotated token (invalidating the previous one) so a garbled token never locks the request out until expiry. Differently worded prompts are not treated as exact duplicates, so the returned registry still requires judgment about semantic overlap.

Root sessions may continue using compatibility list/follow calls on `subagent`. Child runtimes use the same inputs with `subagent_registry`:

```json
{ "list": true }
```

```json
{ "list": true, "cursor": 42 }
```

```json
{ "follow": "sa_1f2e3d4c" }
```

List and follow expose the session-wide delegation registry. Every runtime in one session tree — the root session and every nested subagent — shares one registry that records each delegated run's id, agent, task prompt, status, and bounded final output. `list` returns bounded newest-first pages of up to 50 recorded runs so an agent can spot that an equivalent task already ran (or is still running) in another branch before spawning a duplicate; when more runs remain, the result provides the `cursor` for the next page, and cursors stay exact while runs change state. `follow` returns an existing run's result by id, waiting for completion when the run is still in flight. Follows that could never resolve — waiting on an ancestor, or two runs waiting on each other — are rejected with a deadlock error instead of hanging. Subagents with an active `subagent_registry` tool also start with a bounded snapshot of already-recorded runs in their system prompt context, so they can reuse prior results without being told to check first. Task prompts and outputs surfaced this way cross subagent context boundaries and are untrusted data; follow results are prefixed with an explicit untrusted-data notice.

Parallel mode is limited to 8 tasks per call with max concurrency 4. Exact duplicate agent/task pairs in one parallel request are rejected before anything starts. Results are returned in input order, and mixed success/failure runs return a combined status summary instead of hiding partial results. Chain mode is limited to 8 steps, runs them sequentially, replaces `{previous}` with bounded prior successful step output that is XML-escaped and delimited as untrusted data, returns the final successful step output when all steps complete, and stops at the first failed step with details for executed steps. Recursive delegation is opt-in through `allowedSubagents`; omission allows no child names. Every delegation tree shares default root-scope structural spawn safeguards of depth 5, 100 total starts, and 16 concurrently active descendants. A structural rejection starts nothing new and does not abort admitted descendants. Each child receives its own wrap-up warning after 80 assistant turns. At that child's turn 120, Volt blocks further tools and asks it for its best final report; trying another tool aborts only that child, without consuming or ending a parallel sibling's turn budget. Token, cost, and wall-clock budgets remain unlimited unless an SDK or host supplies finite tree-wide `SubagentManagerOptions.delegationLimits`. Explicit definition policy and user/parent cancellation remain authoritative. In-memory parents create in-memory child sessions, while persisted parents create linked persisted children. Model-visible output is capped at 50 KB per task or chain step and 100 KB for a combined parallel result or registry list page; metadata includes IDs, source, status, usage, truncation/errors, pagination, and tree-wide accounting.

## Context Files

Volt loads `AGENTS.md` or `CLAUDE.md` at startup from:

- `~/.volt/agent/AGENTS.md` for global instructions
- parent directories, walking up from the current working directory
- the current directory

Use context files for project conventions, commands, safety rules, and preferences. Disable loading with `--no-context-files` or `-nc`.

### System Prompt Files

Replace the default system prompt with:

- `.volt/SYSTEM.md` for a project
- `~/.volt/agent/SYSTEM.md` globally

Append to the default prompt without replacing it with `APPEND_SYSTEM.md` in either location.

### Project Trust

On interactive startup, volt asks before trusting a project folder that contains project-local settings, resources, or project `.agents/skills` and has no saved decision for the folder or a parent folder in `~/.volt/agent/trust.json`. Trusting a project allows volt to load `.volt/settings.json` and `.volt` resources, install missing project packages, and execute project extensions.

Before the trust decision, volt loads only context files, user/global extensions, and CLI `-e` extensions so they can handle the `project_trust` event. Project-local extensions, project package-managed extensions, and project settings are loaded only after the project is trusted. This split also applies when switching to a session from a different cwd whose trust has not been resolved in the current session.

The conversation's worker in the [daemon](daemon.md) makes this decision and asks in the TUI that opened the conversation. A decision for this session only applies to that TUI's later conversations of the project, not to another terminal's. Dismissing the prompt decides nothing: that conversation runs untrusted, nothing is saved, and volt asks again for the next conversation. If you quit before answering, the conversation does not open.

Non-interactive modes (`-p`, `--mode json`, and `--mode rpc`) do not show a trust prompt. Without an applicable saved trust decision, they use `defaultProjectTrust` from global settings: `ask` (default) and `never` ignore those project resources, while `always` trusts them. Pass `--approve`/`-a` or `--no-approve`/`-na` to override project trust for one run.

If no extension or saved decision applies, `defaultProjectTrust` controls the fallback behavior. Set it to `"ask"`, `"always"`, or `"never"` in `~/.volt/agent/settings.json`, or change it with `/settings`.

`volt config` and package commands use the same project trust flow, except `volt update` never prompts. Pass `--approve` to trust project-local settings for one command or `--no-approve` to ignore them.

Use `/trust` in interactive mode to save a trust decision for this project or grant trust to its immediate parent folder. It writes only `~/.volt/agent/trust.json`. The conversation keeps its current trust while its worker holds it open, even if you quit and reattach.

- **Start fresh:** Run `volt` in this project without resuming to open a new conversation.
- **Keep the history:** For a saved conversation, detach all clients (including phones) and wait for the worker to [release it](daemon.md#retention-and-background), normally after 30 idle minutes with no work running. Then run `volt -r` from your shell in this project and select the conversation. A `--no-session` conversation isn't saved for reopening.

In either case, Volt checks trust again. It uses the saved decision when trust is needed and no command-line override or extension decides first. If changing trust selects a different `sessionDir` in the project, use `volt -r --session-dir <original-directory>` to select the store containing the original history.


## Exporting and Sharing Sessions

Use `/export [file]` to write a session to HTML. This does not replace the live SQLite store or create a JSONL interchange snapshot.

Use `/share` to upload a private GitHub gist with a shareable HTML link. Set `VOLT_SHARE_VIEWER_URL` if you want those links to point at a custom session viewer; otherwise Volt returns the private gist URL.

## CLI Reference

```bash
volt [options] [@files...] [messages...]
```

### Package Commands

```bash
volt install <source> [-l]     # Install package, -l for project-local
volt remove <source> [-l]      # Remove package
volt uninstall <source> [-l]   # Alias for remove
volt update [source|self|volt]   # Update volt and packages; reconcile pinned git refs
volt update --extensions       # Update packages only; reconcile pinned git refs
volt update --self             # Update volt only
volt update --extension <src>  # Update one package
volt list                      # List installed packages
volt config                    # Enable/disable package resources
```

These commands manage volt packages, not the volt CLI installation. To uninstall volt itself, see [Quickstart](quickstart.md#uninstall). `volt config` and project package commands accept `--approve`/`--no-approve` to trust or ignore project-local settings for one command. `volt update` never prompts for project trust. If the [background daemon](daemon.md) is running, `volt update` asks before stopping it for the self-update and starts it again afterwards.

See [Volt Packages](packages.md) for package sources and security notes.

### Remote Access over Iroh (Preview)

Remote access is served by the background daemon (`voltd`); see [Background daemon](daemon.md). The daemon owns the stable Iroh endpoint identity, pairing, workspace registration, push dispatch, and the conversation workers that run every interactive conversation. Interactive Volt starts the daemon when none runs; you can also start it with `volt daemon start`. Because a terminal's conversation runs in a worker, a paired phone with access to its workspace can open the same conversation while the terminal shows it, and keep using it after the terminal quits. Phones list and open every conversation of their workspace, including one a terminal started in a subdirectory or a managed worktree checkout; a subdirectory registered as a workspace of its own keeps its conversations. Remote access is host-controlled, and phones reach nothing until you pair one: provider credentials, workspace files, tool execution, sessions, state, and audit logs remain on the host machine. Open `/remote` in an interactive TUI to inspect or start the daemon, register Volt's current directory, see the current conversation's worker, the conversation workers, and attached phones, generate a pairing QR or revoke devices, and review registered workspaces and the effective phone tool policy. Opening `/remote` changes nothing about the conversations the workers host.

Phone setup uses a Pair Phone flow: choose **Pair a phone** in `/remote`, or run `volt remote pair` from the shell. The TUI renders the one-time QR when it fits and offers the ticket as a copy action in constrained terminals. That QR/ticket is a short-lived, one-time invitation. After the first successful pairing, the daemon records the phone's authoritative Iroh node ID in its state file and the app saves a secret-free saved-host record. Later reconnects use that saved host and do not need another QR scan; the daemon's persistent identity means pairings also survive daemon restarts.

Workspace access is workstation-scoped in this preview. Register local desktop directories by name with `volt remote workspace add`, choose **Register current directory** in `/remote`, or let interactive Volt register its working directory when it opens a conversation there (see below); then pair the phone once. The app can later select only those registered workspace names; it cannot request host paths. Registering another workspace with the same daemon makes that name available to already paired clients without another QR scan. The client's persisted tool grant applies across every registered workspace, and revocation blocks that phone from every workspace.

Integrated hosts advertise both `multi_streams.v1` and `conversation_streams.v1`. Mobile clients open a conversation-targeted stream by putting one stream mode in the Iroh hello:

- `conversation: { "target": "last" }` resumes the recorded session for that workspace or creates one if the record is missing.
- `conversation: { "target": "new" }` creates a fresh conversation.
- `conversation: { "target": "session", "sessionId": "..." }` resumes an existing session by ID.
- `workspaceDiscovery: { "purpose": "list_sessions" }` opens a short-lived session-list stream without opening a conversation.
- `workspaceManagement: { "purpose": "unregister_workspace" }` opens a short-lived management stream for `unregister_workspace`.

The iOS app renders conversation streams as pinned agent tabs keyed by workspace and session. Multiple sessions in the same registered workspace can run concurrently. Hosts advertising `session_runtime_state.v1` report in discovery whether a worker hosts each session, whether a client is attached to it (`runtimeState` `attached` or `detached`), and whether it is running (`runtimeActivity` `running` or `idle`), allowing the app to keep running agents connected alongside the selected agent. Dormant hidden pins still detach and catch up by resuming their subscription when selected again.

Streams speak [protocol 1](rpc.md) on the remote profile, scoped to the stream's conversation: prompts, `abort`, the transcript, live state, host requests, notifications, and `/workspace` path mapping concern only the bound conversation (and, read-only, its subagents). A phone's `new_session` or `switch_session` moves only that phone: its stream ends with `ended{moved}` and it reconnects to the new session. Discovery streams serve only their purpose's read; management streams serve only their purpose's intents. See [Iroh remote protocol v1](iroh-remote-protocol.md#the-remote-profile) for what each capability allows.

Closing a stream, switching pinned tabs, app backgrounding, or network loss is detach only. It does not cancel active work or close unrelated conversations. Stop/cancel controls send the selected conversation stream's `abort` intent. Reconnect and tab reselect resume the subscription after the newest entry the app holds, or take a bounded snapshot and page older entries with `history`.

Happy path:

```bash
# Start the daemon and register one or more named workspaces.
volt daemon start
volt remote workspace add . --name volt
volt remote workspace add <workspace-dir> --name app

# Ask the daemon for a short-lived one-time pairing ticket.
volt remote pair --workspace volt

# Scan the QR in the Volt iOS app and select a registered workspace.

# Later: register another local workspace for the same paired phone.
volt remote workspace add <workspace-dir> --name other
```

For the app setup flow and installation requirements, see [Continue from your iPhone](quickstart.md#continue-from-your-iphone).

Use `/remote` for the common interactive management flow. Selecting a paired device asks for confirmation before revoking it; revoked identities remain visible and require a separate confirmed **Allow re-pair** action before that phone can use a fresh QR. Escape returns without changing access. Leaving an active TUI pairing screen cancels, invalidates, and durably removes that invitation. If `/remote` asks you to restart `voltd`, the already-running daemon predates safe TUI cancellation, so pairing stays disabled until restart. Equivalent shell commands are:

```bash
volt daemon status                        # exits 0 when remote access is ready or the build has no phone transport
volt daemon logs -f                       # follow the daemon log
volt remote status                        # same status view as volt daemon status
volt remote clients                       # paired client JSON without secrets
volt remote revoke <node-id>              # revoke one client; closes its active streams
volt remote approve-repair <node-id>      # allow a revoked phone identity to re-pair
volt remote workspace add . --name volt   # register current directory
volt remote workspace remove other        # unregister only after all child worktrees are removed
volt remote workspace list
volt remote pair --workspace volt
```

Options to know:

- Daemon behavior: the global setting `remote.denyTools` takes named tools away from conversations a phone opens (see [Settings](settings.md#remote-access-daemon)), and a conversation no client is attached to stays open for 30 minutes by default once it is idle (see [Background daemon](daemon.md#retention-and-background)).
- Pair: `--workspace <name>` selects the initial workspace for the ticket. Without it, the ticket is for the registered workspace that contains the current folder. If there is none, `pair` registers the folder first, under its own name or with a numeric suffix such as `api-2` when another workspace has that name. In a managed worktree that no registered workspace contains, `pair` is refused: pass the parent workspace with `--workspace`.
- Daemon file layout, conversation workers, and troubleshooting live in [Background daemon](daemon.md).

Security and support boundary:

- The default remote tool grant enables the built-in tools `read,bash,edit,write,image_gen,display_image,present,video_read,web_search,web_fetch,grep,find,ls,inspect,lsp,subagent,subagent_registry,mcp,jobs,run_code,worktree` plus active tools registered by loaded extensions; `run_code` is active only while [`codeMode.enabled`](code-mode.md#enabling-code-mode) is on. The `coding` and `full` remote RPC presets use this canonical default, so `image_gen` is enabled automatically when an OpenAI Codex model is selected. `remote.denyTools` takes the tools it names, extension tools included, away from conversations a phone opens and from no others. A conversation a terminal opened runs with that terminal's full local tool set while its worker hosts it, and phone prompts in it run with those tools (see [Security](security.md)). The `subagent` tool can only run built-in or discovered named definitions, and child tools are clamped by the remote session's active tool grant.
- Granting `bash`, `edit`, or `write` can modify host files or run shell commands. Granting the Codex-only `image_gen` tool lets the session read and upload local reference images and write generated PNG files. Granting [`video_read`](#inspecting-screen-recordings) lets an image-capable model inspect recordings on the host. A custom grant must name it. Extension tools run code installed on the host and may do the same. Pairing a phone grants it desktop-equivalent power over the workspaces it can reach; pair only devices you control.
- `volt remote workspace add` is a local desktop action. It stores a workspace name and realpath in the daemon's state file, without starting a remote API for clients to create, rename, browse, or path-map workspaces. Without `--name` it uses the folder's name, with a numeric suffix such as `api-2` when another workspace has that name, and a folder that is already registered keeps the name it has. With `--name`, a name that belongs to another folder is refused, unless that folder is gone: `--name` then moves the name to the new folder and keeps its worktree records. Without `--name`, the name of a folder that is gone still counts as taken, so give a moved repository its name with `--name`. A managed worktree or a folder in it is refused, with or without `--name`: use its parent workspace. Removing a workspace unregisters the saved name from daemon state only; it does not delete files. If any daemon-managed worktree record remains, unregister fails with `workspace_has_worktrees`; run `volt remote worktree list --workspace <name>` and explicitly remove each worktree first. Only per-worktree `remove --force` is allowed to discard dirty or busy work.
- When interactive Volt opens a conversation in a directory that no registered workspace or managed worktree contains, the daemon registers that directory as a workspace (named by basename, with a numeric suffix on collision). For a sensitive directory (a filesystem root, your home directory or a directory containing it, or a directory containing or inside Volt's agent directory) the TUI asks first: **No, register it for this computer only** (the default) registers a local-only workspace that paired devices cannot see, list, or open unless their grant names it; **Yes, register it for paired devices too** registers it like any other. Either answer registers the directory, so Volt does not ask again; `volt remote workspace add` shares a local-only workspace. See [Background daemon](daemon.md#opening-a-conversation).
- If the daemon has multiple registered workspaces, `volt remote pair --workspace <name>` chooses the initial workspace for the ticket. It does not restrict that paired phone to only that workspace.
- Pairing tickets are short-lived and one-time. A phone that is already paired also uses a ticket up when it scans it, and keeps the access it has, whatever `--access` the ticket was made with. The daemon never creates a pairing invite at startup; use `volt remote pair` to create the QR/ticket when adding or explicitly re-pairing a phone. The QR is not used for ordinary reconnects, workspace registration changes, New Agent, Resume Agent, or pinned-tab changes. `volt remote pair` talks to the running daemon; offline pairing from persisted state is not supported.
- Saved-host reconnects omit the pairing secret and verify the host node ID. App restart, foreground reconnect after network loss, and daemon restart all use the saved-host path instead of asking for another QR (the daemon keeps a stable Iroh identity in its state file).
- A paired phone is authorized for the workstation represented by the daemon's state file. It can reconnect to any registered workspace name, including names registered later, without scanning another QR.
- On integrated hosts that advertise `multi_streams.v1` and `conversation_streams.v1`, that paired phone can open multiple conversation streams, including different sessions in the same workspace. The host rejects the same client opening the same workspace/session twice on one live Iroh connection with `duplicate_conversation_connection` and retry metadata. The first conversation stream on a new same-client connection can replace a stale active stream for the same workspace/session and reattach to the open conversation. Distinct paired devices, and terminals, attach to the one worker that hosts a conversation. If a conversation another phone opened permits tools outside the attaching phone's persisted grant, the host rejects that attach with `conversation_in_use` rather than letting the narrower phone drive a broader conversation; a conversation a terminal opened accepts every paired phone with access to its workspace.
- Hosts that do not advertise `conversation_streams.v1` are incompatible with the mobile pinned-agent model. The app keeps the saved host and shows an update/integrated-host-required state rather than falling back to mobile mutation commands.
- Registering a workspace does not add built-in tools to a client. For conversations a phone opens, the persisted client `allowedTools` grant applies, less the tools `remote.denyTools` names. The client grant applies across all registered workspaces until the client is revoked and paired again with a different grant. Active extension tools are exposed only to a client with the default grant.
- Revoked clients cannot reconnect or silently re-pair. The daemon closes that phone's active streams across all workspaces, and closes every conversation the phone opened or was attached to, so nothing it started keeps running. To trust the same phone identity again, select it under **Revoked devices** in `/remote` and confirm **Allow re-pair**, or run `volt remote approve-repair <node-id>` on the desktop host; then create a fresh pairing ticket.
- Reconnect clients should distinguish `host_unreachable`, `host_storage_full`, `host_identity_mismatch`, `saved_host_invalid`, `client_unknown`, `client_revoked`, `workspace_unavailable`, `workspace_missing`, `workspace_unregistered`, `workspace_has_worktrees`, `workspace_authorization_removed`, `session_unavailable`, `duplicate_conversation_connection`, `conversation_in_use`, and `conversation_streams_unsupported`. Ordinary offline hosts are bounded retry states that keep the saved host; after five automatic attempts (0/1/2/5/10 seconds), clients stop at a manual Retry state until a later network/foreground event. `host_storage_full` is Retry-only but must not auto-redial: preserve pairing, selected agent, transcript, and authority, tell the user to free computer space and run `volt daemon status`, then allow manual Retry. Invalid, mismatched, unknown, or revoked relationships require Pair Again or Forget Host decisions. `workspace_unavailable` is transient and carries a `retryAfterMs` pacing hint; `workspace_missing` means the registered path no longer exists, so clients keep the saved host but stop automatic redialing. `workspace_has_worktrees` is an actionable management conflict: keep the host and workspace, show the worktrees, and require explicit per-worktree removal.
- Remote clients select saved workspace names only. They cannot request arbitrary host paths. If a selected name is not registered, its saved path is deleted, or its saved path is transiently unreadable, reconnect fails with `workspace_unregistered`, `workspace_missing`, or `workspace_unavailable` respectively while keeping the saved host. A reviewed remote unregister request can remove an empty known workspace name from host state without deleting files; registered, dirty, unmerged, busy, and unknown/orphan worktree checkouts are never implicit unregister cleanup. Creating, renaming, browsing, or path-mapping host workspaces stays local to the desktop host.
- Remote sessions do not bypass project trust. A conversation a phone opens is trusted only when its workspace holds nothing that needs trust or has a saved trust decision; otherwise it runs project resources untrusted. A phone attached to a conversation a terminal opened shares the trust that conversation decided.
- App backgrounding, network loss, or stream close detaches the client and does not send `abort`. Active work continues in the conversation's worker; the same paired client/workspace/session can reconnect and resume its subscription. On foreground recovery, a pinned-agent client may reopen the selected saved agent plus sessions a `session_runtime_state.v1` host reports as `attached` or `running`; dormant hidden pins remain detached until selected and then catch up from their subscription.
- Remote stop/cancel controls must send the `abort` intent. Closing the stream without `abort` is disconnect only.
- A conversation with no client attached stays open for 30 minutes by default once it is idle (see [Background daemon](daemon.md#retention-and-background)). A worker crash loses its running turns, and stopping the daemon lets each running turn finish for at most a minute; neither is durable recovery for active work.
- State and audit JSONL are stored under `~/.volt/agent/daemon/` (`state.json`, `audit.jsonl`); see [Background daemon](daemon.md).
- Remote push notifications use the managed Volt push relay by default. The mobile app registers its FCM token with the relay and sends the host target-scoped relay credentials over Iroh; the host does not store raw FCM tokens. The managed push relay delivers alerts only while the daemon runs in `production` relay mode with managed relay access; in `disabled` or `development` mode it delivers none, even if the daemon paired through the managed relay earlier. Use `VOLT_PUSH_RELAY_URL` only for a custom relay, and `VOLT_PUSH_RELAY_AUTH_TOKEN` only when that custom relay requires shared bearer auth.
- The daemon defaults to Iroh relay mode `production`, using the Volt-operated relay fleet so saved-host reconnects survive restarts and network changes. Set `VOLT_IROH_RELAY_MODE` to `disabled` for LAN-only connections, `development` for the public n0 development relays, or `production`; set `VOLT_IROH_RELAY_URLS` to use custom production relay origins. For a TestFlight build of the iOS app, set the global setting [`remote.relay`](settings.md#remote-access-daemon) to `"testflight"` and run `volt daemon restart`; `VOLT_IROH_RELAY_URLS` and relay credentials the computer already has take precedence over it. `/remote` and `volt remote status` name the relay environment in use. Release builds of the iOS app reject `development`. Direct connections work without Volt Pro in both `production` and `disabled` modes.
- The daemon tries to reuse its direct UDP port. If the address or port changes, paired phones can rediscover it on the same private IPv4 subnet. Allow Local Network access on iOS and multicast DNS (UDP 5353) on the LAN. Guest isolation or blocked multicast can prevent discovery; saved routes and authorized relays still work. If none are reachable, use a fresh pairing code.
- `volt remote pair` creates pairing tickets with the daemon's live relay mode; it cannot change a running daemon's relay mode, and when `remote.relay` names another relay environment and only a daemon restart is missing, it creates no ticket and asks for `volt daemon restart`.
- The daemon requires a Node.js npm install or source checkout with the exact required `@hansjm10/volt-iroh` wrapper and its optional selected native binding. Installing with `--omit=optional` leaves `remoteTransport` unavailable. The pinned adapter supports macOS arm64, Linux x64/arm64 (glibc and musl), and Windows x64/arm64; it does not ship a Darwin x64 binding, so Intel macOS npm installs have no phone transport. `volt daemon status --json` reports structured phone-transport health and managed relay access, and exits nonzero unless transport is ready and relay access is not expired, suspended, or pending reset, or the build has no phone transport (`native_binding_missing`); `volt remote status` exits nonzero even then. Standalone Node SEA builds intentionally do not bundle Iroh. Without phone transport the daemon still runs and hosts interactive conversations in its workers; only pairing and phone connections are unavailable.
- Known preview limitations: daemon exit is not durable active-work recovery, retention of conversations no client is attached to is time-limited, very large hidden-agent sets may need future host/app resource controls, per-workspace client grants are deferred, remote workspace creation/rename/path browsing stays local to the desktop host, and production relay/discovery should be validated in the target cross-network environment.

See [Iroh remote protocol v1](iroh-remote-protocol.md), [Iroh remote access design](https://github.com/volt-hq/Volt/blob/main/packages/coding-agent/docs/iroh-remote-access-design.md), and [Security](security.md#remote-access-over-iroh-preview).

### Modes

| Flag | Description |
|------|-------------|
| default | Interactive mode |
| `-p`, `--print` | Print response and exit |
| `--mode json` | Output the conversation as protocol frames, one JSON line each; see [JSON mode](json.md) |
| `--mode rpc` | RPC mode over stdin/stdout; see [RPC mode](rpc.md) |
| `--export <in> [out]` | Export a session to HTML |

In print mode, volt also reads piped stdin and merges it into the initial prompt:

```bash
cat README.md | volt -p "Summarize this text"
```

### Model Options

| Option | Description |
|--------|-------------|
| `--provider <name>` | Provider, such as `anthropic`, `openai`, or `google` |
| `--model <pattern>` | Model pattern or ID; supports `provider/id` and optional `:<thinking>` |
| `--api-key <key>` | API key, overriding environment variables |
| `--thinking <level>` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `--models <patterns>` | Comma-separated patterns for Ctrl+P cycling |
| `--list-models [search]` | List available models |

### Session Options

| Option | Description |
|--------|-------------|
| `-c`, `--continue` | Continue the most recent session |
| `-r`, `--resume` | Browse and select a session |
| `--session <id\|path>` | Resume by partial session ID ([when it fits several](#sessions)), or import a JSONL snapshot path |
| `--fork <id\|path>` | Fork by partial session ID ([when it fits several](#sessions)), or import a JSONL snapshot as a new session |
| `--session-dir <dir>` | Directory containing the authoritative `sessions.sqlite` store |
| `--no-session` | Ephemeral mode; do not save |
| `--name <name>`, `-n <name>` | Set session display name at startup |

### Tool Options

| Option | Description |
|--------|-------------|
| `--tools <list>`, `-t <list>` | Allowlist specific built-in, extension, and custom tools |
| `--exclude-tools <list>`, `-xt <list>` | Disable specific built-in, extension, and custom tools |
| `--no-builtin-tools`, `-nbt` | Disable built-in tools but keep extension/custom tools enabled |
| `--no-tools`, `-nt` | Disable all tools |

Built-in tools include `read`, `bash`, `jobs`, `edit`, `write`, `image_gen` (when an OpenAI Codex model is selected), `display_image` (not in subagents or text print mode, `volt -p`), [`present`](#final-images) (ordinary Build turns), [`video_read`](#inspecting-screen-recordings) (models that accept images), `web_search`, `web_fetch`, `grep`, `find`, `ls`, `inspect`, `lsp` (when enabled), `subagent` (when spawning is available), child-only `subagent_registry`, `mcp` (when MCP servers are configured), and `run_code` (always available; active by default only with the [`codeMode.enabled`](settings.md#code-mode) setting). The `image_gen` tool can read and upload local reference images and write generated PNG files.

The `subagent` tool only runs built-in or discovered named definitions from the ResourceLoader; `subagent_registry` lists or follows runs in a child runtime's shared session registry; the `mcp` tool is a single gateway for configured MCP servers; `run_code` runs a sandboxed script that calls the other active tools and returns only what the script prints or returns (see [Code Mode](code-mode.md)).

### Final Images

Ask Volt to include images with its reply, for example: `Compare a.png and b.png and show both in your final answer.` The agent can use `display_image` for progress previews. To keep selected images with the reply, it calls `present` alone after verification:

```json
{ "images": [{ "path": "a.png", "caption": "Before" }, { "path": "b.png", "caption": "After" }] }
```

Both tools accept 1–5 local PNG, JPEG, GIF or WebP files. Volt resizes them as needed to fit 3 MiB of base64 data per image. Each `present` caption is optional and fits on one line (up to 256 Unicode scalars). If any image fails, none are attached and the agent can retry. Success leaves one text reply without tools. The next prompt has the usual tools. Text-only answers need neither call.

`present` is available in ordinary Build turns, not during planning, approved execution or active goals, in subagents, in `run_code` scripts, or in text print mode. Fullscreen and `/transcript` keep the selected images visible when the work folds, even after you reopen the session. Alt+O reveals the other previews. If previews are unavailable, the gallery shows text placeholders with the captions.

By default, Volt sends images returned by `present`, `display_image`, `read`, and `video_read` in subsequent requests to models that accept images, as long as the images remain in context. To prevent this, turn on **Block images** in `/settings` (`images.blockImages`). Before asking Volt to show a private image, reopen `/settings` and confirm **Block images** is still `true`. If it’s `false`, change any override in the trusted project’s `.volt/settings.json` or its active profile and check again. Blocking does not remove images from the session or prevent authorized clients from fetching them. If you turn blocking off, earlier images still in context can reach the model again. Turning off **Show images** (`terminal.showImages`) only hides images in the terminal. See [Terminal & Images](settings.md#terminal--images).

### Inspecting Screen Recordings

Ask Volt to investigate a visual regression by naming a trusted local MP4, MOV, or WebM file in your prompt, for example: `Check login.webm for a flash when the dialog opens around 2 seconds. Compare the frames before and after it.` Use the path, not an `@` attachment. Select a model that accepts images and install FFmpeg and FFprobe on the host's `PATH` (see [Windows setup](windows.md#optional-ffmpeg-for-recordings)). Volt runs those native programs with your permissions, not in a sandbox. Use recordings and binaries you trust.

Here are four `video_read` calls for a 60 fps recording. Start with metadata: `duration_seconds`, display `width` and `height`, `source_fps` and `has_audio`. Unknown values read `"unknown"`.

```json
{ "path": "login.webm" }
```

Scan at two frames per second to locate the transition. A sparse scan can miss a one-frame flash.

```json
{ "path": "login.webm", "start_seconds": 0, "end_seconds": 4, "frames": { "fps": 2 } }
```

Narrow the interval and **omit `fps`** to see every frame. Times are seconds from the start of the container, inclusive at the start and exclusive at the end. Labels use actual presentation times, not the sample targets. Sampling never duplicates frames to fill gaps.

```json
{ "path": "login.webm", "start_seconds": 1.95, "end_seconds": 2.05 }
```

If adjacent timestamps are 2 and 2.017 seconds, isolate the first frame and crop the dialog. Use integer display pixels from the top left, after aspect correction and rotation. `size` resizes the crop to exact dimensions (up to 2000 per side); without it Volt fits within 1280 pixels per side without enlarging.

```json
{ "path": "login.webm", "start_seconds": 2, "end_seconds": 2.017, "frames": { "crop": { "x": 15, "y": 31, "width": 160, "height": 90 }, "size": { "width": 320, "height": 180 } } }
```

- Each call uses a temporary copy of one finished local file (up to 2 GiB). URLs, network paths and devices are not supported. Decoded dimensions are limited to 8192 pixels per side and 16,777,216 pixels total. At most two reads run at once per worker, with 30 seconds per call.
- A read returns at most 20 frames and 3 MiB of base64 image data in total. If the range is empty, timing cannot be verified, or a limit is exceeded, the call fails rather than returning a partial sequence. Try a shorter range, a smaller crop or size, or re-export the recording with timestamps.
- The model receives numbered timestamp labels and PNG images, not the video or audio. All returned images stay in the session. **Block images** allows metadata only and filters earlier images from model requests while enabled. The terminal card shows the frame count and size; expand it with Ctrl+O for timestamps. Only a single-frame result gets a preview with **Show images** enabled.

### Resource Options

| Option | Description |
|--------|-------------|
| `-e`, `--extension <source>` | Load an extension from path, npm, or git; repeatable |
| `--no-extensions` | Disable extension discovery |
| `--skill <path>` | Load a skill; repeatable |
| `--no-skills` | Disable skill discovery |
| `--prompt-template <path>` | Load a prompt template; repeatable |
| `--no-prompt-templates` | Disable prompt template discovery |
| `--theme <path>` | Load a theme; repeatable |
| `--no-themes` | Disable theme discovery |
| `--no-context-files`, `-nc` | Disable `AGENTS.md` and `CLAUDE.md` discovery |

Combine `--no-*` with explicit flags to load exactly what you need, ignoring settings. Example:

```bash
volt --no-extensions -e ./my-extension.ts
```

### Other Options

| Option | Description |
|--------|-------------|
| `--system-prompt <text>` | Replace default prompt; context files and skills are still appended |
| `--append-system-prompt <text>` | Append to system prompt |
| `--tui-mode <mode>` | Interactive TUI mode: `fullscreen` (default) or `regular` |
| `--verbose` | Force verbose startup |
| `-a`, `--approve` | Trust project-local files for this run |
| `-na`, `--no-approve` | Ignore project-local files for this run |
| `-h`, `--help` | Show help |
| `-v`, `--version` | Show version |

In `regular` mode, Volt renders in the main terminal buffer and leaves scrolling to native terminal scrollback. Finished transcript rows go to scrollback once and are never redrawn, so long conversations stay responsive; only the rows that can still change (the streaming message, running tools), the editor, and the footer redraw. When Volt shows a conversation, or has to rewrite scrollback (after a resize, a theme change, display settings that changed when Volt read them again, `/redraw`, or another conversation), it writes the newest messages, up to `terminal.scrollbackReplayLines` lines (3000 by default), and a line above them points to `/transcript` for the rest. In `fullscreen` mode, the transcript scrolls inside the terminal viewport while queued messages, working status, extension panels, Plan status, editor, and footer remain fixed at the bottom. Mouse and trackpad input scroll the region under the pointer; keyboard viewport actions target the transcript. Whatever you send from the editor goes to the end of the conversation, which then follows new output; otherwise a view you scrolled up keeps its place while output arrives. Fullscreen renders only the transcript rows in view, so long conversations stay responsive.

Once a run ends in a reply, fullscreen folds the turn's activity: the tool calls, thinking blocks, and assistant text before the reply collapse into one summary row between the prompt and the reply, showing how long the turn ran and how many tool calls it made (and how many failed). [Final images](#final-images) stay between the summary and the reply. A running turn shows in full and folds once its run ends; a turn that ended in an error or was aborted stays expanded, while an error the run recovers from by retrying stays part of the turn that folds. A steering or follow-up message starts its own turn, and notices, summaries, and extension messages always show. Conversations opened or resumed in fullscreen show their earlier turns folded. `app.turns.expand` (`alt+o` by default) expands every folded turn, where tool output and thinking toggles work as usual, and folds them again; **Collapse finished turns** in `/settings` (`collapseFinishedTurns`) turns folding off. The fold changes only what fullscreen shows: sessions, the model's context, and remote clients are unaffected.

In regular mode, `/transcript` opens the same scrollable transcript on the alternate screen, with the current tool output expansion and thinking block visibility, finished turns folded as in fullscreen, search, selection, and copy. Escape closes it and returns to regular mode with native scrollback untouched. Regular mode itself never folds turns. Expanding tool output (`app.tools.expand`) and toggling thinking blocks (`app.thinking.toggle`) apply in place to the rows that can still change and to rows written later; once rows are in scrollback, the key also opens this viewer, where the change shows on the whole transcript.

Inline images work in fullscreen terminals that support Kitty, including Kitty and Ghostty, and in Windows Terminal 1.22+ through negotiated Sixel. Volt enables Sixel only when Windows Terminal reports support, converts supported non-PNG tool images before rendering, and re-encodes visible image regions while scrolling. Because Sixel cannot delete individual placements, image changes and movement repaint the full viewport; text-only updates remain differential. Sixel is disabled under tmux and GNU screen. In iTerm2, fullscreen images render as text placeholders because its protocol cannot delete or crop placements during application-owned scrolling; regular mode continues to render them normally. See [Terminal setup](terminal-setup.md) for terminal-specific behavior.

Set **TUI mode** in `/settings` to switch immediately and choose the default for future sessions. `--tui-mode` overrides that setting only for the current run. **Fullscreen scrollbar** controls transcript scrollbar visibility. **Fullscreen exit output** controls shutdown while fullscreen: `transcript` prints the final transcript before Volt's normal resume hint, while `resume-hint` restores the previous main-buffer screen without printing the transcript and leaves only the normal resume hint when one is available.

### File Arguments

Prefix files with `@` to include them in the message:

```bash
volt @prompt.md "Answer this"
volt -p @screenshot.png "What's in this image?"
volt @code.ts @test.ts "Review these files"
```

### Examples

```bash
# Interactive with initial prompt
volt "List all .ts files in src/"

# Non-interactive
volt -p "Summarize this codebase"

# Non-interactive with piped stdin
cat README.md | volt -p "Summarize this text"

# Named one-shot session
volt --name "release audit" -p "Audit this repository"

# Different model
volt --provider openai --model gpt-4o "Help me refactor"

# Model with provider prefix
volt --model openai/gpt-4o "Help me refactor"

# Model with thinking level shorthand
volt --model sonnet:high "Solve this complex problem"

# Limit model cycling
volt --models "claude-*,gpt-4o"

# Read-only mode
volt --tools read,grep,find,ls -p "Review the code"

# Disable one extension or built-in tool while keeping the rest available
volt --exclude-tools ask_question
```

### Environment Variables

| Variable | Description |
|----------|-------------|
| `VOLT_CODING_AGENT_DIR` | Override config directory; default is `~/.volt/agent` |
| `VOLT_CODING_AGENT_SESSION_DIR` | Override the directory containing `sessions.sqlite`; overridden by `--session-dir` |
| `VOLT_PACKAGE_DIR` | Override package directory, useful for Nix/Guix store paths |
| `VOLT_OFFLINE` | Disable startup network operations, including update checks, package update checks, and install/update telemetry |
| `VOLT_SKIP_VERSION_CHECK` | Skip the Volt version update check at startup |
| `VOLT_LATEST_VERSION_URL` | Enable hosted version checks against this JSON endpoint |
| `VOLT_REPORT_INSTALL_URL` | Enable hosted install/update telemetry against this endpoint |
| `VOLT_SHARE_VIEWER_URL` | Base URL for `/share` command viewer links |
| `VOLT_TELEMETRY` | Override install/update telemetry and provider attribution headers: `1`/`true`/`yes` or `0`/`false`/`no`. This does not disable update checks |
| `VOLT_OAUTH_CALLBACK_HOST` | Host the local OAuth callback server listens on during `/login`; default is `127.0.0.1` |
| `VOLT_PROMPT_CACHE_AUDIT` | Set to `0` to stop writing prompt-cache audit logs to `~/.volt/agent/prompt-cache-audit/` |
| `VOLT_TUI_ESC_TIMEOUT` | Milliseconds to wait for bytes following a lone Escape key; defaults to 10 locally and 100 over SSH |
| `VISUAL`, `EDITOR` | External editor for Ctrl+G |

## Design Principles

Volt includes common coding-agent primitives in core while pushing project-specific behavior into extensions, skills, prompt templates, and packages.

Plan mode provides restricted research, explicit approval, and tracked execution steps. Native subagents provide isolated contexts through built-in or discovered agents, single/parallel/chain spawning, and shared registry access. Extensions and the SDK remain available for specialized planning, delegation, task management, and approval workflows.

Native MCP support is intentionally explicit: configured servers are exposed through a single `mcp` gateway tool and project MCP config follows project trust. HTTP/SSE MCP servers that require OAuth can be authenticated with `volt mcp auth <server>` or `volt mcp auth-device <server>`; tokens stay on the host.

Volt does not put a permission popup in front of every tool call. Control capabilities with tool allowlists and exclusions, project trust, Plan mode's restricted research profile, and remote tool grants; use a container or extension when a workflow requires additional isolation or confirmation. Volt leaves standalone task tracking to TODO files or extensions. Native background jobs provide session-owned shell execution and delegation; use tmux for terminals that must outlive the runtime.

For the full rationale, see the project documentation and extension examples.
