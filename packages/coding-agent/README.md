# Volt Coding Agent

Volt is an open-source AI coding agent for your terminal. The agent, provider credentials, and tools stay on your computer. The iPhone companion app connects to the same live sessions through Volt’s background daemon. It isn’t on the App Store yet.

Native Plan mode, code review, subagents, background jobs, LSP, and MCP are built in. Adapt project-specific workflows with TypeScript [Extensions](#extensions), [Skills](#skills), [Prompt Templates](#prompt-templates), and [Themes](#themes), and share them through [Volt Packages](#volt-packages).

Use Volt interactively, in print or JSON mode, through RPC, or as an SDK in your own applications. This package includes the CLI and host daemon, not the native iOS app.

[Website](https://volt-cli.dev/) · [Documentation](https://volt-cli.dev/docs/) · [Phone setup](docs/quickstart.md#continue-from-your-iphone)

Volt is maintained and distributed by [Jordan Hans](https://github.com/hansjm10).
It is derived from [Mario Zechner's Pi project](https://github.com/earendil-works/pi)
under the MIT License.

## Table of Contents

- [Quick Start](#quick-start)
- [Providers & Models](#providers--models)
- [Interactive Mode](#interactive-mode)
  - [Editor](#editor)
  - [Commands](#commands)
  - [Keyboard Shortcuts](#keyboard-shortcuts)
  - [Message Queue](#message-queue)
- [Plan Mode](#plan-mode)
- [Phone Access](#remote-access-over-iroh-preview)
- [Sessions](#sessions)
  - [Branching](#branching)
  - [Compaction](#compaction)
- [Settings](#settings)
- [Context Files](#context-files)
- [Customization](#customization)
  - [Prompt Templates](#prompt-templates)
  - [Skills](#skills)
  - [Extensions](#extensions)
  - [Themes](#themes)
  - [Volt Packages](#volt-packages)
- [Programmatic Usage](#programmatic-usage)
- [Philosophy](#philosophy)
- [CLI Reference](#cli-reference)

---

## Quick Start

Requires Node.js 22.19 or newer.

```bash
npm install -g --ignore-scripts @hansjm10/volt-coding-agent
```

`--ignore-scripts` disables dependency lifecycle scripts during install. Volt does not require install scripts for normal npm installs. Phone transport requires the exact bundled `@hansjm10/volt-iroh` wrapper plus npm's optional native binding for the current platform; do not install with `--omit=optional`. Darwin x64 has no binding and remains local CLI/TUI only.

Authenticate with an API key:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
volt
```

Or use your existing subscription:

```bash
volt
/login  # Then select provider
```

Then describe a task. Volt includes file and shell tools, web search/fetch, background jobs, and native subagents. LSP, MCP, image generation, and structured questions are available according to the model, configuration, and runtime. See [Tool Options](#tool-options) to control the tool set, or use [Plan mode](#plan-mode) to research before approving implementation.

**Platform notes:** [Windows](docs/windows.md) | [Termux (Android)](docs/termux.md) | [tmux](docs/tmux.md) | [Terminal setup](docs/terminal-setup.md) | [Shell aliases](docs/shell-aliases.md)

---

## Providers & Models

For each built-in provider, volt maintains a list of tool-capable models, updated with every release. Authenticate via subscription (`/login`) or API key, then select any model from that provider via `/model` (or Ctrl+L).

**Subscriptions:**
- Anthropic Claude Pro/Max
- OpenAI ChatGPT Plus/Pro (Codex)
- GitHub Copilot

**API keys:**
- Anthropic
- Ant Ling
- OpenAI
- Azure OpenAI
- DeepSeek
- NVIDIA NIM
- Google Gemini
- Google Vertex
- Amazon Bedrock
- Mistral
- Groq
- Cerebras
- Cloudflare AI Gateway
- Cloudflare Workers AI
- xAI
- OpenRouter
- Vercel AI Gateway
- ZAI
- ZAI Coding Plan (China)
- OpenCode Zen
- OpenCode Go
- Hugging Face
- Fireworks
- Together AI
- Kimi For Coding
- MiniMax
- Xiaomi MiMo
- Xiaomi MiMo Token Plan (China)
- Xiaomi MiMo Token Plan (Amsterdam)
- Xiaomi MiMo Token Plan (Singapore)

See [docs/providers.md](docs/providers.md) for detailed setup instructions.

**Custom providers & models:** Add providers via `~/.volt/agent/models.json` if they speak a supported API (OpenAI, Anthropic, Google). For custom APIs or OAuth, use extensions. See [docs/models.md](docs/models.md) and [docs/custom-provider.md](docs/custom-provider.md).

---

## Interactive Mode

<p align="center"><img src="docs/images/interactive-mode.png" alt="Volt runs node check.js, fixes how slug.js handles accented letters, and reruns the tests. All three pass." width="720"></p>
<p align="center"><em>Volt 0.9.2 fixing a failing test in a sample project. A scripted demo provider drives the session.</em></p>

The interface from top to bottom:

- **Startup header** - Shows shortcuts (`/hotkeys` for all), loaded AGENTS.md files, prompt templates, skills, and extensions
- **Messages** - Your messages, assistant responses, tool calls and results, notifications, errors, and extension UI
- **Plan panel** - At 129x24 and larger, a plan shows in a full-width panel directly above the editor from its first working draft through review and execution (fullscreen: in a 48–72-column right pane); smaller terminals list a working draft's outcomes in a compact status there instead
- **Editor** - Where you type; border color indicates thinking level
- **Footer** - Full-width working directory, session name, total token/cache usage (`↑` input, `↓` output, `R` cache read, `W` cache write, `CH` latest cache hit rate), cost, context usage, current model, active Fast mode

The editor can be temporarily replaced by other UI, like built-in `/settings` or an extension's dialogs and forms (e.g., a questionnaire tool that lets the user answer model questions in a structured form). [Extensions](#extensions) can also add status items to the footer, panels above or below the editor, and their own look for tool calls and messages.

### Editor

| Feature | How |
|---------|-----|
| File reference | Type `@` to fuzzy-search project files |
| Path completion | Tab to complete paths |
| Multi-line | Shift+Enter (or Ctrl+Enter on Windows Terminal) |
| Images | Ctrl+V to paste (Alt+V on Windows), or drag onto terminal |
| Bash commands | `!command` runs and sends output to LLM, `!!command` runs without sending |

Standard editing keybindings for delete word, undo, etc. See [docs/keybindings.md](docs/keybindings.md).

### Questions from Volt

When a material preference cannot be discovered from the workspace, the built-in `request_user_input` tool opens a question panel in place of the editor. It is offered in Build and Plan sessions while a client that answers its questions is attached: the TUI, an RPC client, or a paired phone that accepts them. Print, JSON, and subagent runtimes do not expose it.

- Use the arrow keys to choose an option and Enter to answer. The recommendation appears first.
- Start typing to write your own answer, or press Ctrl+N to add notes to a selected option. Shift+Enter inserts a newline.
- Multi-question requests show a review step before submission. Shift+Tab goes back without losing drafts.
- Ctrl+S skips the entire request without selecting any default. Escape cancels the request and stops the current run.

Questions have no automatic timeout. Skipping is not consent or permission to expand the task; Volt should continue only within existing authorization, stating any reasonable assumptions. Your normal editor draft is restored when the panel closes, and submitted answers remain in the transcript. These shortcuts are configurable in [keybindings](docs/keybindings.md). Use `--exclude-tools request_user_input` to disable structured questions.

### Commands

Type `/` in the editor to trigger commands. [Extensions](#extensions) can register custom commands, [skills](#skills) are available as `/skill:name`, and [prompt templates](#prompt-templates) expand via `/templatename`.

| Command | Description |
|---------|-------------|
| `/login`, `/logout` | OAuth authentication |
| `/model` | Switch models |
| `/fast [on\|off]` | Toggle Fast mode or set it on or off, and remember the choice for new sessions |
| `/profile` | Show, switch, or create the active settings profile |
| `/scoped-models` | Enable/disable models for Ctrl+P cycling |
| `/settings` | Thinking level, theme, message delivery, transport |
| `/plan` | Enter read-only Plan mode |
| `/build` | Return to Build mode without activating a ready plan |
| `/plan-details` | Focus the plan panel (fullscreen: the plan pane), or open the checklist viewer in a smaller terminal |
| `/plan-close` | Discard a draft with confirmation, or close a completed or handed-off plan |
| `/resume` | Pick from previous sessions |
| `/clear` | Start a new session |
| `/name <name>` | Set session display name |
| `/session` | Show session info (store, ID, messages, tokens, cost) |
| `/usage` | Show remaining subscription quota and local reset times |
| `/lsp` | Inspect language-server health without starting servers; `/lsp restart` and `/lsp trace [path\|off]` manage recovery/tracing |
| `/tree` | Jump to any point in the session and continue from there |
| `/work` | Inspect work (background jobs, subagents, reviews, host actions, extension work): output, cancel, open, or resume |
| `/review [target] [options]` | Review uncommitted, branch, PR, or commit changes with independent verification |
| `/trust` | Save a [project trust decision](#project-trust) without changing the open conversation |
| `/fork` | Create a new session from a previous user message |
| `/clone` | Duplicate the current active branch into a new session |
| `/compact [prompt]` | Manually compact context, optional custom instructions |
| `/discard-stuck` | Discard a message Volt stopped while sending (it may or may not have reached the model), so later messages can run |
| `/copy` | Copy last assistant message to clipboard |
| `/export [file]` | Export session to HTML file |
| `/share` | Upload as private GitHub gist with shareable HTML link |
| `/reload` | Reload keybindings, extensions, skills, prompts, and context files (themes hot-reload automatically) |
| `/extensions` | Show extensions, enable or disable them, and edit their settings |
| `/store` | Search, inspect, install, remove, and update store packages |
| `/hotkeys` | Show all keyboard shortcuts |
| `/remote` | Manage daemon status, phone pairing, devices, workspaces, conversation workers, and policy |
| `/changelog` | Display version history |
| `/quit` | Quit volt |

`/usage` fetches quota status on demand for stored Anthropic Claude and OpenAI ChatGPT/Codex subscription logins. It ignores API keys, shows the active subscription provider first, and keeps successful provider results visible if another provider is unavailable. Results are cached briefly; Volt does not poll in the background.

Fast mode requests priority processing on supported OpenAI and OpenAI Codex models and may cost more. You can use `/fast` while the agent runs. It takes effect on the next model request, even within the same turn, without interrupting the current response or changing the thinking level. The footer shows `fast` while it is on.

Volt saves your choice in global settings or the active global profile. New sessions on supported models use that default. Resuming a session or switching branches restores that branch’s own setting. Review workflows inherit the current Fast setting for review inference and carry it into the fresh findings session.

### Keyboard Shortcuts

See `/hotkeys` for the full list. Customize via `~/.volt/agent/keybindings.json`. See [docs/keybindings.md](docs/keybindings.md).

**Commonly used:**

| Key | Action |
|-----|--------|
| Ctrl+C | Clear editor |
| Ctrl+C twice | Quit |
| Escape | Cancel/abort |
| Escape twice | Open `/tree` |
| Ctrl+L | Open model selector |
| Ctrl+P / Shift+Ctrl+P | Cycle scoped models forward/backward |
| Shift+Tab | Toggle Build / Plan mode |
| Alt+P | Switch focus between the conversation and the plan panel (fullscreen: the plan pane), or open and close the checklist viewer in a smaller terminal |
| Ctrl+Shift+T | Cycle thinking level |
| Ctrl+O | Collapse/expand tool output |
| Ctrl+T | Collapse/expand thinking blocks |
| Alt+J | Fullscreen with work tabs: switch to the next tab (`Main`, subagents, jobs). Otherwise open the work inspector |
| Alt+Shift+J | Open the work inspector (`/work`) |

### Message Queue

Submit messages while the agent is working:

- **Enter** queues a *steering* message, delivered after the current assistant turn finishes executing its tool calls
- **Alt+Enter** queues a *follow-up* message, delivered only after the agent finishes all work
- **Escape** aborts and restores queued messages to editor
- **Alt+Up** retrieves queued messages back to editor

On Windows Terminal, `Alt+Enter` is fullscreen by default. Remap it in [docs/terminal-setup.md](docs/terminal-setup.md) so volt can receive the follow-up shortcut.

Configure delivery in [settings](docs/settings.md): `steeringMode` and `followUpMode` can be `"one-at-a-time"` (default, waits for response) or `"all"` (delivers all queued at once). `transport` selects provider transport preference (`"sse"`, `"websocket"`, or `"auto"`) for providers that support multiple transports.

---

## Plan Mode

Plan mode makes the agent research the workspace with authorized read operations before it can submit a structured implementation checklist. Checklist outcomes can contain one level of executable substeps, with no arbitrary item target: the agent uses as many as the task requires while keeping unrelated work separate. Each outcome and substep has a text of at most 64 characters, which names it on one line wherever a checklist shows it, and an optional detail saying what must change and how it is verified. After an initial orientation pass, the agent creates a working draft early and maintains it as a compact, self-contained handoff artifact, explicitly naming the objective or review target, decision-driving findings, assumptions, and verification intent while refining the candidate implementation path whenever material evidence changes its understanding. Submitted titles, summaries, outcomes, and substeps must be sufficient for an executor that receives none of the planning transcript or prior discussion. Its research surface includes file and web inspection, non-mutating LSP queries, structured Git/GitHub inspection, and explicitly trusted MCP reads. The agent can also create and edit files inside the session's own [scratch directory](docs/settings.md#scratch-directories) with `write` and `edit`, for notes and drafts such as plan, pull request, or issue text; any other write is blocked, and scratch writes do not count as research. LSP rename/fix actions, unrestricted Bash, extension/custom tools, and unresolved operations remain blocked. Start it with `volt --plan`, `/plan`, or Shift+Tab. In Plan mode the editor's border takes the theme's `planMode` color and its label reads `PLAN · READ-ONLY`, and the transcript marks each switch between Build and Plan mode. Drafts and ready plans are stored on the active session branch and survive compaction, reconnects, and branch switching. When user feedback returns a researched ready plan to draft in the same conversation generation, including feedback queued during submission, the agent can revise and resubmit it without a redundant read; fresh Plan-mode entry, execution replanning, tree navigation, and restored drafts still require new research evidence.

At 129 columns by 24 rows and larger, regular mode shows a visible plan in a full-width panel directly above the editor, and the conversation keeps the terminal's full width. The panel opens when the agent creates its first working draft, so you can follow the plan as research revises it, and it never takes focus from the editor while the draft evolves; research before the first draft shows no panel. It takes at most 12 rows and at most a third of the terminal, less for a short plan, and gives up its rows first, down to none, when the editor and extension panels need them; Alt+P then leaves the keys with the editor, whose border says there is no room to show the plan. Use Alt+P to focus it: Up, Down, Page Up, and Page Down then scroll the plan, and Escape or Alt+P returns to the editor. While a plan executes, the panel follows the step being worked on. Scrolling it holds your place until the next step starts or, if you are still in the panel then, until you leave it. The fullscreen pane does not follow.

Fullscreen shows the plan beside the conversation instead, in a 48–72-column pane behind a divider that takes the theme's `planMode` color while the pane is focused, with the full-width footer below both; paging and search follow the focused pane. Panel and pane show only modeled lifecycle state: title, summary, progress, steps, notes, ready actions, and handoff target, with checklist items drawn as the planning tools' transcript cards draw them and each unfinished item's detail under its text; a draft or ready plan shows its whole hierarchy. A draft or ready plan leads with its summary, for review; once approved, the plan leads with its checklist and the summary follows, so approval and replanning return panel and pane to the top. During execution their header also names the current step, which stays in sight while the plan scrolls. When a resize closes the panel or pane, focus returns to the editor, or moves to the checklist viewer when the plan is ready. Smaller terminals show a compact status above the editor instead: a working draft lists its title and as many outcomes as the terminal's height allows, with its revision, and Alt+P or `/plan-details` opens the full plan, laid out as in the panel. During execution the status shows where the checklist is: the item being worked on, between the one finished before it and the one that follows, under the outcome it belongs to. A terminal shorter than 32 rows leaves the outcome out, and one shorter than 24 rows shows only the current item.

Repository inspection uses the native `inspect` tool, which executes fixed read operations directly without a shell. Supported operations cover `git status`, log/show/diff/blame, branches/tags/refs, plus `gh issue`, `gh pr`, and `gh search` reads. For example, the model can request `git.log` with literal arguments such as `["--oneline", "-20"]` or `gh.pr.view` with `["123", "--comments"]`. Each Git operation has a positive option grammar; unknown, negated, mutating, helper-enabling, pager, and output-file flags fail closed, while repository-configured fsmonitor, diff/textconv, hook, pager, and signature helpers are disabled. GitHub operations require the `gh` CLI and its normal host authentication, such as `gh auth login` performed by the user outside the agent tool call.

Authorization is host-owned and operation-sensitive: Plan selects a reusable research capability profile rather than trusting a tool’s name or a mode-specific safety flag. Volt checks the concrete arguments again after extension hooks, and successful read capabilities satisfy the research-before-submit gate. MCP tool trust is effective only after normal include/exclude filters, and restricted MCP calls refresh and revalidate exact-name trust, `readOnlyHint`, and risk immediately before invocation; protocol-level failures do not count as research. Returning to Build first awaits unrestricted eager/keep-alive MCP startup and restores direct tools from fresh metadata under the session’s tool policy. A future restricted mode can reuse this profile or grant a subset without changing tool definitions.

To abandon a draft in Plan or Build mode, wait for the run to finish, then press Alt+P and choose **Discard Draft**, or use `/plan-close`. Check the title and revision and choose **Discard Draft** to confirm. **Keep draft** (the default) or Escape cancels. Discarding keeps the conversation, plan history, and current mode. It does not run the plan or start a turn. `/build` alone keeps the draft.

Only drafts can be discarded this way. For a ready plan, choose **Change Plan** first. For an active plan, use `/plan` to return it to draft. If a draft blocked [a goal](docs/usage.md#goals), Alt+P lets you discard it without replacing the restored `/goal` command. Press Enter back in the editor to retry.

When the agent submits a plan, Volt offers exactly:

1. **Execute Plan** — return to Build mode and continue any remaining work in the current conversation.
2. **Execute Plan & Clear Context** — create and select a linked execution session containing the approved plan but none of the prior conversation.
3. **Change Plan** — return the ready plan to draft and focus the normal editor for feedback, keeping any text already there.

A ready plan is an approval checkpoint: nothing proceeds until you choose. Volt opens the chooser once the planning run settles, unless the editor already holds a draft, and keeps the plan's `◆ PLAN · READY` badge and the editor border's cue (Alt+P to choose the next step, Enter to send feedback) until you act. Alt+P opens the chooser again; its actions are a row of buttons chosen with Left and Right, while Up and Down scroll the plan. Text typed or pasted while the chooser is focused goes to the editor, and submitting it sends feedback that returns the plan to draft.

If a revised plan keeps only completed steps or substeps, it still needs your approval. Either execution choice marks it complete in Build mode with its evidence intact, without an **execute plan** card or another turn. **Execute Plan & Clear Context** still opens the linked conversation and marks the original plan as handed off.

Approval freezes the plan title, summary, outcome and substep text and detail, ordering, hierarchy, and scope. When work remains, the transcript shows an **execute plan** card with the approved checklist where execution starts. Approval covers all remaining checklist items: the agent continues after each verified item without asking for per-item confirmation, including routine implementation choices and debugging within the current unfinished outcome's scope. User pauses, genuine blockers, and required project or host approval gates still apply. During execution, the agent can update only executable leaf status and evidence with `update_plan_progress`; group outcome status is derived from its substeps. Volt enforces checklist order: only the earliest unfinished leaf may start, only one leaf may be active, and its `in_progress` start must commit before it can be completed. Completing that item and starting the next may share one update, but skipping items or completing several together is rejected. Evidence can still be edited or cleared on any leaf, and returning the current active leaf to `pending` pauses it without advancing. The plan view expands the active group while collapsing inactive execution groups, while ready-plan review shows the full hierarchy.

If implementation reveals that the scope must change, `request_replan` pauses implementation and returns the plan to a read-only draft without its approval metadata. Calls before it in the same response finish under the approval, and calls after it are held to Plan mode. The current run continues so the agent can gather fresh research, revise the plan, explain the reason and proposed changes in its summary, and submit it without a manual "go ahead" message. The ready-plan chooser then offers the same approval actions; implementation resumes only after you explicitly approve the submitted revision. Cancelling stops the run without automatically restarting planning. Replanning is also required to revisit completed work; completed leaves cannot be reopened through progress updates. Returning an active or ready plan to draft preserves completed work and evidence and resets active leaves to `pending`; after reapproval, execution resumes at the earliest unfinished item, if any. Historical snapshots remain readable, but an inconsistent current execution must be replanned; an inconsistent ready plan must go through **Change Plan** or feedback before reapproval. Switching to Build by itself never approves a ready plan, and explicit `!` shell commands remain available because Plan mode constrains agent tools rather than the host shell.

When execution completes, Volt posts a notice and closes the plan view, returning focus to the composer if the plan had it. Use Alt+P or `/plan-details` to reopen the completed checklist, even after resuming the conversation. Every group opens by default, with its numbered tasks and any recorded verification notes beneath the parent. The summary follows the checklist. Handed-off plans stay visible. Use **Close Plan** in the plan view or `/plan-close` to clear a completed or handed-off plan without removing it from session history.

---

## Sessions

Persisted sessions use a tree structure in SQLite. Each entry has an `id` and `parentId`, enabling in-place branching without creating another session. See [docs/session-format.md](docs/session-format.md) for storage and JSONL snapshot details.

### Management

Volt keeps the sessions of every working directory in one authoritative `sessions.sqlite` store in `~/.volt/agent/sessions/`, or in a custom session directory's own store. Live sessions are addressed by stable IDs. Listing, exact-ID resolution, continuation candidate selection, and remote discovery read materialized SQLite summaries without scanning transcripts. Deep search scans extracted searchable text one session at a time; its cost grows with searchable text and query complexity, and JavaScript regular expressions have no general runtime bound.

```bash
volt -c                  # Continue the most recent session of this directory
volt -r                  # Browse and select from past sessions
volt --no-session        # Ephemeral mode (don't save)
volt --name "my task"    # Set session display name at startup
volt --session <id|path> # Resume by partial ID, or import a JSONL snapshot by path
volt --fork <id|path>    # Fork by partial ID, or import a JSONL snapshot as a new session
```

Paths are one-time JSONL snapshot imports, never live session files. Imports require the current marked snapshot format.

Use `/session` in interactive mode to see the current store directory and session ID before reusing the ID with `--session <id>` or `--fork <id>`.

### Branching

**`/tree`** - Navigate the session tree in-place. Select any previous point, continue from there, and switch between branches. All history remains under the same session ID.

<p align="center"><img src="docs/images/tree-view.png" alt="Two branches in the same Volt session. One explores a custom separator for URL slugs, the other a length limit." width="720"></p>
<p align="center"><em><code>/tree</code> in Volt 0.9.2. Both follow-up questions branch from the same fix.</em></p>

- Search by typing, fold/unfold and jump between branches with Ctrl+←/Ctrl+→ or Alt+←/Alt+→, page with ←/→
- Filter modes (Ctrl+O): default → no-tools → user-only → labeled-only → all
- Press Shift+L to label entries as bookmarks and Shift+T to toggle label timestamps

**`/fork`** - Create a new session from a previous user message on the active branch. Opens a selector, copies the active path up to that point, and places the selected prompt in the editor for modification.

**`/clone`** - Duplicate the current active branch into a new session at the current position. The new session keeps the full active-path history and opens with an empty editor.

**`--fork <id|path>`** - Fork an existing session by partial ID. If the argument is a path, Volt imports that JSONL snapshot once as a new session in the current project.

### Compaction

Long sessions can exhaust context windows. Compaction summarizes older messages while keeping recent ones.

**Manual:** `/compact` or `/compact <custom instructions>`

**Automatic:** Enabled by default. Triggers on context overflow (recovers and retries) or when approaching the limit (proactive). Configure via `/settings` or `settings.json`.

Compaction is lossy for model context. The full history remains in the SQLite session tree; use `/tree` to revisit it. Customize compaction behavior via [extensions](#extensions). See [docs/compaction.md](docs/compaction.md) for internals.

---

## Settings

Use `/settings` to modify common options, or edit JSON files directly:

| Location | Scope |
|----------|-------|
| `~/.volt/agent/settings.json` | Global (all projects) |
| `.volt/settings.json` | Project (overrides global) |

Settings can define named profiles for switching workflows. Select one with `volt --profile development`, `VOLT_PROFILE=work`, or `defaultProfile` in settings, or use `/profile` during an interactive session to show, switch, or create profiles. Profiles overlay normal settings and resources, but do not isolate auth or sessions yet.

See [docs/settings.md](docs/settings.md) for all options.

### Project Trust

On interactive startup, volt asks before trusting a project folder that contains project-local settings, MCP server config, resources, or project `.agents/skills` and has no saved decision for the folder or a parent folder in `~/.volt/agent/trust.json`. Trusting a project allows volt to load `.volt/settings.json`, `.mcp.json`/`.volt/mcp.json`, and `.volt` resources, install missing project packages, and execute project extensions.

Before the trust decision, volt loads only context files, user/global extensions, and CLI `-e` extensions so they can handle the `project_trust` event. Project-local extensions, project package-managed extensions, and project settings are loaded only after the project is trusted. This split also applies when switching to a session from a different cwd whose trust has not been resolved in the current process.

Non-interactive modes (`-p`, `--mode json`, and `--mode rpc`) do not show a trust prompt. Without an applicable saved trust decision, they use `defaultProjectTrust` from global settings: `ask` (default) and `never` ignore those project resources, while `always` trusts them. Pass `--approve`/`-a` or `--no-approve`/`-na` to override project trust for one run.

If no extension or saved decision applies, `defaultProjectTrust` controls the fallback behavior. Set it to `"ask"`, `"always"`, or `"never"` in `~/.volt/agent/settings.json`, or change it with `/settings`.

`volt config` and package commands use the same project trust flow, except `volt update` never prompts. Pass `--approve` to trust project-local settings for one command or `--no-approve` to ignore them.

Use `/trust` in interactive mode to save a trust decision for this project or grant trust to its immediate parent folder. It writes only `~/.volt/agent/trust.json`. The conversation keeps its current trust while its worker holds it open, even if you quit and reattach.

- **Start fresh:** Run `volt` in this project without resuming to open a new conversation.
- **Keep the history:** For a saved conversation, detach all clients (including phones) and wait for the worker to [release it](docs/daemon.md#retention-and-background), normally after 30 idle minutes with no work running. Then run `volt -r` from your shell in this project and select the conversation. A `--no-session` conversation isn't saved for reopening.

In either case, Volt checks trust again. It uses the saved decision when trust is needed and no command-line override or extension decides first. If changing trust selects a different `sessionDir` in the project, use `volt -r --session-dir <original-directory>` to select the store containing the original history.

### Telemetry and update checks

Volt has two optional startup features:

- **Update check:** disabled unless `VOLT_LATEST_VERSION_URL` points to a JSON endpoint that returns the latest version metadata. Disable it with `VOLT_SKIP_VERSION_CHECK=1`.
- **Install/update telemetry:** disabled unless `VOLT_REPORT_INSTALL_URL` points to an endpoint that accepts the version ping. This setting also controls optional provider attribution headers for OpenRouter, Cloudflare, and direct NVIDIA NIM requests. Opt out by setting `enableInstallTelemetry` to `false` in `settings.json`, or by setting `VOLT_TELEMETRY=0`.

Use `--offline` or `VOLT_OFFLINE=1` to disable all startup network operations described here, including update checks, package update checks, and install/update telemetry.

---

## Context Files

Volt loads `AGENTS.md` (or `CLAUDE.md`) at startup from:
- `~/.volt/agent/AGENTS.md` (global)
- Parent directories (walking up from cwd)
- Current directory

Use for project instructions (`AGENTS.md`/`CLAUDE.md`), conventions, common commands. All matching files are concatenated.

Disable context file loading with `--no-context-files` (or `-nc`).

### System Prompt

Replace the default system prompt with `.volt/SYSTEM.md` (project) or `~/.volt/agent/SYSTEM.md` (global). Append without replacing via `APPEND_SYSTEM.md`.

---

## Customization

### Prompt Templates

Reusable prompts as Markdown files. Type `/name` to expand.

```markdown
<!-- ~/.volt/agent/prompts/review.md -->
Review this code for bugs, security issues, and performance problems.
Focus on: {{focus}}
```

Place in `~/.volt/agent/prompts/`, `.volt/prompts/`, or a [volt package](#volt-packages) to share with others. See [docs/prompt-templates.md](docs/prompt-templates.md).

### Skills

On-demand capability packages following the [Agent Skills standard](https://agentskills.io). Invoke via `/skill:name` or let the agent load them automatically.

```markdown
<!-- ~/.volt/agent/skills/my-skill/SKILL.md -->
# My Skill
Use this skill when the user asks about X.

## Steps
1. Do this
2. Then that
```

Place in `~/.volt/agent/skills/`, `~/.agents/skills/`, `.volt/skills/`, or `.agents/skills/` (from `cwd` up through parent directories) or a [volt package](#volt-packages) to share with others. See [docs/skills.md](docs/skills.md).

### Extensions

TypeScript modules that extend volt with custom tools, commands, keyboard shortcuts, event handlers, and UI that every client renders: the TUI, RPC clients, and the phone app.

```typescript
export const manifest = defineManifest({ id: "deploy", displayName: "Deploy" });

export default function (volt: ExtensionAPI) {
  volt.registerTool({ name: "deploy", ... });
  volt.registerCommand("stats", { ... });
  volt.on("tool_call", async (event, ctx) => { ... });
}
```

The default export can also be `async`. volt waits for async extension factories before startup continues, which is useful for one-time initialization such as fetching remote model lists before calling `volt.registerProvider()`.

**What's possible:**
- Custom tools (or replace built-in tools entirely)
- Specialized orchestration alongside native subagents and Plan mode
- Custom compaction and summarization
- Permission gates and path protection
- Dialogs, forms, status items, and panels
- Custom presentation of tool calls and messages
- Git checkpointing and auto-commit
- SSH and sandbox execution
- Custom integrations alongside native MCP support
- ...anything you can dream up

Place in `~/.volt/agent/extensions/`, `.volt/extensions/`, or a [volt package](#volt-packages) to share with others. See [docs/extensions.md](docs/extensions.md) and [examples/extensions/](examples/extensions/).

### MCP Servers

Volt can connect to Model Context Protocol (MCP) servers using native config files at `~/.volt/agent/mcp.json`, shared `~/.config/mcp/mcp.json`, trusted project `.mcp.json`, or trusted project `.volt/mcp.json`. Configured servers are exposed to the model through one `mcp` gateway tool for status, discovery/search, tool calls, resources, prompts, and cached large-output reads.

Restricted read profiles such as Plan require explicit per-server `trustedReads` configuration. Resource reads require `"resources": true`; tool reads require an exact tool name in `"tools"`, permission under normal include/exclude filters, fresh metadata with `readOnlyHint: true`, and no conflicting write/destructive classification. Volt refreshes and revalidates that evidence immediately before a restricted tool invocation. Server annotations alone never grant access, and prompts, auth/configuration, lifecycle management, and ambiguous calls remain unavailable. Returning to Build awaits unrestricted eager/keep-alive startup and rebuilds direct tools from fresh metadata before exposing the Build tool surface. See the MCP guide for an example and the full trust boundary.

HTTP/SSE MCP servers with `auth: { "type": "oauth" }` can be authenticated with `volt mcp auth <server>` for browser PKCE or `volt mcp auth-device <server>` for device-code auth. Tokens stay on the host in MCP auth storage.

See [docs/mcp.md](docs/mcp.md) for config format, trust rules, and current limitations.

### Themes

Built-in: `dark`, `light`. Themes hot-reload: modify the active theme file and volt immediately applies changes.

Place in `~/.volt/agent/themes/`, `.volt/themes/`, or a [volt package](#volt-packages) to share with others. See [docs/themes.md](docs/themes.md).

### Volt Packages

Bundle and share extensions, skills, prompts, and themes via npm, git, or local paths.

> **Security:** Volt packages run with full system access. Extensions execute arbitrary code, and skills can instruct the model to perform any action including running executables. Review source code before installing third-party packages.

```bash
volt install npm:@foo/volt-tools
volt install npm:@foo/volt-tools@1.2.3      # pinned version
volt install git:github.com/user/repo
volt install git:github.com/user/repo@v1  # tag or commit
volt install git:git@github.com:user/repo
volt install git:git@github.com:user/repo@v1  # tag or commit
volt install https://github.com/user/repo
volt install https://github.com/user/repo@v1      # tag or commit
volt install ssh://git@github.com/user/repo
volt install ssh://git@github.com/user/repo@v1    # tag or commit
volt remove npm:@foo/volt-tools
volt uninstall npm:@foo/volt-tools          # alias for remove
volt list
volt update                               # update volt and packages (skips pinned packages)
volt update --extensions                  # update packages only
volt update --self                        # update volt only
volt update --self --force                # reinstall volt even if current
volt update npm:@foo/volt-tools             # update one package
volt config                               # enable/disable extensions, skills, prompts, themes
```

Packages install to `~/.volt/agent/git/` (git) or `~/.volt/agent/npm/` (npm). Use `-l` for project-local installs (`.volt/git/`, `.volt/npm/`). Git `@ref` values are pinned tags or commits, and each pinned ref is its own package installed beside the repository's other refs; pinned packages are skipped by `volt update`, so to move a package to a new ref, `volt remove` the old ref and `volt install git:host/user/repo@new-ref`. Git packages install dependencies with `npm install --omit=dev` by default, so runtime deps must be listed under `dependencies`; when `npmCommand` is configured, git packages use plain `install` for compatibility with wrappers. If you use a Node version manager and want package installs to reuse a stable npm context, set `npmCommand` in `settings.json`, for example `["mise", "exec", "node@20", "--", "npm"]`.

Create a package by adding a `volt` key to `package.json`:

```json
{
  "name": "my-volt-package",
  "keywords": ["volt-package"],
  "volt": {
    "id": "my-volt-package",
    "displayName": "My Volt Package",
    "entry": "extensions/index.ts",
    "skills": ["./skills"],
    "prompts": ["./prompts"],
    "themes": ["./themes"]
  }
}
```

`id`, `displayName`, and `entry` declare the package's extension (its [manifest](docs/extensions.md#manifest)); a package with only skills, prompts, or themes leaves them out. Without a `volt` key, volt auto-discovers skills, prompts, and themes from conventional directories (`skills/`, `prompts/`, `themes/`).

See [docs/packages.md](docs/packages.md).

---

## Programmatic Usage

### SDK

```typescript
import { AuthStorage, createAgentSession, ModelRegistry, SessionManager } from "@hansjm10/volt-coding-agent";

const authStorage = AuthStorage.create();
const modelRegistry = ModelRegistry.create(authStorage);
const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
  authStorage,
  modelRegistry,
  agentMode: "plan",
});

await session.prompt("What files are in the current directory?");
```

`session.state` is a readonly detached runtime projection. Use `AgentSession` mutation methods rather than assigning state properties or mutating its tool/message arrays and pending-tool collections.

To open new, resumed, forked, or imported sessions and move clients between them, host them in a `ConversationHost`.

See [docs/sdk.md](docs/sdk.md) and [examples/sdk/](examples/sdk/).

### RPC Mode

For non-Node.js integrations, use RPC mode over stdin/stdout:

```bash
volt --mode rpc
```

RPC mode serves the Volt protocol (subscriptions by log position, a live lane, intents, and queries) as strict LF-delimited JSONL. Clients must split records on `\n` only. Do not use generic line readers like Node `readline`, which also split on Unicode separators inside JSON payloads.

See [docs/rpc.md](docs/rpc.md) for the protocol.

---

## Philosophy

Volt includes common coding-agent primitives in core while keeping project-specific workflows customizable. Use [extensions](#extensions), [skills](#skills), [prompt templates](#prompt-templates), and [volt packages](#volt-packages) to shape volt without forking it.

**Planning and delegation are first-class.** [Plan mode](#plan-mode) provides a restricted research and approval workflow, while [native subagents](docs/usage.md#subagents-mvp) provide isolated contexts for bounded delegation. Custom agents and extensions remain available for specialized orchestration.

**LSP provides semantic code intelligence.** Built-in navigation, refactoring, and best-effort edit/write diagnostics report structured outcomes and freshness. `/lsp` and the model's `lsp status` action inspect health without starting or installing servers; `volt lsp audit` summarizes persisted evidence offline. Native TypeScript requires >=7, with explicit consent for pinned global repair; Swift uses SourceKit-LSP with project-dependent coverage. See [LSP](docs/lsp.md).

**MCP stays explicit.** Native MCP support is available through `.mcp.json` or `.volt/mcp.json` and a single gateway tool; project MCP configs follow project trust and MCP server outputs are treated as untrusted data.

**Safety is host-controlled.** Volt does not put a permission popup in front of every tool call. Control capabilities with tool allowlists and exclusions, project trust, Plan mode's restricted research profile, and remote tool grants. Use a container or an extension when a workflow requires additional isolation or confirmation.

**Task tracking stays lightweight.** Plan mode tracks approved implementation steps. For standalone task management, use a TODO file or an extension.

**Shell work stays observable.** Native Bash and subagent calls support background jobs whose results the conversation keeps. Use `background: true`, then `jobs` to inspect, wait for, or cancel the work. Use tmux for terminals that must outlive a Volt runtime. See [Background jobs](docs/usage.md#background-jobs).

---

## CLI Reference

```bash
volt [options] [@files...] [messages...]
```

### Package Commands

```bash
volt install <source> [-l]     # Install package, -l for project-local
volt remove <source> [-l]      # Remove package
volt uninstall <source> [-l]   # Alias for remove
volt update [source|self|volt]   # Update volt and packages (skips pinned packages)
volt update --extensions       # Update packages only
volt update --self             # Update volt only
volt update --self --force     # Reinstall volt even if current
volt update --extension <src>  # Update one package
volt list                      # List installed packages
volt config                    # Enable/disable package resources
```

`volt config` and project package commands accept `--approve`/`--no-approve` to trust or ignore project-local settings for one command. `volt update` never prompts for project trust.

### Modes

| Flag | Description |
|------|-------------|
| (default) | Interactive mode |
| `-p`, `--print` | Print response and exit |
| `--mode json` | Output the conversation as protocol frames, one JSON line each (see [docs/json.md](docs/json.md)) |
| `--mode rpc` | RPC mode for process integration (see [docs/rpc.md](docs/rpc.md)) |
| `--plan` | Start the initial session in read-only Plan mode |
| `--export <in> [out]` | Export session to HTML |

### Remote Access over Iroh (Preview)

Remote access is served by the background daemon (`voltd`), which interactive Volt starts on demand to run its conversations; only devices you pair can connect. The host keeps provider credentials, files, tools, settings, sessions, state, and audit logs on the host machine, and the daemon's persistent Iroh identity means phones stay paired across restarts. In interactive Volt, `/remote` is the control center for daemon health, current-directory workspace registration, the worker hosting the current conversation, attached phones, QR pairing and revocation, registered workspaces, conversation workers, the tool policy of conversations phones open, and how long detached conversations stay open.

Copy-pastable happy path:

```bash
# Start the daemon and register a workspace.
volt daemon start
volt remote workspace add /path/to/repo --name volt

# Create a short-lived one-time pairing ticket (QR when stderr is a TTY).
volt remote pair --workspace volt

# Scan the QR in the Volt iOS app, then select the registered workspace.
```

See [Continue from your iPhone](docs/quickstart.md#continue-from-your-iphone) for requirements, pairing, and connection troubleshooting.

Interactive Volt runs every conversation in one of the daemon's conversation workers, starting the daemon when none runs, so a paired phone can join a conversation that is open in the terminal. Quitting the TUI leaves its conversations in their worker: idle ones stay open for 30 minutes by default, and quitting while a turn runs asks whether to stop the turn or leave it running in the background. `volt -c` or `volt -r` attaches to them again. See [Conversation workers](docs/daemon.md#conversation-workers).

See [the same session on an iPhone and in the terminal](docs/quickstart.md#continue-from-your-iphone).

Use `/remote` for interactive management, including registering Volt's current directory, QR pairing, confirmed device revocation, and explicit approval before a revoked identity can re-pair. Equivalent shell commands are:

```bash
volt daemon status                        # exits 0 when remote access is ready or the build has no phone transport
volt remote status                        # exits 0 only when phone transport is ready and relay access has no fault
volt remote clients                       # paired client JSON
volt remote revoke <node-id>              # revoke one client and close its connections
volt remote workspace add . --name volt
volt remote workspace remove volt
```

Security defaults and limitations:

- The default remote tool grant enables built-in `read,bash,edit,write,image_gen,display_image,present,video_read,web_search,web_fetch,grep,find,ls,inspect,lsp,subagent,subagent_registry,mcp,jobs,run_code,worktree` plus active tools registered by loaded extensions; `run_code` is active only while [`codeMode.enabled`](docs/code-mode.md#enabling-code-mode) is on, and `worktree` lets the agent move a phone-opened conversation into a Git worktree and back. The `coding` and `full` remote RPC presets use this default, so `image_gen` is enabled automatically when an OpenAI Codex model is selected. The global setting `remote.denyTools` takes named tools away from the conversations phones open; a phone that joins a conversation opened in the terminal uses that conversation's full local tool set.
- To allow final images with an explicit remote tool grant, include `present` separately from `display_image`. You can disable it for phone-opened conversations with `remote.denyTools`.
- Use `video_read` only with [trusted screen recordings](docs/usage.md#inspecting-screen-recordings) stored on the host. It runs FFprobe and FFmpeg locally and can send timestamped frames to the model. With `images.blockImages` enabled, only metadata is available. If you use an explicit tool grant, include `video_read` to allow it.
- Granting `bash`, `edit`, `write`, or `image_gen` can modify the host; `image_gen` can read and upload local reference images and write generated PNG files. Extension tools run code installed on the host and may do the same. Pair only devices you control.
- Pairing tickets are short-lived, one-time credentials. `volt remote pair` talks to the running daemon; it does not generate offline tickets from persisted state.
- Remote workspaces are selected by saved name, not arbitrary client-provided paths.
- Remote sessions do not bypass project trust. Saved workspace trust is honored; otherwise project resources run untrusted.
- Daemon files live under `~/.volt/agent/daemon/` (`state.json`, `audit.jsonl`, `voltd.log`, and conversation worker logs in `workers/`).
- Phone transport requires a Node.js npm package install or source checkout with the exact required `@hansjm10/volt-iroh` wrapper and its optional selected platform binding. `--omit=optional` installs cannot provide phone transport; Darwin x64 has no binding. `volt daemon status --json` reports `remoteTransport` (`starting`, `ready`, `degraded`, or `unavailable`) plus managed `relayCredential` access, and exits nonzero unless transport is ready and relay access is not expired, suspended, or pending reset, or the build has no phone transport (`native_binding_missing`); `volt remote status` exits nonzero even then. Standalone Node SEA builds intentionally do not bundle Iroh: their daemon runs for local clients and workers, with phone transport unavailable.

See [Background daemon](docs/daemon.md), [Iroh remote protocol v1](docs/iroh-remote-protocol.md), and [Security](docs/security.md#remote-access-over-iroh-preview).

### Print Mode Stdin

In print mode, volt also reads piped stdin and merges it into the initial prompt:

```bash
cat README.md | volt -p "Summarize this text"
```

### Model Options

| Option | Description |
|--------|-------------|
| `--provider <name>` | Provider (anthropic, openai, google, etc.) |
| `--model <pattern>` | Model pattern or ID (supports `provider/id` and optional `:<thinking>`) |
| `--profile <name>` | Apply a named settings profile (or set `VOLT_PROFILE`) |
| `--api-key <key>` | API key (overrides env vars) |
| `--thinking <level>` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `--models <patterns>` | Comma-separated patterns for Ctrl+P cycling |
| `--list-models [search]` | List available models |

### Session Options

| Option | Description |
|--------|-------------|
| `-c`, `--continue` | Continue most recent session |
| `-r`, `--resume` | Browse and select session |
| `--session <id\|path>` | Resume by partial session ID, or import a JSONL snapshot path |
| `--fork <id\|path>` | Fork by partial session ID, or import a JSONL snapshot as a new session |
| `--session-dir <dir>` | Directory containing the authoritative `sessions.sqlite` store |
| `--no-session` | Ephemeral mode (don't save) |
| `--name <name>`, `-n <name>` | Set session display name at startup |

### Tool Options

| Option | Description |
|--------|-------------|
| `--tools <list>`, `-t <list>` | Allowlist specific tool names across built-in, extension, and custom tools |
| `--exclude-tools <list>`, `-xt <list>` | Disable specific tool names across built-in, extension, and custom tools |
| `--no-builtin-tools`, `-nbt` | Disable built-in tools by default but keep extension/custom tools enabled |
| `--no-tools`, `-nt` | Disable all tools by default |

Available built-in tools: `request_user_input` (while a client that answers it is attached; not in subagents), `read`, `bash`, `jobs`, `edit`, `write`, `image_gen` (when an OpenAI Codex model is selected), `display_image` (progress images; not in subagents or text print mode, `volt -p`), `present` (1–5 [final images](docs/usage.md#final-images) in ordinary top-level Build turns), `video_read` (for models that accept image input), `web_search`, `web_fetch`, `grep`, `find`, `ls`, `inspect`, `lsp` (status remains available when disabled), `subagent` (when available), child-only `subagent_registry`, and `mcp` (when MCP servers are configured)

After verification, Volt can call `present` alone before one final reply with tools disabled. If the call fails, Volt can retry. `present` is unavailable in Plan mode, during approved plan execution or an active goal, in subagents, in text print mode, and in code-mode scripts. Use `--exclude-tools present` to disable it without hiding progress images.

### Resource Options

| Option | Description |
|--------|-------------|
| `-e`, `--extension <source>` | Load extension from path, npm, or git (repeatable) |
| `--no-extensions` | Disable extension discovery |
| `--skill <path>` | Load skill (repeatable) |
| `--no-skills` | Disable skill discovery |
| `--prompt-template <path>` | Load prompt template (repeatable) |
| `--no-prompt-templates` | Disable prompt template discovery |
| `--theme <path>` | Load theme (repeatable) |
| `--no-themes` | Disable theme discovery |
| `--no-context-files`, `-nc` | Disable AGENTS.md and CLAUDE.md context file discovery |

Combine `--no-*` with explicit flags to load exactly what you need, ignoring settings.json (e.g., `--no-extensions -e ./my-ext.ts`).

### Other Options

| Option | Description |
|--------|-------------|
| `--system-prompt <text>` | Replace default prompt (context files and skills still appended) |
| `--append-system-prompt <text>` | Append to system prompt |
| `--verbose` | Force verbose startup |
| `-a`, `--approve` | Trust project-local files for this run |
| `-na`, `--no-approve` | Ignore project-local files for this run |
| `-h`, `--help` | Show help |
| `-v`, `--version` | Show version |

### File Arguments

Prefix files with `@` to include in the message:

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

# Model with provider prefix (no --provider needed)
volt --model openai/gpt-4o "Help me refactor"

# Model with thinking level shorthand
volt --model sonnet:high "Solve this complex problem"

# Limit model cycling
volt --models "claude-*,gpt-4o"

# Read-only mode
volt --tools read,grep,find,ls -p "Review the code"

# Disable one extension or built-in tool while keeping the rest available
volt --exclude-tools ask_question

# High thinking level
volt --thinking high "Solve this complex problem"
```

### Environment Variables

| Variable | Description |
|----------|-------------|
| `VOLT_CODING_AGENT_DIR` | Override config directory (default: `~/.volt/agent`) |
| `VOLT_CODING_AGENT_SESSION_DIR` | Override the directory containing `sessions.sqlite` (overridden by `--session-dir`) |
| `VOLT_PACKAGE_DIR` | Override package directory (useful for Nix/Guix where store paths tokenize poorly) |
| `VOLT_PROFILE` | Apply a named settings profile |
| `VOLT_OFFLINE` | Disable startup network operations, including update checks, package update checks, and install/update telemetry |
| `VOLT_SKIP_VERSION_CHECK` | Skip the Volt version update check at startup |
| `VOLT_LATEST_VERSION_URL` | Enable hosted version checks against this JSON endpoint |
| `VOLT_REPORT_INSTALL_URL` | Enable hosted install/update telemetry against this endpoint |
| `VOLT_SHARE_VIEWER_URL` | Base URL for `/share` command viewer links |
| `VOLT_TELEMETRY` | Override install/update telemetry and provider attribution headers. Use `1`/`true`/`yes` to enable or `0`/`false`/`no` to disable. This does not disable update checks |
| `VOLT_OAUTH_CALLBACK_HOST` | Host the local OAuth callback server listens on during `/login` (default `127.0.0.1`) |
| `VISUAL`, `EDITOR` | External editor for Ctrl+G |

---

## Contributing & Development

See [CONTRIBUTING.md](../../CONTRIBUTING.md) for guidelines and [docs/development.md](https://github.com/volt-hq/Volt/blob/main/packages/coding-agent/docs/development.md) for setup, forking, and debugging.

---

## License

MIT

## See Also

- [@hansjm10/volt-ai](../ai): Core LLM toolkit
- [@hansjm10/volt-agent-core](../agent): Agent framework
- [@hansjm10/volt-tui](../tui): Terminal UI components
