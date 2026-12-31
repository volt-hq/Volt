# Changelog

## [0.10.1] - 2026-12-31

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Improvements

- **tui:** Automatic LSP checks now show a compact summary after edits and writes, with the full report available by expanding tool output. ([#2157](https://github.com/volt-hq/Volt/issues/2157))
- **tui:** Background job waits now show one job inline or a compact list with colored status dots and labels for subagents. ([#2153](https://github.com/volt-hq/Volt/issues/2153))
- **tui:** Volt now offers theme and TUI mode setup with Fullscreen recommended, and asks only new or unanswered questions after updates. ([#2152](https://github.com/volt-hq/Volt/issues/2152))
- **tui:** Volt now opens in fullscreen by default and keeps any saved preference for regular mode.
- **tui:** Bash tool cards no longer show the 50 KB truncation warning or its temporary log path.

### Fixes

- **extensions:** Extensions receive `model_select` when the conversation switches models but saving settings fails.
- **models:** Volt now defaults to Kimi K3.2 Flash for Moonshot AI outside China because Kimi K2.6 is no longer listed there.
- **tui:** Fixed the Build prompt border turning gray instead of keeping the `xhigh` color at `max` thinking.
- **tui:** New sessions remember the model you picked or cycled to even if you close the terminal while an extension handles the change.

## [0.10.0] - 2026-12-30

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Highlights

- Added native [drag-and-drop image attachments](https://volt-cli.dev/docs/usage/#editor-features) with an inline composer strip, inline user message images in the transcript, and a configurable high-quality image lightbox (`Alt+I`).
- Added [goals](https://volt-cli.dev/docs/usage/#goals): `/goal <objective>` has Volt work on an objective turn after turn until it is met, and `/goal` resumes the last one. ([#1728](https://github.com/volt-hq/Volt/issues/1728))
  Escape stops a goal, and messages you send steer it. A goal ends once its outcomes hold, or after 5 turns in a row without progress; it has no time or spending limit. An extension that registers a `/goal` command or an `update_goal` tool no longer loads.
- In fullscreen mode, click a job or review tab above the editor or press Alt+J to cycle through live subagent transcripts and other work, press Escape to return to the conversation, and use Alt+Shift+J to open the [work inspector](https://volt-cli.dev/docs/usage/#work). ([#1755](https://github.com/volt-hq/Volt/issues/1755), [#1756](https://github.com/volt-hq/Volt/issues/1756))
  In a fullscreen work tab, `c` asks before cancelling the work, `d` shows its details, and `f` pauses or follows the latest text.
- Added support for MCP servers of [protocol 2026-07-28](https://volt-cli.dev/docs/mcp/#protocol-versions), including those that no longer serve older clients. ([#993](https://github.com/volt-hq/Volt/issues/993))
  Volt asks each stdio and Streamable HTTP server for the new protocol and uses the older handshake with servers that do not offer it, so nothing has to be configured. Browser sign-in also checks which authorization server answered, a call refused for a missing OAuth scope names the scope, and structured tool results can be any JSON value. Stored MCP sign-ins keep working. The exception is an authorization server whose metadata names a different `issuer` than its own URL: Volt now refuses it, as RFC 8414 requires, and a stored sign-in there ends when its access token expires. The npm package installs 75 fewer dependencies.
- Added a [`display_image`](https://volt-cli.dev/docs/usage/#final-images) tool: the agent can show you up to five local images in the conversation instead of linking to their paths. ([#463](https://github.com/volt-hq/Volt/issues/463))
- Added Claude Opus 5.6 and Claude Sonnet 5.6 for Anthropic, OpenRouter, and Vercel AI Gateway, with low through max effort, [per-message effort](https://volt-cli.dev/docs/providers/#anthropic-per-message-effort), and mid-conversation tool changes on the Claude API.
  The Anthropic provider now defaults to Claude Opus 5.6.
- Added clickable controls, wheel scrolling, and pane focus across [fullscreen terminals](https://volt-cli.dev/docs/usage/#interactive-mode).
  - Plan Mode supports clicking either pane to focus it and clicking actions and hints directly.
  - Shared TUI controls (`ActionBar`, `Tabs`, `SelectList`, `SettingsList`, `MultiSelectList`, `TreeView`, and editor autocomplete), transcript summaries, tool cards, image attachment chips, footer model/fast/thinking items (with a popup thinking-level picker), work tabs, and the transcript viewer bar respond to clicks, and vertical lists support hover selection and mouse wheel scrolling.
  - Fullscreen search supports clickable previous, next, and close controls; the image lightbox supports clickable navigation/close, wheel stepping, and click-outside dismissal; the work inspector supports clickable rows, actions, and wheel scrolling; and the model selector, extension selector, and user input dialog support clickable choices, hover selection, and wheel scrolling.
- Added [`video_read`](https://volt-cli.dev/docs/usage/#inspecting-screen-recordings) so models that accept images can inspect trusted local recordings frame by frame with FFmpeg and FFprobe. ([#1986](https://github.com/volt-hq/Volt/issues/1986))

### Breaking Changes

- **sdk:** Custom `AgentSessionConfig.mcpManagerFactory` functions now return MCP diagnostics alongside the manager. ([#1884](https://github.com/volt-hq/Volt/issues/1884))
  Return `{ manager, diagnostics }` instead of a manager alone. If there is no manager, return `{ diagnostics }` with any load errors, or `{ diagnostics: [] }` instead of `undefined`.
- **remote:** Removed `remote.allowTools`: list the tools phones must not have in `remote.denyTools`, which `volt daemon status` and `/remote` now show. ([#1535](https://github.com/volt-hq/Volt/issues/1535))
  While a `remote.allowTools` is left anywhere in the global settings, a profile included, conversations a phone opens have no tools except Volt's own planning tools. The daemon log, `volt daemon status`, and `/remote` name each one. To move over:

  1. Delete `remote.allowTools` from `settings.json`, also under `profiles`.
  2. List the tools phones must not have in the global `remote.denyTools`.
  3. Run `volt daemon restart`.

  In `volt daemon status --json` and `volt remote status --json`, `remotePolicy` now holds `denyTools` and `toolsBlockedBy`, the paths of leftover settings, in place of `allowTools`. SDK callers of `resolveIrohRemoteRuntimeToolPolicy` pass `denyAll: true` for no tools, and `denyTools` for named ones, in place of `daemonAllowTools`.
- **remote:** Removed tool lists stored with a workspace; a workspace that still has one gives phones no tools until you remove it and add it again. ([#1536](https://github.com/volt-hq/Volt/issues/1536))
  Restart a daemon that is still running with `volt daemon restart`. The daemon log, `volt daemon status`, and `/remote` then name each workspace whose stored record still had a tool list. Conversations phones open there have no tools except Volt's own planning tools, also after you register the workspace again under the same name. To move over:

  1. List the tools phones must not have, in any workspace, in the global `remote.denyTools`, and run `volt daemon restart`.
  2. Run `volt remote workspace remove <name>`, which asks you to remove the workspace's managed worktrees first if it has any, then `volt remote workspace add <path> --name <name>`.

  In `volt daemon status --json` and `volt remote status --json`, a workspace no longer has `allowedTools`; a blocked one has `toolsBlocked: true`. For SDK callers, `upsertIrohRemoteWorkspace`, `selectIrohRemoteWorkspace`, and `IrohRemoteHostStateManager.upsertWorkspace` no longer take `allowTools`, `resolveIrohRemoteRuntimeToolPolicy` no longer takes `workspaceAllowTools`, and `IrohRemoteWorkspace` has `toolsBlocked` in place of `allowedTools`.
- **agent:** The `nextAction` and `requestBoundary` hooks of a conversation policy now receive messages shared with the conversation. ([#1464](https://github.com/volt-hq/Volt/issues/1464))
  Before, each hook was handed copies. A hook that edits the messages of its context, or keeps them for later, must copy them first, for example with `structuredClone`.
- **agent:** The `transformContext` hook of a conversation policy now receives messages shared with the conversation. ([#1597](https://github.com/volt-hq/Volt/issues/1597))
  Before, the hook was handed copies. The same holds for the `transformContext` option of `buildContext`. A hook must copy the messages before it changes them, for example with `structuredClone`.
- **remote:** The open issues list now includes each GitHub label's current repository color when available. ([#1445](https://github.com/volt-hq/Volt/issues/1445))
  Clients of the `issues` query must read each label as `{name, color?}` instead of a string. Use `name` for filtering. `color` is six hex digits without `#`; keep showing the label when the color is absent.

### Improvements

- **daemon:** The daemon audit log now records why an incoming phone connection failed before it was set up: a timeout, a close, a protocol mismatch, a TLS failure or another cause. ([#1007](https://github.com/volt-hq/Volt/issues/1007))
- **daemon:** `volt remote worktree list` (and `--json`) now shows which worktrees automatic cleanup keeps skipping, and why. ([#1460](https://github.com/volt-hq/Volt/issues/1460))
- **extensions:** Review engines, including engines Volt runs in a worker thread, can now report what their own model sessions used so reviews record complete token and cost totals. ([#1546](https://github.com/volt-hq/Volt/issues/1546), [#1547](https://github.com/volt-hq/Volt/issues/1547))
- **extensions:** Extensions can start the standard review with streamlined verification through `ctx.reviews.start`.
- **goals:** A goal now goes on after a failed turn, after a restart or crash once its conversation is opened again, and in the background, where it keeps its conversation open and the computer awake; quitting Volt asks whether to stop it or leave it running. ([#1692](https://github.com/volt-hq/Volt/issues/1692))
- **goals:** The terminal now shows a goal's progress in the composer and in cards, and the turn-done alert and the phone notification come once, when the goal ends. ([#1693](https://github.com/volt-hq/Volt/issues/1693))
- **goals:** Interrupted /goal checks now reuse verified findings when retried in the same conversation. ([#1911](https://github.com/volt-hq/Volt/issues/1911))
- **goals:** /goal final checks now show live activity, elapsed time, completed inspections and cost when available. ([#1912](https://github.com/volt-hq/Volt/issues/1912))
- **goals:** Final checks for `/goal` now show the verdict and next step separately from saved edits and outcome totals, distinguishing reopened work from new requirements. ([#1913](https://github.com/volt-hq/Volt/issues/1913))
- **images:** Replaced Jimp with native `@hansjm10/volt-image` for off-thread image resizing and PNG conversion, enabling local static WebP resizing.
- **mcp:** An MCP server's limit of 4 calls at once, or its `maxConcurrentCalls`, now covers the agent's own tool calls and resource and prompt reads as well as calls from scripts. ([#1026](https://github.com/volt-hq/Volt/issues/1026))
- **mcp:** MCP tool calls in one response now run at the same time as each other and as other tool calls, at most 4 per server or its `maxConcurrentCalls`. ([#1632](https://github.com/volt-hq/Volt/issues/1632))
- **mcp:** MCP discovery results use compact summaries, and gateway calls show progress and errors in the same transcript row.
  Expand a row to see the exact target and the complete result.
- **mcp:** Tools offered with directTools now use the same compact transcript cards as MCP gateway calls, and show their progress in one row.
- **remote:** Set `remote.relay` to `"testflight"` to pair a computer with [TestFlight builds](https://volt-cli.dev/docs/iphone/#pair-a-testflight-build) of the iOS app; `/remote` and `volt remote status` now name the relay environment in use and say how to move a computer that is already enrolled in another. ([#444](https://github.com/volt-hq/Volt/issues/444))
- **remote:** Set `remote.denyTools` to take named tools, extension tools included, away from conversations a paired phone opens. ([#1534](https://github.com/volt-hq/Volt/issues/1534))
- **remote:** A paired phone reconnects without waiting for the computer to save its state file, even when the disk is full. ([#1644](https://github.com/volt-hq/Volt/issues/1644))
- **remote:** A paired phone that missed more than 100 entries of a conversation reconnects faster: it gets the newest 100 instead of all it missed, and loads older ones when you ask. ([#977](https://github.com/volt-hq/Volt/issues/977))
- **remote:** A paired device can now replace a review's findings chat that was deleted or moved to another folder, without re-running the review. ([#1410](https://github.com/volt-hq/Volt/issues/1410))
- **remote:** A paired phone can also ask for a checkout's recent commits before it opens a conversation, in a trusted project. ([#1569](https://github.com/volt-hq/Volt/issues/1569))
- **remote:** A paired phone can ask for a checkout's base branches before it opens a conversation. ([#1390](https://github.com/volt-hq/Volt/issues/1390))
- **remote:** A paired phone can take back one message it or another client queued; the others stay queued and the run goes on. ([#2135](https://github.com/volt-hq/Volt/issues/2135))
  Protocol clients: `withdraw_queued` takes an optional `clientMessageId` and is available to paired devices with one.
- **remote:** A paired phone is now told where each run starts, so it can group a finished turn apart from the run that follows it. ([#1242](https://github.com/volt-hq/Volt/issues/1242))
- **remote:** A paired phone is told which repository in the workspace each worktree was made from. ([#108](https://github.com/volt-hq/Volt/issues/108))
- **remote:** A phone app that speaks another protocol version than the computer now gets a stable `protocol_mismatch` answer with the versions Volt accepts, instead of a generic error, so it can say which side to update. ([#416](https://github.com/volt-hq/Volt/issues/416))
- **remote:** Updated phone connections to Iroh 1.7, which prefers hybrid post-quantum key exchange when both devices support it ([#2125](https://github.com/volt-hq/Volt/issues/2125)).
- **review:** A review appears in the job list as soon as you start it, shows each step while it captures what it reviews, and can be cancelled then, also from a phone; you can go on typing meanwhile. ([#1667](https://github.com/volt-hq/Volt/issues/1667))
  An extension now learns from `ended`, and no longer from `ctx.reviews.start` rejecting, that a target could not be reviewed: `ended` resolves with `failed` and the reason. A review whose capture fails or is cancelled leaves no run record.
- **review:** When you start a review from the `/review` form, an option that an extension's engine marks as a model now lists your models to pick from, so you no longer type the name by hand. ([#1671](https://github.com/volt-hq/Volt/issues/1671))
- **review:** Opening a review's result, listing reviews, recording a finding's outcome and exporting review feedback are much faster in a long conversation. ([#1750](https://github.com/volt-hq/Volt/issues/1750))
- **review:** A Swarm review's record now shows the tokens and estimated cost of its workers, clustering and verifiers. ([#875](https://github.com/volt-hq/Volt/issues/875))
- **review:** Reviews of uncommitted changes start sooner, since the working tree is captured once instead of twice.
- **sessions:** Opening a long conversation now takes less memory and time while its history loads. ([#1462](https://github.com/volt-hq/Volt/issues/1462), [#1465](https://github.com/volt-hq/Volt/issues/1465))
- **subagents:** A subagent's progress now shows the short description of the shell command it runs instead of the command itself. ([#1756](https://github.com/volt-hq/Volt/issues/1756))
- **tools:** Finding files by a path pattern such as src/**/index.ts stops once it has the results asked for, instead of going through every match. ([#1645](https://github.com/volt-hq/Volt/issues/1645))
  Edits of large files also take less work, since what changed is worked out once instead of twice.
- **tools:** The card of a command or script shows its description while the command is still being written, in new and resumed conversations. ([#1768](https://github.com/volt-hq/Volt/issues/1768))
- **tui:** Compatible interactive terminals now share a renderer by default to reduce memory use when several terminals are open. Set `VOLT_SHARED_UI=0` to run each UI separately.
- **tui:** Fullscreen mode now highlights clickable buttons and links on hover and shows a pointing hand in supported terminals. ([#2119](https://github.com/volt-hq/Volt/issues/2119))
- **tui:** Click the agent count on the fullscreen editor border or press Alt+A to choose a live subagent without moving the conversation. ([#2005](https://github.com/volt-hq/Volt/issues/2005))
  Finished runs leave the picker immediately, but a transcript you’re reading stays open. Use `/work` to revisit recent runs.
- **tui:** A terminal that shows a long, compacted conversation uses less memory: output that a compaction took out of view is loaded only when `/tree` goes back to it. ([#1463](https://github.com/volt-hq/Volt/issues/1463))
- **tui:** In regular mode, the plan now shows in a panel above the editor instead of in a side pane, so the transcript keeps the terminal's full width. ([#1634](https://github.com/volt-hq/Volt/issues/1634))
- **tui:** In regular mode, the plan panel now follows the step being worked on, and scrolling it holds your place until the next step starts. ([#1679](https://github.com/volt-hq/Volt/issues/1679))
- **tui:** A terminal uses less memory in a conversation with many pasted images, background jobs, or subagents. ([#1738](https://github.com/volt-hq/Volt/issues/1738))
- **tui:** A background subagent now shows as one subagent row under its short description in the footer and in /work, instead of as a job. ([#1753](https://github.com/volt-hq/Volt/issues/1753))
- **tui:** Volt uses less of the processor, and sends less to the terminal, while it works. ([#1787](https://github.com/volt-hq/Volt/issues/1787))
- **tui:** Discard a draft plan before starting a goal without leaving the conversation. ([#1990](https://github.com/volt-hq/Volt/issues/1990))
- **tui:** Unnamed goal conversations show their objective in /resume and --resume when there is no user message. ([#1993](https://github.com/volt-hq/Volt/issues/1993))
- **tui:** The card of a script now counts characters while the script is written, shows running details only after one second, and says when a script did not run. ([#2118](https://github.com/volt-hq/Volt/issues/2118))
- **tui:** Replaced the half-block loading and setup art with a 2x4 Unicode Braille animation system and snap-synced status pulse, with reduced-motion and NO_COLOR support.
- **tui:** Replaced the half-block startup header lockup with a responsive 2x4 Braille Volt lockup, side-by-side bolt header, and subtle reveal and idle sheen animation.
- **tui:** Prompts, `!` commands, thinking blocks, tool calls, folded turns, plans, `/work` and progress bars now use Braille marks: a ring waits and an orbiting arc runs.
  A rule and bold text set off each of your prompts. The orbit holds still under `REDUCE_MOTION`. Text selected by the terminal itself includes a prompt's rule and the mark on the first line of a prompt or command.
- **tui:** Compact routine tool calls and short thinking blocks into adjacent rows, with error previews and expandable output. ([#2140](https://github.com/volt-hq/Volt/issues/2140))
- **tui:** Four centered Braille dots now mark success so consecutive tool calls and completed steps are easier to distinguish.
- **tui:** Added a color wipe of the composer border when switching between Build, Plan, and Bash, and replaced the working spinner with the mode's color traveling through "Working...".
- **tui:** Once a plan is approved, the plan pane and Plan Details show its checklist above the summary, and while it executes their header names the current step, which stays in sight as the plan scrolls.
- **tui:** Moved inline terminal image rendering out-of-band on @hansjm10/volt-image with native multi-format support (PNG, JPEG, GIF, WebP, BMP) and faster Sixel/Kitty scrolling.
- **tui:** The plan pane and Plan Details now render a plan's summary as Markdown, with section headings, lists, tables and highlighted code, and style inline code in checklist items.
- **tui:** Shell commands run with `!` or `!!` keep how long they took after a redraw, a reload, or a resumed session, and paired phones receive it too. ([#945](https://github.com/volt-hq/Volt/issues/945))
- **tui:** Switching between Plan and Build mode several times in a row now updates one transcript divider instead of adding a line per switch, and the Build mode divider uses the theme's accent color.
- **tui:** Images the agent selects with `present` stay with the final reply when a turn folds, even after you reopen the conversation.
- **tui:** Added dedicated button surface theme tokens (`buttonBg`, `buttonHoverBg`) and shared inline row and list-window primitives.
  - Built-in dark and light themes now define dedicated `buttonBg` and `buttonHoverBg` tokens (optional for custom themes, falling back to `userMessageBg` and `selectedBg`) and distinct light-theme `borderAccent` contrast.
  - `@hansjm10/volt-tui` exposes `buildInlineRow`, `wrapInlineRows`, `buildSplitInlineRow`, and `ListWindow` to unify inline button layout and sticky list scrolling across TUI and coding-agent components.
- **tui:** The Windows npm installer now reduces memory use by removing a waiting Node process from each shared terminal.
- Showing a long open conversation again and loading a page of a phone's sessions are now faster. ([#1643](https://github.com/volt-hq/Volt/issues/1643))
  For SDK hosts, `HostedConversation.listSessions` now takes a page (`{ start, limit? }`) before its options and returns `{ sessions, hasMore }`.
- A custom model can set long-context prices with `cost.tiers`, and a request above the threshold is priced by them. ([#235](https://github.com/volt-hq/Volt/issues/235))
- An edit call with several invalid replacements now reports all of them at once, so the agent can correct the call in one retry. ([#117](https://github.com/volt-hq/Volt/issues/117))
- Every OpenAI Codex response now records in the session whether its request could continue the previous one, and the reason when it could not. ([#148](https://github.com/volt-hq/Volt/issues/148))
- Long conversations use less memory when no extension changes the context sent to the model. ([#1597](https://github.com/volt-hq/Volt/issues/1597))
- Volt allocates less memory while the agent works in a long conversation. ([#1464](https://github.com/volt-hq/Volt/issues/1464))
- Volt now warns once when the prompt cache stops growing with the conversation, and says how many tokens were sent uncached. ([#148](https://github.com/volt-hq/Volt/issues/148))

### Fixes

- **agent:** Fixed Codex rejecting text prompts when the `present` image tool was enabled.
- **agent:** Queued messages no longer wait behind an extra final reply after an error or cancellation.
  Presented images keep their captions when extensions change the result, and later requests replay the original tool selection independently of gallery contents.
- **agent:** Background jobs started by a new prompt after a final image reply now notify the conversation, even when that reply needed recovery.
  Provider history keeps tools disabled for final replies retried after truncation. SDK tools named `present` keep their own result details.
- **agent:** Retrying a final reply after reopening and compacting a session keeps tools disabled until the next prompt.
  A failed `present` call no longer leaves a gallery in the folded reply when an extension changes the result to look successful.
- **agent:** Volt now stops runaway whitespace in tool arguments and retries once per turn when retries are enabled and an attempt remains. ([#2117](https://github.com/volt-hq/Volt/issues/2117))
- **ai:** When your ChatGPT usage limit is used up, a Codex model now says so and when to try again, instead of showing raw JSON. ([#1729](https://github.com/volt-hq/Volt/issues/1729))
- **ai:** Long Codex conversations no longer need a manual retry when a connection expires between turns. ([#1998](https://github.com/volt-hq/Volt/issues/1998))
- **code-mode:** Fixed code mode using another conversation's terminal IDs for commands or client identity for tool hooks. ([#1957](https://github.com/volt-hq/Volt/issues/1957))
- **coding-agent:** Volt no longer resends images during cache refreshes or compaction after you turn on Block images. ([#1959](https://github.com/volt-hq/Volt/issues/1959))
- **coding-agent:** Fixed idle waits that stalled after an extension handled a prompt or you withdrew queued messages. ([#2103](https://github.com/volt-hq/Volt/issues/2103))
- **compaction:** The file lists of a compaction or branch summary now name the files that read, write and edit calls touched: the path an extension changed a call to, and no call that was blocked. ([#1786](https://github.com/volt-hq/Volt/issues/1786))
- **daemon:** Opening a new conversation with an id its store already has is refused as an existing conversation, not as a failed open. ([#1187](https://github.com/volt-hq/Volt/issues/1187))
- **daemon:** On Windows, closing the terminal that started the daemon no longer ends the daemon and your conversations. ([#1237](https://github.com/volt-hq/Volt/issues/1237))
- **daemon:** On Windows, a normal terminal can now use a daemon that an Administrator terminal started, and no other account on the computer can open its control pipe. ([#1238](https://github.com/volt-hq/Volt/issues/1238))
- **daemon:** Removing a worktree with `--force` now works while a program still writes in it, and a paired phone no longer opens a conversation in what is left of a removed worktree. ([#1627](https://github.com/volt-hq/Volt/issues/1627))
- **daemon:** A phone connection that closes before it is used is now recorded in the daemon audit log as its own event, so it no longer looks like a handshake timeout or keeps a real one from being recorded in full. ([#1646](https://github.com/volt-hq/Volt/issues/1646))
- **daemon:** Removing or cleaning up the worktree a pull-request review was started from no longer breaks the review, and cleanup no longer keeps that worktree because of the review. ([#1687](https://github.com/volt-hq/Volt/issues/1687))
- **daemon:** A `volt daemon` or `volt remote` command followed by `--help` or `-h` now prints help instead of running, and `volt daemon` commands that take no arguments refuse any they do not know. ([#1705](https://github.com/volt-hq/Volt/issues/1705))
- **daemon:** When the daemon stops or restarts while a terminal opens a conversation, the terminal now stays open and goes back to the conversation it was in, and the daemon stops within seconds instead of 90. ([#1814](https://github.com/volt-hq/Volt/issues/1814))
- **daemon:** After you rename or move a project folder, volt -r and /resume open its conversation in the folder you confirm right away, instead of refusing it or running it in the folder that is gone. ([#1849](https://github.com/volt-hq/Volt/issues/1849))
- **daemon:** A volt --no-session terminal started with --approve or --no-approve no longer carries that answer into other projects you resume: their own trust decision or question applies. ([#1868](https://github.com/volt-hq/Volt/issues/1868))
- **daemon:** Fixed a lost connection when switching conversations while a search or another request was still in flight. ([#2007](https://github.com/volt-hq/Volt/issues/2007))
- **daemon:** Removed worktree conversations no longer reopen in a replacement checkout with the same name. ([#2036](https://github.com/volt-hq/Volt/issues/2036))
- **daemon:** Forced worktree removal no longer deletes unrelated folders or locked checkouts when Git refuses removal. ([#2079](https://github.com/volt-hq/Volt/issues/2079))
- **daemon:** A conversation can be opened again when an extension's `session_shutdown` handler kept it from closing; before, opening it hung until the daemon was restarted. ([#1490](https://github.com/volt-hq/Volt/issues/1490))
- **daemon:** A pull request review started from a phone now gets its own worktree while another conversation works in the matching one. ([#1458](https://github.com/volt-hq/Volt/issues/1458))
- **daemon:** A refused worktree removal no longer shows the title of a conversation stored in another session directory. ([#1480](https://github.com/volt-hq/Volt/issues/1480))
- **daemon:** A refused worktree removal now says what holds the worktree. ([#1459](https://github.com/volt-hq/Volt/issues/1459))
- **daemon:** An agent that enters a worktree another conversation is using, such as an open pull request review, is now told that both share one checkout. ([#1458](https://github.com/volt-hq/Volt/issues/1458))
- **daemon:** Outside the daemon, an agent that enters a worktree another conversation is using is now told to create its own with git worktree add, instead of an action that fails there. ([#1482](https://github.com/volt-hq/Volt/issues/1482))
- **daemon:** Revoking a phone now stops its running turn at once, as does unregistering its workspace, when the worker that runs it is already shutting down for another reason; before, the turn could go on for up to 60 seconds. ([#1495](https://github.com/volt-hq/Volt/issues/1495))
- **daemon:** Stopping or restarting the daemon no longer takes five extra seconds and logs an error when the computer has no relay access. ([#1586](https://github.com/volt-hq/Volt/issues/1586))
- **daemon:** Volt starts again after you stop or restart the daemon while a conversation is stuck; before, the stuck conversation could keep it from starting until you ended its process by hand. ([#1616](https://github.com/volt-hq/Volt/issues/1616))
- **daemon:** Worktree cleanup now logs each result once, and no longer calls every skipped worktree dirty. ([#1460](https://github.com/volt-hq/Volt/issues/1460))
- **daemon:** `worktree exit` no longer hangs when a finished subagent does not close; it keeps the worktree and says why. ([#1481](https://github.com/volt-hq/Volt/issues/1481))
- **daemon:** `worktree exit` now removes a worktree whose subagents have finished. ([#1459](https://github.com/volt-hq/Volt/issues/1459))
- **docs:** The usage guide now explains that displaying a local image can also send it to the model and how to prevent that. ([#1899](https://github.com/volt-hq/Volt/issues/1899))
- **extensions:** A change an extension's tool_call hook makes to a tool call's input now takes effect: the tool runs with the changed input, where it used to run the original. ([#1780](https://github.com/volt-hq/Volt/issues/1780))
- **extensions:** Notices and errors from an extension's session_start handler now show in the terminal when Volt starts and after /reload, /clear and /resume, where they used to be lost. ([#1803](https://github.com/volt-hq/Volt/issues/1803))
- **extensions:** In JSON mode, what an extension says in its session_start handler, and an error it throws there, is now in the output, at start and after the extension moves the run to another session. ([#1807](https://github.com/volt-hq/Volt/issues/1807))
- **extensions:** The sandbox example extension installs a current sandbox runtime and no longer pulls in the Zod release flagged by npm audit. ([#1473](https://github.com/volt-hq/Volt/issues/1473))
- **goals:** Fixed /goal final checks failing when the model calls a tool instead of summarizing its work. ([#1910](https://github.com/volt-hq/Volt/issues/1910))
- **goals:** Fixed /goal final checks underreporting token usage and cost when compacting context or retrying a summary. ([#1917](https://github.com/volt-hq/Volt/issues/1917))
- **goals:** Fixed /goal sometimes reporting completion without checking the agent's last edits or commands. ([#1940](https://github.com/volt-hq/Volt/issues/1940))
- **goals:** A /goal final check no longer completes the goal or reopens an outcome if a file it cited changes before the result is saved. ([#2011](https://github.com/volt-hq/Volt/issues/2011))
- **goals:** A /goal final check no longer counts if a file it relied on being absent appears before the verdict is saved. ([#2029](https://github.com/volt-hq/Volt/issues/2029))
- **goals:** /goal rechecks complete local searches and directory listings cited by a finding before accepting the final verdict. ([#2040](https://github.com/volt-hq/Volt/issues/2040))
- **installer:** Fixed standalone archive layout handling in the macOS, Linux, and Windows installers. ([#1461](https://github.com/volt-hq/Volt/issues/1461))
- **jobs:** A cancelled background job now keeps what it printed, in `/work`, the `jobs` tool and its card, instead of an internal error. ([#1594](https://github.com/volt-hq/Volt/issues/1594))
- **lsp:** LSP diagnostics now point agents to the project's build or type check when a file exceeds the diagnostic limit. ([#1937](https://github.com/volt-hq/Volt/issues/1937))
- **mcp:** A prompt is no longer held back while Volt lists an MCP server's tools, resources or prompts, signs in to an MCP server, or looks up subscription usage, pull requests, issues or a command's argument completions. ([#1648](https://github.com/volt-hq/Volt/issues/1648))
- **mcp:** Queued MCP requests no longer reconnect a server after you disconnect it, disable it, or reload Volt. ([#1956](https://github.com/volt-hq/Volt/issues/1956))
- **mcp:** MCP discovery now respects each server's concurrency limit, including during startup and refresh. ([#1965](https://github.com/volt-hq/Volt/issues/1965))
- **mcp:** Interrupted MCP refreshes no longer replace the saved catalog or mark the server ready. ([#1966](https://github.com/volt-hq/Volt/issues/1966))
- **mcp:** MCP discovery no longer shows tools from a previous configuration when a server is unavailable. ([#1975](https://github.com/volt-hq/Volt/issues/1975))
- **mcp:** Local MCP servers no longer show another project's tools when they start in different folders. ([#1984](https://github.com/volt-hq/Volt/issues/1984))
- **mcp:** A paired phone's MCP tool, resource and prompt lists no longer show part of a host path when a long description is shortened inside it. ([#1452](https://github.com/volt-hq/Volt/issues/1452))
- **mcp:** Volt now reports a failed MCP disconnect as an error instead of a successful call.
- **mcp:** MCP search and list results in a conversation no longer show a paired phone part of a host path when a description is shortened inside it. ([#1506](https://github.com/volt-hq/Volt/issues/1506))
- **mcp:** MCP search summaries no longer end in a broken character when a long tool description is cut inside an emoji or other supplementary character.
- **mcp:** Text an extension hook removes from an MCP result no longer stays in the card's collapsed line.
- **plan:** When an agent stops an approved plan to replan, changes it asks for later in the same response no longer run, and file edits it asked for before are no longer refused. ([#1647](https://github.com/volt-hq/Volt/issues/1647))
- **plan:** Approving a fully completed checklist now finishes the revised plan without starting another turn. ([#1991](https://github.com/volt-hq/Volt/issues/1991))
- **plan:** A replan with a long reason in a non-Latin script no longer shows as a generic tool card on a paired phone. ([#1252](https://github.com/volt-hq/Volt/issues/1252))
- **plan:** Large plans no longer show as a generic tool card on a paired phone, and an expanded plan card lists more of a long checklist. ([#1252](https://github.com/volt-hq/Volt/issues/1252))
- **remote:** Paired clients can now list changed files and line counts while a review runs, even after reconnecting. ([#1449](https://github.com/volt-hq/Volt/issues/1449))
- **remote:** The security guide now says which host paths a paired phone still sees, and that path redaction does not keep them secret from it. ([#1582](https://github.com/volt-hq/Volt/issues/1582))
- **remote:** Registering a second folder under a workspace name that is in use is now refused and no longer replaces the first folder. ([#1639](https://github.com/volt-hq/Volt/issues/1639))
- **remote:** `volt remote workspace add` without `--name` now gives a second folder of the same name its own name, such as `api-2`. ([#1669](https://github.com/volt-hq/Volt/issues/1669))
  It refuses a managed worktree, as **Register current directory** in `/remote` does: use the parent workspace. **Register current directory** now shares a workspace that was registered for this computer only.
- **remote:** `volt remote pair` now gives a second folder of the same name its own name, such as `api-2`, and pairs with it. ([#1670](https://github.com/volt-hq/Volt/issues/1670))
  In a managed worktree that no registered workspace contains it is refused: pair with the parent workspace.
- **remote:** `volt remote pair` no longer prints a ticket for the old relay when `remote.relay` names another relay environment and only a daemon restart is missing: it asks for `volt daemon restart` first. ([#1720](https://github.com/volt-hq/Volt/issues/1720))
- **remote:** `volt remote pair` now ends when a phone that is already paired scans its code, and the code then works for no other phone. ([#1727](https://github.com/volt-hq/Volt/issues/1727))
- **remote:** /remote now counts only clients attached to the current conversation. ([#2033](https://github.com/volt-hq/Volt/issues/2033))
- **remote:** A paired phone no longer sees folder names of the parent checkout of a worktree when a file path reaches it through `..`. ([#1552](https://github.com/volt-hq/Volt/issues/1552))
- **remote:** A paired phone no longer sees the workspace's host path when a command quotes or escapes it, when one field holds two paths, or when Git Bash on Windows spells it. ([#1579](https://github.com/volt-hq/Volt/issues/1579))
  On Windows, a workspace that is a whole drive no longer puts `/workspace` into code comments, HTML tags and other text with a slash.
- **remote:** A paired phone no longer loses a conversation or a list when a text in it was cut inside an emoji. ([#1575](https://github.com/volt-hq/Volt/issues/1575))
- **remote:** A paired phone's transcript no longer shows a call's arguments when they fail validation. ([#1456](https://github.com/volt-hq/Volt/issues/1456))
- **remote:** On macOS and Linux, a paired phone no longer sees the workspace's host path when text spells it with escaped slashes. ([#1529](https://github.com/volt-hq/Volt/issues/1529))
- **remote:** On Windows, a paired phone no longer sees the workspace's host path when text escapes its slashes, nests it in JSON or mixes slashes and backslashes. ([#1551](https://github.com/volt-hq/Volt/issues/1551))
- **remote:** On Windows, a paired phone no longer sees the full path of a worktree's parent checkout, or of a workspace on a network share, in JSON text such as an MCP result. ([#1519](https://github.com/volt-hq/Volt/issues/1519))
- **remote:** On Windows, text a paired phone receives keeps line breaks and other escapes after a workspace path, and shows the rest of the path as the host wrote it. ([#1553](https://github.com/volt-hq/Volt/issues/1553))
- **remote:** Paired clients now receive review file lists within the documented size limits even when path redaction makes names longer.
- **resources:** Malformed resource path settings now produce warnings, and invalid ignore rules no longer prevent unrelated resources from loading.
- **review:** A phone no longer reads the host's own error when a review on an extension's engine cannot be recorded, and a conversation's list of reviews loads much faster when it holds many. ([#1271](https://github.com/volt-hq/Volt/issues/1271))
- **review:** A review given tools such as bash now goes on without them, and says why, when this system cannot hold a file name of the reviewed code; a review engine that needs a checkout says that a standard review works. ([#1084](https://github.com/volt-hq/Volt/issues/1084))
- **review:** A review on an extension engine now records the tokens and estimated cost of Volt's own check of earlier findings. ([#875](https://github.com/volt-hq/Volt/issues/875))
- **review:** A review started by an RPC client or an extension now refuses, by name, a tool reviews cannot use, such as an MCP, subagent, or SDK tool, instead of starting without it. ([#183](https://github.com/volt-hq/Volt/issues/183))
- **review:** A review whose base branch is gone from its remote now names the ref to use instead, and base branches that share a name with a tag or a remote's branch can be reviewed. ([#1571](https://github.com/volt-hq/Volt/issues/1571))
- **review:** /review tools now lists only the tools a review can use, and a review names each saved tool it has to leave out. ([#183](https://github.com/volt-hq/Volt/issues/183))
- **review:** Fixed PR checkout when GitHub CLI returns an empty `nameWithOwner` alongside a valid repository name and owner.
- **sdk:** Raw MCP calls now share each server's concurrency limit with Volt tools and scripts. ([#1963](https://github.com/volt-hq/Volt/issues/1963))
- **security:** Updated semver to 7.8.6 to fix very slow parsing of a crafted version range in a package source. ([#1473](https://github.com/volt-hq/Volt/issues/1473))
- **sessions:** `volt -c` now continues your own most recent conversation, and no longer opens a subagent's that was written later. ([#1779](https://github.com/volt-hq/Volt/issues/1779))
- **sessions:** Starting Volt with a conversation that cannot be opened (`--session` or `--fork` with a missing, empty or foreign file, or `-c` with a damaged session store) now ends with one line that says why, instead of a stack trace. ([#1843](https://github.com/volt-hq/Volt/issues/1843))
- **sessions:** In /resume you can delete or rename a conversation you have just left at once, instead of being refused for up to 30 minutes. ([#1844](https://github.com/volt-hq/Volt/issues/1844))
- **sessions:** Continuing a conversation of another folder without a terminal (`volt --session <id>` with `-p`, `--mode json` or `--mode rpc` in a script) now ends with exit code 1 and an error that says how to continue or copy it, instead of asking a question nobody can answer, and `volt -r` there says that it needs a terminal. ([#1851](https://github.com/volt-hq/Volt/issues/1851))
- **sessions:** A partial ID given to `--session` or `--fork` that fits several sessions now ends with a list of them and exit code 1, instead of opening the one used last. ([#1853](https://github.com/volt-hq/Volt/issues/1853))
- **sessions:** Session lock errors now explain when to retry and how to continue an interactive conversation immediately. ([#2034](https://github.com/volt-hq/Volt/issues/2034))
- **settings:** Changing one setting no longer saves an earlier edit that failed. ([#1943](https://github.com/volt-hq/Volt/issues/1943))
- **settings:** Settings save errors no longer quote private text from malformed settings files. ([#1980](https://github.com/volt-hq/Volt/issues/1980))
- **settings:** Volt now remembers the active profile on exit when you save its first global preference. ([#2050](https://github.com/volt-hq/Volt/issues/2050))
- **settings:** Resource path warnings no longer block daemon startup or store permission review, and store installs now fail if their settings cannot be saved.
- **skills:** Volt now rejects unreadable skills instead of sending or queuing the literal command. ([#2092](https://github.com/volt-hq/Volt/issues/2092))
- **store:** Fixed local and Git package previews listing the same resource more than once when manifest paths overlap or point to the same file. ([#1275](https://github.com/volt-hq/Volt/issues/1275))
- **subagents:** Subagents an SDK program starts through a conversation factory that does not pass `subagentContext` on now have the limits of Volt's own: `web_fetch` no longer reads a URL from the subagent's task, the built-in `display_image` is not offered, and late LSP diagnostics start no further turn. ([#1723](https://github.com/volt-hq/Volt/issues/1723))
- **subagents:** When a token, cost, time or turn limit stops a subagent, Volt now says which limit it was, instead of only `cancelled`. ([#1762](https://github.com/volt-hq/Volt/issues/1762))
- **subagents:** Subagents still running when the daemon restarts, stops or updates are now suspended and can be resumed, instead of ending as cancelled. ([#1791](https://github.com/volt-hq/Volt/issues/1791))
- **subagents:** When a subagent you resumed from /work after a restart finishes, the agent now learns of it with your next message and can read its result. ([#1810](https://github.com/volt-hq/Volt/issues/1810))
- **tools:** Changes to Auto-resize images now apply to the next read or run_code image without reloading. ([#1948](https://github.com/volt-hq/Volt/issues/1948))
- **tools:** Fixed `video_read` rejecting closely spaced frames in variable-rate recordings. ([#1995](https://github.com/volt-hq/Volt/issues/1995))
- **tools:** Background job output no longer shows a piece of a window title the command is still writing, and keeps the start of one it never ends. ([#1520](https://github.com/volt-hq/Volt/issues/1520))
- **tools:** Tool calls with raw tabs or line breaks inside their arguments now run instead of being rejected along with the valid calls beside them. ([#1212](https://github.com/volt-hq/Volt/issues/1212))
- **tools:** Tool cards no longer drop the output after an unfinished terminal control sequence, such as a window title that is never closed. ([#1453](https://github.com/volt-hq/Volt/issues/1453))
- **tools:** Fixed `video_read` skipping opening frames, selecting neighboring frames from reused timestamps, and scanning whole recordings for short reads through the end.
  Right-angle rotations with origin correction and local POSIX recording names such as `12:34:56.mp4` now work. Conflicting frame transforms are rejected instead of returning misleading crops. Replacement tools named `video_read` keep their image previews.
- **tui:** Fixed `/settings` showing and applying outdated choices after another client switched profiles or models. ([#1914](https://github.com/volt-hq/Volt/issues/1914))
- **tui:** Fixed fullscreen button targets so clicks always match the visibly painted frame across cached, resized, relocated, or pending renders.
- **tui:** On a screen too full for the plan panel, Alt+P and `/plan-details` leave the keys with the editor, whose border says there is no room, instead of moving them to a plan that does not show. ([#1635](https://github.com/volt-hq/Volt/issues/1635))
- **tui:** In regular mode, streamed tables, command output and text on a crowded screen are no longer wrong or cut off in the terminal's scrollback. ([#1680](https://github.com/volt-hq/Volt/issues/1680))
- **tui:** The question about registering a sensitive folder, such as your home folder, now shows when /resume or /import leads there; before, Volt looked frozen and your next keys answered a question you could not see. ([#1684](https://github.com/volt-hq/Volt/issues/1684))
- **tui:** In regular mode, closing a dialog a few rows taller than the terminal shows the whole editor and footer again, so you see what you type. ([#1708](https://github.com/volt-hq/Volt/issues/1708))
- **tui:** In fullscreen mode a question with a long text opens with its answers on the screen and its text scrolls, and /fork, /model, /scoped-models, /login, /logout and /resume keep the selected row on the screen of a small terminal. ([#1709](https://github.com/volt-hq/Volt/issues/1709))
- **tui:** Ctrl+G now says when the editor in `VISUAL` or `EDITOR` cannot be started, opens editors such as `code --wait` and quoted paths with spaces in every Windows terminal, and `/share` says when GitHub CLI is not installed. ([#1767](https://github.com/volt-hq/Volt/issues/1767))
- **tui:** A theme picked in /settings, or one that arrives while a dialog, a plan, a work tab or /transcript is open, now recolors the whole conversation, in regular mode the terminal's scrollback too. ([#1775](https://github.com/volt-hq/Volt/issues/1775))
- **tui:** A subagent's work tab, and its conversation opened from /work, now say why a response failed or was stopped, and a tool call in such a response no longer looks as if it still runs. ([#1778](https://github.com/volt-hq/Volt/issues/1778))
- **tui:** Renaming a conversation in /resume that another Volt has open no longer ends Volt, and the list says why it was not renamed. ([#1790](https://github.com/volt-hq/Volt/issues/1790))
- **tui:** Alt+Up takes back only your queued messages; notices of finished work and messages from extensions stay queued for the model. ([#1799](https://github.com/volt-hq/Volt/issues/1799))
- **tui:** In the terminal, an extension's info notice and the line that says how background work ended now stay on the screen, instead of being replaced by the next line. ([#1802](https://github.com/volt-hq/Volt/issues/1802))
- **tui:** What Volt says while it opens a conversation, at start or after /resume and /clear, now shows below the conversation's history: load problems, a model it could not restore, and why a conversation could not be opened. ([#1806](https://github.com/volt-hq/Volt/issues/1806))
- **tui:** In /settings, a space typed in a search now goes into the search instead of changing the selected setting; press Enter to change it. ([#1808](https://github.com/volt-hq/Volt/issues/1808))
- **tui:** Showing or hiding thinking, with Ctrl+T or in /settings, no longer removes errors, warnings, extension notices and command output from the chat. ([#1812](https://github.com/volt-hq/Volt/issues/1812))
- **tui:** After /model and /tree, the footer shows the context use of the model and branch you are on at once, and the warning about Anthropic extra usage comes at the first switch to a Claude model. ([#1813](https://github.com/volt-hq/Volt/issues/1813))
- **tui:** After moving to a conversation of another project, or switching the settings profile, the messages already shown follow its settings for thinking, images and code indentation too. ([#1817](https://github.com/volt-hq/Volt/issues/1817))
- **tui:** A warning that first comes up at /reload, such as the one that your Anthropic usage is billed as extra usage, now shows after the next /clear or /resume instead of not at all. ([#1818](https://github.com/volt-hq/Volt/issues/1818))
- **tui:** When you sign in to a Claude subscription in a conversation already on a Claude model, its next prompt now shows the warning that your usage is billed as extra usage. ([#1820](https://github.com/volt-hq/Volt/issues/1820))
- **tui:** In fullscreen mode, sending a message or command after scrolling up goes to the end of the conversation, so the answer or error is on the screen. ([#1836](https://github.com/volt-hq/Volt/issues/1836))
- **tui:** /resume now asks before it runs a conversation whose folder no longer exists in the current folder, instead of moving it there without a word. ([#1838](https://github.com/volt-hq/Volt/issues/1838))
- **tui:** Searching in /resume and volt -r now lists the conversations that hold the words you type, the ones named so first, and selects the first. ([#1839](https://github.com/volt-hq/Volt/issues/1839))
- **tui:** Deleting a conversation in /resume or volt -r that is still open no longer leaves a copy of it in the Trash, and a refused delete or rename says that it is still open and when to try again. ([#1840](https://github.com/volt-hq/Volt/issues/1840))
- **tui:** Fields that open with text in them now have the cursor at its end, so Backspace and typing change the end of the text: rename in `/resume`, labels in `/tree`, the search that `/model <text>` opens with, and text and number fields in forms. ([#1841](https://github.com/volt-hq/Volt/issues/1841))
  An extension that calls `setValue` on an `Input` gets the cursor at the end too, as with `Editor.setText`.
- **tui:** In volt -r, Ctrl+R renames a conversation, a conversation of another folder can no longer be deleted, and a short terminal still shows the title, the keys and the delete question, as in /resume. ([#1842](https://github.com/volt-hq/Volt/issues/1842))
- **tui:** When a conversation takes longer than a second to open, the terminal now says so, Escape goes back, and text typed meanwhile is never sent to the conversation you left. ([#1850](https://github.com/volt-hq/Volt/issues/1850))
- **tui:** Clearing a search under All in /resume and volt -r now lists all conversations again, instead of saying that there are none. ([#1854](https://github.com/volt-hq/Volt/issues/1854))
- **tui:** Under All, `/resume` and `volt -r` now shorten a long folder path from its start, so that a session's name, its last folder, the message count and the age stay readable. ([#1860](https://github.com/volt-hq/Volt/issues/1860))
- **tui:** `/resume` no longer lists the conversation you are in while it has no messages, so the list opens on one you can go back to. ([#1865](https://github.com/volt-hq/Volt/issues/1865))
- **tui:** When the folder of the conversation a terminal shows is gone and the daemon restarts, Volt now asks whether to go on in the folder it was started in, or closes with a message that names the missing folder. ([#1871](https://github.com/volt-hq/Volt/issues/1871))
- **tui:** While the terminal stays open, a pasted picture now stays with its message: take a queued message back with Escape or Alt+Up, or recall a sent one with Up, and the picture is sent again; Volt says when a picture of a message taken back could not be restored. ([#1875](https://github.com/volt-hq/Volt/issues/1875))
- **tui:** The card of a running `!` command and the warning about sending a second one now name the key that cancels it (Escape, or your key for `app.interrupt`), and no longer Ctrl+C, which does not. ([#1877](https://github.com/volt-hq/Volt/issues/1877))
- **tui:** Volt accepts trailing commas and // comments in keybindings.json and keeps your current shortcuts when it reports a file error. ([#1879](https://github.com/volt-hq/Volt/issues/1879))
- **tui:** Enter and Tab no longer accept outdated suggestions after you edit text or move the cursor. ([#1895](https://github.com/volt-hq/Volt/issues/1895))
- **tui:** Pictures pasted next to text or another picture now attach in prompt order. ([#1896](https://github.com/volt-hq/Volt/issues/1896))
- **tui:** Queued messages now appear immediately in the editor when Escape stops a turn. ([#1897](https://github.com/volt-hq/Volt/issues/1897))
- **tui:** Fixed /settings showing a saved preference as active when it does not apply here. ([#1905](https://github.com/volt-hq/Volt/issues/1905))
- **tui:** Paused work output stays put in /work while new output arrives. ([#1906](https://github.com/volt-hq/Volt/issues/1906))
- **tui:** Fullscreen work tabs now show when older output was dropped or only the newest part was loaded. ([#1920](https://github.com/volt-hq/Volt/issues/1920))
- **tui:** Volt now quits normally after starting with unreadable global settings. ([#1925](https://github.com/volt-hq/Volt/issues/1925))
- **tui:** Fixed /settings changing both warnings when you edited just one. ([#1930](https://github.com/volt-hq/Volt/issues/1930))
- **tui:** Volt now reports failed settings saves and quits instead of leaving the terminal stuck. ([#1938](https://github.com/volt-hq/Volt/issues/1938))
- **tui:** The original plan now shows a snapshot at handoff instead of live progress when execution moves to another conversation. ([#1992](https://github.com/volt-hq/Volt/issues/1992))
- **tui:** Slash command suggestions stay visible while you type or delete characters. ([#1997](https://github.com/volt-hq/Volt/issues/1997))
- **tui:** Opening the transcript no longer flashes a blank screen. ([#2009](https://github.com/volt-hq/Volt/issues/2009))
- **tui:** Fixed a flash of /transcript when returning to the conversation or quitting from the viewer. ([#2019](https://github.com/volt-hq/Volt/issues/2019))
- **tui:** Fixed lost goals and unexpected mode changes when terminals started with `--plan` switch conversations or reconnect. ([#2032](https://github.com/volt-hq/Volt/issues/2032))
- **tui:** The conversation you select in /resume or volt -r stays highlighted when search results change order. ([#2037](https://github.com/volt-hq/Volt/issues/2037))
- **tui:** Fixed crashes in narrow terminals during /reload and other loading animations. ([#2049](https://github.com/volt-hq/Volt/issues/2049))
- **tui:** Volt now explains when saved project trust applies and why reattaching to an open conversation keeps its current trust. ([#2051](https://github.com/volt-hq/Volt/issues/2051))
- **tui:** Fixed the Braille startup header animation not running when startup resource or warning banners are shown, and tightened version label alignment next to the lockup.
- **tui:** In regular mode, the card of a finished background job now shows the last lines of its output. ([#1585](https://github.com/volt-hq/Volt/issues/1585))
- **tui:** On Termux, opening the keyboard no longer clears the terminal's scrollback. ([#1214](https://github.com/volt-hq/Volt/issues/1214))
- **tui:** Plan views and the footer's phone count now show the same Unicode symbols in every terminal; some terminals, such as Windows Terminal, got ASCII stand-ins before. ([#757](https://github.com/volt-hq/Volt/issues/757))
- **tui:** Wrapped text no longer starts a line with a stray space after inline code, a link or other styled text, or leaves a blank row at such a line break.
- **tui:** Fixed fullscreen search and clicks targeting the wrong text, links or scrollbars, and kept selection highlights and copied text consistent as content grows, shrinks or folds. ([#2122](https://github.com/volt-hq/Volt/issues/2122))
  If a caller catches a failed first-frame write, the next render retries fullscreen entry and enables keyboard and mouse input.
- **tui:** Fixed fullscreen selections spilling into neighboring rows when selected rows shrink, cleared stale highlights on row removal or width reflow, and avoided offscreen row renders during virtualized drags.
- **tui:** Fullscreen work tab hover underlines now stay inside the brackets and match the surrounding colors across gaps between the spinner, title and timer.
  TUI components can set `InlineButton.hoverInset` to shorten the hover decoration on either side without shrinking the clickable area.
- **windows:** On Windows, Volt no longer runs a file such as `git.cmd` from the folder it works in when it starts a program by name: it looks on `PATH` only, so an MCP server or an extension's program in the project folder is now written `.\tool`. ([#1757](https://github.com/volt-hq/Volt/issues/1757))
- **windows:** On Windows, keep-awake and pasting text or images from the clipboard no longer depend on PowerShell 7's modules when Volt was started from it, and keep-awake no longer keeps showing as active after its script has failed. ([#1766](https://github.com/volt-hq/Volt/issues/1766))
- Project trust and extension permissions are read at once, instead of stalling or failing, while another process holds the lock on them. ([#1277](https://github.com/volt-hq/Volt/issues/1277))
- A mistake in `models.json` no longer makes custom models disappear from an open conversation: Volt keeps the last version it could read, and `/model` says why the file cannot be read. ([#1625](https://github.com/volt-hq/Volt/issues/1625))
- A long agent run can be stopped for as long as it goes on, and retry.maxRetries now counts only failed requests in a row. ([#1649](https://github.com/volt-hq/Volt/issues/1649))
  A run also recovers from a context overflow again once a reply succeeded after the last one.
- A follow-up queued while /compact or a /tree summary runs is now in the model's next request, also when a plan is open or a ! command ran last. ([#1695](https://github.com/volt-hq/Volt/issues/1695))
  The same holds for a message queued before a paired phone stops a run in which a ! command ran, and a saved context overflow is now compacted before the next request also when such output, a plan or an extension message follows it.
- A review whose model request fails now says whether the usage limit is used up, the sign-in was refused, or the provider is busy. ([#1699](https://github.com/volt-hq/Volt/issues/1699))
- A mode change or plan approval that waits for MCP servers no longer applies to another branch you moved to with /tree meanwhile. ([#1702](https://github.com/volt-hq/Volt/issues/1702))
- With a provider or local server that sends no tool call ids or repeats them, every command is shown and the model gets every result. ([#1707](https://github.com/volt-hq/Volt/issues/1707))
- When `models.json` cannot be read, `/model <name>` now says why after switching, so you notice that your last edit is not in use. ([#1710](https://github.com/volt-hq/Volt/issues/1710))
- When an earlier command still waits, such as /build for MCP servers, and you move to another branch with /tree, a /plan, a /build or a plain message without a file name or path that you typed after that command and before the move is refused with an error instead of running on that branch. ([#1713](https://github.com/volt-hq/Volt/issues/1713))
- An unquoted `argument-hint: [file]` in a prompt template no longer hides all extension commands, skills and templates from completion, and a template that cannot be loaded is now named under `[Prompt conflicts]` with its path and the reason. ([#1878](https://github.com/volt-hq/Volt/issues/1878))
- Volt now names an mcp.json, settings.json or subagent file it cannot use, with the reason and its path, at the start and after /reload, and /mcp shows the reason instead of "MCP is not configured". ([#1884](https://github.com/volt-hq/Volt/issues/1884))
- A command that a crash or the system ended is now reported as failed, with its exit code, instead of as successful or still running. ([#1559](https://github.com/volt-hq/Volt/issues/1559))
- A conversation opens again when a message in it, its name or a failed input's error holds half an emoji, as text cut in the middle of one does; before, Volt said its state was corrupt. ([#1592](https://github.com/volt-hq/Volt/issues/1592))
- A failed edit near a very long line now shows only the start of that line in its error, instead of all of it. ([#1521](https://github.com/volt-hq/Volt/issues/1521))
- Long-context requests to built-in models are now priced at the model's long-context rates. ([#1611](https://github.com/volt-hq/Volt/issues/1611))
- On a Mac under heavy load, stopping a command or closing a conversation now also ends programs that run in a process group of their own, such as test runners and browsers, and Volt no longer freezes meanwhile. ([#1603](https://github.com/volt-hq/Volt/issues/1603))
- Planning tools now tell a wrong plan ID from a stale revision, and return the current plan ID, revision and phase so the agent can retry. ([#248](https://github.com/volt-hq/Volt/issues/248))
- Settings no longer seem missing, and the daemon starts, while another process holds the lock on them. ([#1504](https://github.com/volt-hq/Volt/issues/1504))
- Stopping a command, at its timeout or with Esc, now ends the call even when something it started keeps printing, and volt.exec also ends what the command started. ([#1564](https://github.com/volt-hq/Volt/issues/1564))
- The grep tool now returns the matches it found when a file or folder could not be read or vanished during the search, and says what it could not search, instead of failing. ([#1593](https://github.com/volt-hq/Volt/issues/1593))
- Updated `domutils` and `hono` to releases without the advisories published for them this month.
- Volt no longer appears signed out while another process holds the lock on your sign-ins. ([#1499](https://github.com/volt-hq/Volt/issues/1499))
- Volt no longer offers display_image in subagents and text print mode (volt -p), where you would not see the image; the agent gives its path instead. ([#1542](https://github.com/volt-hq/Volt/issues/1542))

## [0.9.5] - 2026-12-21

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Highlights

- From a paired phone, list active Azure DevOps pull requests, [review a PR](https://volt-cli.dev/docs/usage/#code-review) in its own worktree, and complete it once required policies pass. ([#1399](https://github.com/volt-hq/Volt/issues/1399))
  Check branch policies and reviewer votes before choosing an allowed merge method. Completion requires merge access and an Azure CLI sign-in or a personal access token with Code (Read & write). Volt keeps the source branch and leaves linked work items unchanged. The list excludes PRs from forks and work items.
- Browse open GitHub issues on a paired phone and start an agent from an issue. ([#1396](https://github.com/volt-hq/Volt/issues/1396))
  The phone shows titles, labels, and assignees. The agent reads the issue body on the computer.
- From a [paired phone](https://volt-cli.dev/docs/daemon/#manage-remote-access-from-the-tui), browse workspace repositories, see GitHub checks and review decisions, and merge a pull request when it’s ready. ([#1392](https://github.com/volt-hq/Volt/issues/1392), [#1394](https://github.com/volt-hq/Volt/issues/1394))
  With coding or full access, choose a merge method the repository allows. Volt uses the computer's signed-in account and merges only the commit shown on the phone, when GitHub reports it ready. For a previously paired phone, pair it again or reapply its access level (for example, `volt remote access <node-id> set coding`).

### Improvements

- **ai:** Streaming tool calls with large arguments use about a third of the CPU they did while the arguments arrive. ([#1269](https://github.com/volt-hq/Volt/issues/1269))
- **daemon:** Paired devices can see a running session's repository, worktree, branch, and matching pull request without streaming the session. ([#1406](https://github.com/volt-hq/Volt/issues/1406))
- **daemon:** Volt uses less memory at startup, in each connected terminal, and when a paired phone lists or opens sessions.
  Compatible conversations can [share a worker](https://volt-cli.dev/docs/daemon/#shared-workers) across terminals when extensions are disabled, none are found, or all can run in [worker threads](https://volt-cli.dev/docs/extensions/#worker-threads). Compatible TypeScript extensions need no changes.
- **daemon:** Reduced memory use across terminals in trusted projects with Prompt URL Widget and Swarm Review enabled.
- **docs:** Code Mode examples now show how to handle image reads, stored values and missing MCP data. ([#1421](https://github.com/volt-hq/Volt/issues/1421))
- **lsp:** Volt now offers TypeScript 7.1.2 when the built-in TypeScript language server needs installation or repair. ([#1415](https://github.com/volt-hq/Volt/issues/1415))
- **remote:** Open all findings from a review in one chat on a paired device and return to the same chat after a retry, restart, or reconnect. ([#1317](https://github.com/volt-hq/Volt/issues/1317))
- **remote:** A paired device with the default coding access can create and remove worktrees and have a pull request checked out for review, as full access already could. ([#1398](https://github.com/volt-hq/Volt/issues/1398))
  Starting an agent in a new worktree, or a pull request review, from the phone no longer needs the device's access raised to full. The review and chat presets are unchanged. A phone paired earlier gains the permission when it is paired again or its access is set again with `volt remote access <node-id> set coding`.
- **tools:** Every bash call now gives a short description that titles its card in the TUI and on paired devices; set requireBashDescription to false in settings to make it optional again.
- **tui:** Reduced memory use when opening terminals and added an experimental native launcher for sharing the UI across compatible terminals.

### Fixes

- **coding-agent:** Bound oversized extension tool results in the conversation and keep the full text in a session file when available. ([#1402](https://github.com/volt-hq/Volt/issues/1402))
- **coding-agent:** Preserve complete pages and original log links when extension tools append truncation notices.
- **daemon:** Fixed `worktree_limit_reached` when deleted or idle checkouts still occupied worktree slots ([#1404](https://github.com/volt-hq/Volt/issues/1404)).
  Volt can archive idle checkouts in older folders and on unmerged or squash-merged branches, keeping their commits for resume. Cleanup can discard regenerable ignored output such as `node_modules` and `dist`.
- **docs:** Corrected examples for SDK sessions, extension tools, custom providers, compaction, MCP, RPC, and session snapshots. ([#1418](https://github.com/volt-hq/Volt/issues/1418))
- **lsp:** Volt now reports unverified TypeScript content mapper diagnostics as unavailable instead of treating unchecked files as clean ([#1432](https://github.com/volt-hq/Volt/issues/1432)).
- **remote:** Paired phones can reconnect directly after the computer’s private IPv4 address or UDP port changes on the same network.

## [0.9.4] - 2026-12-16

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Highlights

- A paired device can ask a review finding's discussion for a fix without opening it, and a discussion reports that a fix was requested. ([#1388](https://github.com/volt-hq/Volt/issues/1388))
- The `sessions` and `session_contexts` queries now report whether a daemon worker hosts each session and whether it is running or idle, so a paired phone can tell a conversation that is still working from one that is only kept warm, and check its open conversations without listing every session. ([#466](https://github.com/volt-hq/Volt/issues/466))

### Improvements

- **agent:** Built-in `read`, `write` and `edit` now accept `$VOLT_SCRATCH_DIR` so new sessions can reuse the same prompt without sharing temporary files. ([#1382](https://github.com/volt-hq/Volt/issues/1382))
- **ai:** Codex, OpenAI Responses, and Claude can reuse the initial mode and tool instructions on the first follow-up. ([#1380](https://github.com/volt-hq/Volt/issues/1380))
- **codex:** New Codex subscription sessions can reuse cached prompts from the same workspace and ChatGPT account without sharing conversation history.

### Fixes

- **extensions:** Fixed a Windows file lock that could leave sessions.sqlite in use after closing a conversation with an extension review.
- **jobs:** A bash command started as a background job is no longer killed and marked failed after 300 seconds without output, so watchers and test runs that send their output to a file or through tail keep running.
  Silence never ends a background job now; its wall-clock `timeout`, a cancellation, or the end of the session does, and `stallTimeout` has no effect on it. Foreground commands are unchanged: they still move to a background job at their silence timeout.
- **jobs:** The bash tool now tells the model that a command moved to a background job after going silent keeps running until its timeout or a cancel, and the move notice says whether a timeout applies. ([#1376](https://github.com/volt-hq/Volt/issues/1376))
  The run_code tool also tells the model that a bash command a script runs is killed when it goes silent instead of moving to a background job, and that a script cannot start one.
- **review:** Commit and branch reviews now ask you to deepen a shallow clone when missing history could produce the wrong diff. ([#1365](https://github.com/volt-hq/Volt/issues/1365))
- **subagents:** Subagents now start with the model, thinking level, and Fast mode of the conversation that started them instead of the saved defaults or the --model and --thinking flags; an agent definition's model and thinking still apply.

## [0.9.3] - 2026-12-14

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Highlights

- Choose GPT-6.3 Astra in the OpenAI or Codex model picker, with [Fast mode](https://volt-cli.dev/docs/usage/#slash-commands) and reasoning effort from low to max.
- [Fullscreen and `/transcript`](https://volt-cli.dev/docs/usage/#other-options) now fold each finished turn’s tool calls and thinking into one summary row between the prompt and reply. ([#1235](https://github.com/volt-hq/Volt/issues/1235))
  Press `Alt+O` to expand or fold all finished turns, or turn off **Collapse finished turns** in `/settings` to keep them expanded.
- [Pair a phone](https://volt-cli.dev/docs/daemon/#manage-remote-access-from-the-tui) for direct connections without approving managed relay access, then enable the relay later without pairing again. ([#1220](https://github.com/volt-hq/Volt/issues/1220))
  If relay setup is unavailable, `volt remote pair` and **Pair a phone** explain why the ticket is direct-only. The daemon stops retrying the relay without access, and `volt daemon status` and `volt remote status` no longer return an error just because Volt Pro is inactive.
- In trusted projects, [standard reviews](https://volt-cli.dev/docs/usage/#code-review) can use Streamlined verification to report regressions reproduced in self-contained JavaScript or erasable TypeScript functions without another discovery pass.
  Run `/review pr <number> --streamlined` to opt in for one review. Paired clients can also request this sandboxed check.

### Improvements

- **extensions:** The extension exec API now keeps at most 10 MiB of each of stdout and stderr instead of collecting output without limit; a result past the limit is marked stdoutTruncated or stderrTruncated, and maxOutputBytes changes the limit. ([#1268](https://github.com/volt-hq/Volt/issues/1268))
- **plan:** Plan mode can write notes and drafts in the session’s [scratch directory](https://volt-cli.dev/docs/settings/#scratch-directories) while keeping project files read-only. ([#1200](https://github.com/volt-hq/Volt/issues/1200))
- **plan:** Plan checklists use short titles with optional details, so you can read the full instructions in the plan pane, expanded cards, transcripts, and HTML exports.
  `update_plan` accepts a `detail` alongside each item’s `text`, which is limited to 64 characters. Expanded cards show details for unfinished items and say when there isn’t room to include them.
- **plan:** Plan updates and progress cards give each changed step its own row so long outcome names no longer crowd out substeps.
  Above the editor, Volt shows the current step alongside the previous and next steps, with the outcome above them when space permits. Terminals shorter than 24 rows show just the current step.
- **planning:** Switching between Plan and Build now preserves more of the reusable prompt on OpenAI Responses, ChatGPT Codex and supported Claude models.
- **protocol:** Conversation logs mark the message that started each run with `startsRun`, so a finished turn folds apart from the next run even when a tool such as `submit_plan` stopped it and a plan approval started the next one ([#1235](https://github.com/volt-hq/Volt/issues/1235)).
  Local projections send the mark in message and custom message payloads; remote projections, which send those entries as transcript views only, do not.
- **remote:** Paired phones can now tell whether this computer can deliver agent alerts: host status reports push delivery as active, paused by an inactive Volt Pro subscription, or unavailable. ([#1243](https://github.com/volt-hq/Volt/issues/1243))
- **review:** Reviews started after worktree enter now review that worktree, and the conversations that open their findings start in it.
- **review:** The built-in reviewer focuses optional test suggestions on misleading tests and untested behavior that matters, rather than extra cases for behavior already covered.
- **review:** Volt now looks for shared causes across findings and asks a fresh subagent to test requested fixes automatically when tools permit.
  The fixing agent is prompted to make at most one correction pass and report any remaining failures or verification gaps. The independent check adds time and model usage to fixes, not to the review itself.
- **standalone:** The standalone binary starts faster, uses less memory, and is 1.5 MB smaller on Apple silicon. ([#1223](https://github.com/volt-hq/Volt/issues/1223))
  On macOS arm64, the code cache brought up the prompt about 20% sooner and saved about 20 MiB per process. Removing duplicate libraries saved another 6 MiB per process. The standalone daemon also starts about 300 ms faster.
- **startup:** Volt starts faster and opens new conversations sooner by loading the Bedrock SDK, extension compiler, and live-state validators only when needed.
- **tools:** A tool call refused for the agent to correct is no longer shown as a failed call: the agent reads why and retries, and the call appears only once the tool has rejected three in a row.
  The planning tools use this for calls the plan refuses as written, such as item text over 64 characters, a stale revision, an update that changes nothing, and progress out of order. Extensions can do the same by throwing `ToolRejectionError` from a tool's `execute`; the call ends as an error result whose details are `{ rejection: { consecutive } }`. Failures the agent cannot fix by rewriting the call still show at once.
- **tools:** Stopped grep and find tool calls from running ripgrep and fd once more just to check they are installed.
- **tui:** Short scrolls through a full-width text transcript send less data to compatible terminals, including over SSH. ([#1300](https://github.com/volt-hq/Volt/issues/1300))
- **tui:** Streaming replies now re-render only the Markdown blocks that changed, so each update of a long reply takes about a seventh of the time it did. ([#1269](https://github.com/volt-hq/Volt/issues/1269))
- **tui:** The terminal title now leads with a status mark and what the session is doing, such as `● Reviewing PR #482 · my-repo` or `? Needs approval · my-repo`, instead of a fixed `Volt -` prefix.
- **tui:** You can now use `/fast` while the agent runs, and Volt remembers your choice for new sessions on supported models. ([#1315](https://github.com/volt-hq/Volt/issues/1315))
- **tui:** Set `VOLT_TUI_PROFILE=1` to measure scrolling, input, spinner, and rendering delays during an interactive session without logging terminal content. ([#1300](https://github.com/volt-hq/Volt/issues/1300))
- **windows:** On Windows with Git Bash, the bash tool now tells the model to keep paths meant for another machine or container unconverted, so they are no longer rewritten into local Windows paths. ([#1209](https://github.com/volt-hq/Volt/issues/1209))

### Fixes

- **ai:** Fixed repeated uncached system instructions on GPT-6.2 and newer models when using OpenAI Codex.
- **ai:** Fixed custom Gemini 2.5 Flash-Lite and Gemma 4 models on Vertex AI receiving the wrong thinking configuration; the Google and Vertex providers now build it from one shared implementation. ([#1263](https://github.com/volt-hq/Volt/issues/1263))
- **daemon:** A terminal that is not allowed to connect to the running daemon (for example, a normal Windows terminal when the daemon was started from an Administrator one) now fails at once with the cause instead of waiting about 150 s on "Starting the Volt daemon", and `volt daemon status` reports it instead of "voltd is not running". ([#1216](https://github.com/volt-hq/Volt/issues/1216))
- **daemon:** Relay access now shows as revoked as soon as the credential service refuses a claim, and a phone that asks for it is told to pair again from /remote instead of seeing a raw error. ([#1292](https://github.com/volt-hq/Volt/issues/1292))
- **daemon:** The daemon no longer asks the credential service for a new relay token at every retry while the relay is down. ([#1294](https://github.com/volt-hq/Volt/issues/1294))
- **daemon:** Show this computer's relay connection separately from relay access in daemon and remote status. ([#1296](https://github.com/volt-hq/Volt/issues/1296))
- **extensions:** Fixed the extension exec API corrupting a multibyte character whose bytes arrived in separate output chunks. ([#1268](https://github.com/volt-hq/Volt/issues/1268))
- **lsp:** Fixed automatic diagnostics losing a file's pre-edit baseline, and reporting its existing findings as new, when other files are edited in parallel. ([#1247](https://github.com/volt-hq/Volt/issues/1247))
  Checks of other files no longer run while a baseline is collected, so a file that depends on one being edited is checked against the dependency's edited content, not its pre-edit content.
- **models:** Corrected the reported cost of GPT-5.6 Terra and Luna on Codex and in OpenAI API Fast mode to reflect the July 30 price cut, and refreshed the built-in model catalog and pricing. ([#1264](https://github.com/volt-hq/Volt/issues/1264))
- **review:** Opening review findings in a new conversation now shows each finding's full text and all of its evidence locations instead of a truncated copy. ([#1227](https://github.com/volt-hq/Volt/issues/1227))
- **security:** Updated protobufjs to 7.6.6 in the npm CLI to fix two issues with malformed Protocol Buffers messages.
- **sessions:** Fixed a conversation keeping an in-memory copy of every entry it appended for as long as it stayed open, so memory no longer grows with a long session's tool output and images. ([#1266](https://github.com/volt-hq/Volt/issues/1266))
- **settings:** New CLI sessions with `--name` now honor the Fast default, and unrelated settings changes no longer retry failed `/fast` saves.
  If `/fast on` enables priority processing but cannot save the default, Volt still warns that it may cost more.
- **skills:** Fixed skill directories applying a nested ignore file's un-anchored patterns only one level deep and reading an escaped leading `!` as a negation, so skill loading now follows the same ignore rules as package discovery. ([#1265](https://github.com/volt-hq/Volt/issues/1265))
- **tui:** Fixed clipped fullscreen text leaking colors or links into later rows and unnecessary scroll traffic when reporting program status.
- **tui:** Fixed missing or misplaced fullscreen transcript lines after rapidly resizing the terminal.
- **tui:** Fixed the external editor notice naming Pi instead of Volt, and the extension editor dialog writing its screen into the terminal scrollback when it opens an external editor from fullscreen mode. ([#1267](https://github.com/volt-hq/Volt/issues/1267))
- **tui:** Folded turn summaries in fullscreen count only the tool calls the transcript shows, so hidden calls such as a subagent preflight no longer inflate the count.
- **tui:** Fullscreen scroll latency now includes the time spent locating the scrollbar and calculating thumb movement during a drag.
- **tui:** Late LSP diagnostics fold with the edit or write that produced them, even when calls reuse IDs or an extension changes a tool result.
  This also applies to edits and writes inside `run_code` and to SDK tools registered directly by extensions. Expanding finished turns restores diagnostics in the order they arrived.
- **tui:** Startup prompts, `--resume`, and `volt config` now write TUI profiles to the same agent directory as the conversation.

## [0.9.2] - 2026-12-08

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Highlights

- Use web search with your existing Claude subscription login, without a Brave key or Claude Code installation.
  Search results retain source links and citations. Anthropic server-side searches no longer appear as local tool calls.
- Each session now has its own [scratch directory](https://volt-cli.dev/docs/settings/#scratch-directories): bash points TMPDIR, TMP, TEMP, and VOLT_SCRATCH_DIR at it, overflow output from bash and run_code goes there, and it is removed when the session is deleted or unused for scratch.retentionDays (30 by default). ([#1199](https://github.com/volt-hq/Volt/issues/1199))
- Fullscreen renders only the transcript rows in view, search scans the transcript in the background, and /transcript opens the same scrollable, searchable transcript from regular mode. ([#1164](https://github.com/volt-hq/Volt/issues/1164))
  Fullscreen prompt navigation stops at each user message, and selection and copy read the transcript a row at a time. With `fullscreenExitOutput: "transcript"`, Volt now prints the transcript row by row on exit, without the editor and footer, and tool calls show in it.
- The agent can move a conversation into a git worktree and back with the [worktree tool](https://volt-cli.dev/docs/daemon/#the-agents-worktree-tool), keeping project instructions, settings and trust from where the conversation started.

### Improvements

- **cli:** Made `volt --version` return without loading the app, and made other commands start faster by enabling Node's compile cache. ([#1168](https://github.com/volt-hq/Volt/issues/1168))
- **code-mode:** Models are now asked to label every run_code call, so its card shows what the script does instead of its first line of code. ([#1183](https://github.com/volt-hq/Volt/issues/1183))
- **daemon:** Worktree checkouts now live under a readable `<workspace-folder>-<hash>` directory instead of the dash-encoded workspace path, so workspaces with similar paths can no longer share a directory.
  Existing worktrees stay usable and removable at their old paths, but idle-worktree reclamation skips them because their path no longer matches the expected layout. Remove and recreate them to move them to the new layout.
- **lsp:** Automatic diagnostics after edit and write now report only findings the change introduced, compared with the file's diagnostics before the edit, instead of listing pre-existing problems on a file's first check or again after lines shift. ([#1191](https://github.com/volt-hq/Volt/issues/1191))
- **lsp:** Edit and write results no longer wait for slow LSP diagnostics: checks still running after lsp.inlineDiagnosticsMs (500 ms by default) report their findings later in a separate message that wakes the agent. ([#1192](https://github.com/volt-hq/Volt/issues/1192))
- **models:** Added Amazon Ergo 1.0 on OpenRouter and Vercel AI Gateway, without a thinking-off level because the model always reasons.
- **models:** Refreshed the built-in model catalog, removing models their providers retired, including Claude Sonnet 4.5 on Anthropic and Gemini 2.5 on Vertex AI, and changed the OpenCode Zen default model to Kimi K3.
  OpenCode Zen no longer lists `kimi-k2.7-code`, the previous default. Anthropic retired Claude Sonnet 4.5 on November 30, 2026 and recommends Claude Sonnet 5.5 in its place.
- **remote:** Agents in conversations a paired device opens can use the worktree tool to move their work into a Git worktree and back, and paired devices can show which worktree a conversation works in.
- **remote:** Conversations opened from a paired phone now get `run_code` under the default remote tool grant while `codeMode.enabled` is on. ([#1110](https://github.com/volt-hq/Volt/issues/1110))
  A custom grant that names `run_code` no longer activates it while `codeMode.enabled` is off; a custom grant, workspace ceiling, or `remote.allowTools` list still has to name it.
- **remote:** Updated the phone transport to Iroh 1.6, with relay connection fixes and support for the newer relay protocol, while staying compatible with existing phone app builds and relays ([#1190](https://github.com/volt-hq/Volt/issues/1190)).
- **tui:** Volt reports the conversation's directory to the terminal (OSC 7), so a new tab or split opens there after /resume or a worktree move; turn it off with terminal.reportWorkingDirectory. ([#1139](https://github.com/volt-hq/Volt/issues/1139))
- **tui:** Volt reports whether it is idle, working (including on background work such as a review, job, subagent, or host action), waiting on you, done, or failed to terminals that support OSC 7501 (kitty, Rex, herdr-core), with terminal.programStatus to turn it off. ([#1133](https://github.com/volt-hq/Volt/issues/1133))
- **tui:** Volt tells terminals that support OSC 7577 how to bring back its session after the terminal restarts, and clears it when you quit. ([#1136](https://github.com/volt-hq/Volt/issues/1136))
- **tui:** Added a VirtualList component to @hansjm10/volt-tui that renders only the rows in view for long lists of variable-height rows ([#1163](https://github.com/volt-hq/Volt/issues/1163)).
- **tui:** Extension and project trust prompts now answer the same at startup, while a conversation opens, and in a live conversation: confirmations list No before Yes, and cancelling or a timeout answers as cancelled. ([#1184](https://github.com/volt-hq/Volt/issues/1184))
  Project trust hook dialogs in CLI commands such as `volt install` now honor their signal and timeout.
- **tui:** Regular mode writes finished transcript rows to terminal scrollback once and redraws only the rows that can still change, so long conversations stay responsive. ([#1165](https://github.com/volt-hq/Volt/issues/1165))
  Expanding tool output (Ctrl+O) and toggling thinking blocks (Ctrl+T) now apply in place only to the rows that can still change and to rows written after; once rows are in scrollback, the key also opens the `/transcript` viewer, where the change shows on the whole transcript. Showing a conversation, a resize, a theme change, another conversation, or the new `/redraw` command writes the newest messages to scrollback, up to `terminal.scrollbackReplayLines` lines (3000 by default), under a line that points to `/transcript` for older ones. Opening and closing selectors no longer redraws scrollback.
- **tui:** With terminal.showTerminalProgress on, the terminal's progress bar shows paused while Volt waits on you and error after a failed turn, and comes back after ctrl+z. ([#1134](https://github.com/volt-hq/Volt/issues/1134))
- **tui:** The footer, terminal title, and the directory reported to the terminal (OSC 7) now follow the agent's worktree moves, showing the worktree while the conversation works there. ([#1158](https://github.com/volt-hq/Volt/issues/1158))
- **tui:** Volt restores the terminal title from before it started when it exits, suspends, or opens the external editor ([#1135](https://github.com/volt-hq/Volt/issues/1135)).
- **windows:** The standalone Windows volt.exe now identifies itself as Volt, with its own name, version, and icon in Task Manager, Explorer, and Process Explorer, instead of Node.js JavaScript Runtime.

### Fixes

- **agent:** A turn that stops on a final response, a policy, a tool, or an abort no longer gets background-work notices or edit diagnostics that arrive as it stops. ([#1205](https://github.com/volt-hq/Volt/issues/1205))
- **agent:** Turns no longer stall when a response fails while a steer or background-job notice is queued.
- **clipboard:** Copying from Volt now reaches the clipboard of the machine displaying it when Volt runs on another machine without SSH, such as in a remotely attached terminal multiplexer pane; copies also send OSC 52 alongside the native clipboard tools.
- **daemon:** Stopped retrying relay access refreshes forever after the credential service revokes this computer's credential; relay access now shows as revoked with reset-and-pair guidance.
- **daemon:** When Volt Pro is inactive for this computer, relay status now says to open Volt on a phone with an active subscription to renew or relink it, since a paired phone can move its own Volt Pro to the computer.
- **lsp:** Fixed `volt lsp audit` undercounting recent windows on large session stores: it now reads only the requested window, newest first, reports how far back a limited scan reached, and allows 256 MiB per scan. ([#1193](https://github.com/volt-hq/Volt/issues/1193))
- **mcp:** Prevented MCP servers from idle-disconnecting while a request, such as a long-running tool call that reports progress, is still in flight.
- **remote:** Fixed a long `run_code` or bash card reaching a paired device with its script or command cut to a lone `…`, or without its output: a card over its size limit now shares the space between its code and its output. ([#1111](https://github.com/volt-hq/Volt/issues/1111))
- **remote:** Fixed the host dropping off the managed relay for about 20 seconds after a phone pairing installed a new relay credential ([#1006](https://github.com/volt-hq/Volt/issues/1006)).
- **remote:** Phone push now sends plan ready, like the terminal, when a run ends with a plan awaiting approval in Build mode. ([#1148](https://github.com/volt-hq/Volt/issues/1148))
- **remote:** Restored remote access promptly after renewing a lapsed subscription without pairing again. ([#1100](https://github.com/volt-hq/Volt/issues/1100))
- **security:** Project `sessionDir` now applies only after project trust, so an untrusted project's session store is never read or written; in a trusted project, new sessions and `--resume`, `--continue`, and `--session-id` use the project's store. ([#1080](https://github.com/volt-hq/Volt/issues/1080), [#1127](https://github.com/volt-hq/Volt/issues/1127))
- **security:** Updated bundled dependencies, including cross-spawn, glob, minimatch, ws, Jimp, Hono, and the AWS XML builder, to clear the security advisories npm reported for the installed package. ([#1114](https://github.com/volt-hq/Volt/issues/1114), [#1118](https://github.com/volt-hq/Volt/issues/1118))
- **security:** Volt no longer passes a terminal's Program Resume token (`OSC7577_TOKEN`) to the programs it starts, including tools, package installs, store lookups, language servers, and the git, gh, and az runs the daemon starts. ([#1131](https://github.com/volt-hq/Volt/issues/1131), [#1137](https://github.com/volt-hq/Volt/issues/1137), [#1154](https://github.com/volt-hq/Volt/issues/1154))
- **settings:** Fixed settings and credentials reloading over and over on Windows after one of them changed.
- **tools:** On Windows with Git Bash, MSYS2, or Cygwin, file tools now resolve POSIX paths such as /tmp/x and /c/Users/x through the shell's mounts, so they name the same file as bash. ([#1194](https://github.com/volt-hq/Volt/issues/1194))
- **tui:** Fixed the TUI crashing with a RangeError once a long conversation's transcript passed about 125k rendered lines. ([#1161](https://github.com/volt-hq/Volt/issues/1161))
- **tui:** Running tool calls, work items, and progress steps now show their elapsed time in whole seconds, so the timer no longer jumps by irregular fractions of a second.
- **tui:** Fixed mouse-movement fragments like "5;26;16M" appearing as typed text in the input box over slow SSH connections.

## [0.9.1] - 2026-11-30

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Highlights

- Paired devices can list a workspace's open GitHub pull requests to choose one for review.

### Improvements

- **tui:** Automatically close the plan view when execution completes, with the checklist still available through Alt+P or `/plan-details`.

### Fixes

- **daemon:** Fixed a daemon restarted in `disabled` (direct) or `development` relay mode still sending phone alerts, and repeatedly retrying a managed relay credential refresh, with a credential kept from an earlier managed-relay pairing. ([#1106](https://github.com/volt-hq/Volt/issues/1106))
- **install:** The Windows installer no longer rejects supported Node.js versions in Windows PowerShell.
- **models:** Mistral, OpenCode Zen, Cloudflare Workers AI, and Xiaomi MiMo now default to current models after their previous default models were retired.
  The new defaults are `mistral-large-latest`, `kimi-k2.7-code`, `@cf/deepseek-ai/deepseek-v4.1-flash-1017`, and `mimo-v2.6-pro`. The built-in model catalog is refreshed to match what each provider currently lists.
- **remote:** Fixed phone notifications for a finished run arriving only after reopening the app; the notification is now sent when the run finishes, even if the phone has disconnected.

## [0.9.0] - 2026-11-17

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Highlights

- The `/review` launcher lets you pick the review and verifier models from your model list, and opens with the options you last started a review with.
  The models you pick are saved to the `reviewModel` and `reviewVerifierModel` settings; the effort, optional findings, scope mode, and an engine's own options are remembered per engine. Typing on a choice field in a form now searches its options.

### Breaking Changes

- **sdk:** Assistant streams now deliver the deltas queued for one block as one event, so `seq` no longer increases by exactly one. ([#1067](https://github.com/volt-hq/Volt/issues/1067))
  A consumer that reads more slowly than the provider produces receives consecutive `text_delta`, `thinking_delta`, or `toolcall_delta` events for one block combined into one event with the newest `seq`, `snapshot`, and `toolState`. Treat `seq` as strictly increasing rather than contiguous, and append each delta as it arrives instead of counting delta events. Start, end, `done`, and `error` events are delivered as before.
- **review:** Preserve exact Git filename bytes across review reads, searches, diffs, findings, and publication.
  Review paths now use canonical byte-reversible references: ordinary printable UTF-8 stays readable, while invalid bytes, percent signs, backslashes, colons, and control characters use uppercase `%HH` escapes. Copy fresh references from review tools unchanged into scopes and reports. Extension authors must encode actual UTF-8 checkout filenames with `reviewPathFromUtf8` and decode only at native boundaries with `reviewPathToUtf8`; use snapshot tools when a path cannot be represented by the OS. An engine checks that a reported path exists with `ctx.hasTextFile`, which counts as nothing inspected. Non-UTF-8 findings remain summary-only when publishing, with their exact reference and location.

  Rerun pre-change reviews: schema-1 review-run records are no longer read or reused for incremental review, and are not migrated. Swarm's old dismissal cache is also no longer reused. Client protocol fields and variants are unchanged.

### Improvements

- **anthropic:** Changing thinking levels on supported Claude models preserves earlier turns' effort and prompt-cache prefixes, including resumed and branched sessions. ([#1068](https://github.com/volt-hq/Volt/issues/1068))
- **models:** Refreshed the built-in model catalog, adding GPT-6.2 Astra and GPT-6.2 Sol on OpenAI, Azure OpenAI, OpenAI Codex, and OpenRouter with low through max reasoning, Fast mode, and 30-minute prompt caching, GPT-6.1 Terra in OpenAI Codex, Gemini 4 Carbon and Hydrogen, and current upstream pricing and limits.
- **remote:** Hosts accept host request kinds they do not know from newer clients instead of closing the connection. ([#982](https://github.com/volt-hq/Volt/issues/982))
  The protocol contract marks intent names, intent categories and sources, rejection, query error, and fatal codes, and catalog names as open, and the `@hansjm10/volt-protocol` README documents how clients tolerate what a newer host adds within protocol 1.
- **review:** Reviews now keep a private audit log of each pass by default: its reasoning, replies, tool calls and results, and submitted report, including candidates the verifier rejected, in the owner-only review-diagnostics directory (newest 20 runs); set VOLT_REVIEW_PRIVATE_DIAGNOSTICS=0 to turn it off.
- **review:** Reviews with optional findings enabled now report P3 gaps the change introduces, such as test assertions that do not pin the behavior a test claims, and the verifier judges them as optional improvements instead of requiring a production failure.
- **tui:** Text copied from user messages, bash output, and code blocks in the transcript no longer includes the │ rail character.

### Fixes

- **ai:** Fixed long responses failing with "Assistant event stream exceeded its queued bytes limit" when a client or extension fell behind the model. ([#1067](https://github.com/volt-hq/Volt/issues/1067))
- **anthropic:** Thinking changes, including on/off, wait for the next explicit prompt instead of taking effect during tool continuations or injected reminders; empty input no longer leaves dangling effort controls. ([#1068](https://github.com/volt-hq/Volt/issues/1068))
- **anthropic:** Fixed Claude subscription requests reporting an outdated Claude Code version, including requests to Claude Fable 5.2.
- **models:** Gemini 4 models on Google, Vertex AI, and OpenCode no longer fail with HTTP 400, sending thinking levels instead of thinking budgets, with Extra high thinking on Gemini 4 Hydrogen and Vertex AI requests that allow compacted history.
- **models:** GPT-6.1 Terra no longer sends the unsupported minimal reasoning effort and now offers xhigh and max reasoning, Fast mode, and 30-minute prompt caching.
- **models:** Removed GPT-5.5 from OpenAI Codex, where OpenAI retired it for ChatGPT sign-in; use GPT-6.1 Sol or GPT-6.2 Sol instead.
- **remote:** Fixed language servers in a phone pull request review using the workspace repository instead of the review checkout as their project root. ([#1041](https://github.com/volt-hq/Volt/issues/1041))
- **review:** Review searches now run on git grep: searches across a whole repository no longer fail on trees with many large binary files, files over 8 MiB are searched, and results are paged by matches without listing skipped files.
- **review:** Reviews count a changed hunk as covered once either the discovery or the verification pass has read it, so a clean verification of a large change no longer leaves the review incomplete; coverage gaps are listed by file instead of by hunk id.
- **worktrees:** Fixed a security issue in the native filesystem addon that could allow file operations outside the workspace.
- **worktrees:** Fixed a terminal, print, JSON, or RPC conversation in a pull request review checkout loading the pull request's project settings, extensions, and MCP servers instead of the workspace's. ([#1041](https://github.com/volt-hq/Volt/issues/1041))
  Project trust for a daemon-managed worktree now follows the daemon's record of it, which also fixes workspaces that are themselves Git worktrees, submodules, or separate-git-dir clones. A managed checkout the daemon has no record of is trusted only while nothing in it needs trust, and `--approve` does not apply to it.
- **worktrees:** Fixed package, config, store, and MCP commands run in a pull request review checkout reading the pull request's project settings and MCP servers instead of the workspace's. ([#1041](https://github.com/volt-hq/Volt/issues/1041))
  In any daemon-managed worktree, these commands now take project trust from the workspace repository and never save a trust decision for a worktree path. An unreadable unrelated record in the daemon's state file no longer makes managed worktrees run untrusted.

## [0.8.0] - 2026-11-10

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Highlights

- Added the opt-in [run_code](https://volt-cli.dev/docs/code-mode/) tool, which runs a sandboxed script that calls Volt's tools and returns only what it prints; enable it with [`codeMode.enabled`](https://volt-cli.dev/docs/code-mode/#enabling-code-mode). ([#1027](https://github.com/volt-hq/Volt/issues/1027))
  A run_code call shows a live card with the script, its nested tool calls as they run, and its newest output. Scripts can keep small JSON values across scripts with `store()` and `load()`; the values follow the conversation's branches and survive reopening it. Compaction and branch summaries list the files scripts read, wrote, or edited, and MCP audit entries of a script's calls name the run_code call.

  Volt guides the model to script tool-call batches, pagination, deterministic read workflows, and filtering of large results, and to keep small, readable results as direct calls. While run_code is active, MCP search and describe results show how a script calls each tool. ([#1056](https://github.com/volt-hq/Volt/issues/1056), [#1058](https://github.com/volt-hq/Volt/issues/1058))
- Refreshed the TUI's look: tool cards and replies use distinct colors by role instead of purple throughout, the startup logo draws the Volt bolt and wordmark with half-block characters, and a full-screen animation of the bolt snapping together plays at startup, on /clear, and during /reload.
  File paths and patterns in tool titles, inline code, and list bullets each have their own color, and bash tool titles show the command with shell syntax highlighting. At startup the animation stays until the daemon has finished starting, including its phone transport, for at most 10 seconds.

### Breaking Changes

- **review:** Review engines get a checkout from `ctx.checkout()` as `{ path, release() }` instead of a path, and the host resets and reuses released checkouts, so an engine no longer runs Git to reuse them.
  Use `checkout.path` where you used the returned path, and call `checkout.release()` when a pass is done with it instead of running `git reset --hard` and `git clean` yourself; a later `ctx.checkout()` then gets it back reset, without running the setup again. `ctx.target.commonDirectory` gives the repository's Git common directory, which identifies it across worktrees.
- **themes:** Custom themes must define the new `info` and `toolTarget` color tokens.
  Add both [color tokens](https://volt-cli.dev/docs/themes/#color-tokens) to your theme's `colors` (for example `"info": "#61afef"` and `"toolTarget": "#61afef"`). `info` colors informational text and notifications, and `toolTarget` colors what a tool call acts on in its title, such as a file path or search pattern. A theme without them fails to load and Volt falls back to the built-in `dark` theme.

### Improvements

- **models:** Refreshed the built-in model catalog, adding Claude Fable 5.2 with prompt caching on Amazon Bedrock, Kimi K3.1 Pro on Bedrock, Fireworks, and Together, and current upstream pricing and limits.
- **tui:** Bash tool cards show a multi-line command as its first line and how many lines follow, and show the timeout only while the command runs.
- **tui:** Collapsed tool cards wrap each output line to at most three rows, so one very long line no longer fills the transcript; expanding shows it whole.

### Fixes

- **mcp:** Fixed one MCP server with very large tool metadata evicting every server's cached metadata, which hid MCP tools from code mode and direct tools. ([#1053](https://github.com/volt-hq/Volt/issues/1053))
- **models:** Claude Fable 5.1, Haiku 5.5, Opus 5, and Opus 5.5 on Amazon Bedrock, and Claude models on India inference profiles, now use prompt caching with 1-hour retention support.
- **remote:** Phone conversations and extension inventories in a worktree checkout no longer load project extensions or other trust-requiring resources the checkout carries unless its workspace is trusted. ([#1034](https://github.com/volt-hq/Volt/issues/1034))
- **remote:** Phone pull request reviews load project extensions, settings, skills, MCP servers, and AGENTS.md from the repository in your workspace instead of the pull request's head, so a pull request cannot add configuration that runs on the host. ([#1034](https://github.com/volt-hq/Volt/issues/1034))
- **subagents:** Project subagent definitions in `.volt/agents` now require a project trust decision before they load. ([#1037](https://github.com/volt-hq/Volt/issues/1037))
- **tui:** Thinking blocks render inline code, headings, links, list bullets, quotes, and code blocks in the thinking text color instead of reply markdown colors.
- **tui:** Fixed fullscreen mouse-wheel scrolling recalling prompt history instead of scrolling the conversation on Windows.
- Fixed turns that ended without a reply when a model returned an empty response after a tool result; Volt now retries the request and reports an error if it stays empty. ([#1060](https://github.com/volt-hq/Volt/issues/1060))

## [0.7.1] - 2026-11-03

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Improvements

- **models:** Raised Codex context defaults to 500K tokens for GPT-6.1 Sol and 872K for GPT-6 Astra, GPT-6 Sol, and GPT-6 Luna, allowing longer sessions before auto-compaction.

### Fixes

- **security:** Updated vulnerable dependencies, including protection against cross-origin MCP credential and request-body forwarding.

## [0.7.0] - 2026-11-03

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Highlights

- Added [pull request review](https://volt-cli.dev/docs/usage/#code-review) for Azure DevOps Services repositories, including publishing a review as one comment thread per inline finding and one for the summary. ([#985](https://github.com/volt-hq/Volt/issues/985))
  Volt authenticates with a personal access token from `VOLT_ADO_PAT` or `AZURE_DEVOPS_EXT_PAT`, or with the Azure CLI account, which it also uses when Azure DevOps refuses the token. Publishing again after a failure posts only the missing threads. Pull requests from forks and daemon review worktrees are not supported yet.
- Paired devices such as the phone app can now run extension commands you allow in `/extensions` (Remote commands) or the global setting [`extensions.<id>.remoteSafeCommands`](https://volt-cli.dev/docs/settings/#extensions), even when the extension did not mark them remote-safe.
- [Plan mode](https://volt-cli.dev/docs/quickstart/#switch-models) now looks like a first-class mode: the composer's border takes the Plan mode color, the transcript marks each switch between Build and Plan mode, a ready plan shows one cue with its actions as buttons at every width, and an approved plan's execution shows as a card with its checklist instead of the model's instructions and step ids.
  The plan pane, Plan Details, and the plan status above the editor share one look with the planning tools' transcript cards: a ◆ PLAN · PHASE badge, checklist items drawn as the cards draw them, a progress bar, and a pane divider that lights up while the pane is focused.

### Breaking Changes

- **themes:** Custom themes must define the new `planMode` color token.
  Add a [`planMode`](https://volt-cli.dev/docs/themes/#plan-mode-1-color) color to your theme's `colors` (for example `"planMode": "#56b6c2"`); Volt uses it for the composer border in Plan mode, the transcript's mode divider, and the plan status marks. A theme without it fails to load and Volt falls back to the built-in `dark` theme.
- **plan:** Approved-plan checklists now execute sequentially, with one current item and a committed start before completion.
  SDK callers and model tools must start the earliest unfinished executable leaf with `in_progress` in one committed update before completing it. An update may complete the current leaf and start the next, but cannot skip items, start parallel work, complete multiple leaves, or reopen completed work. Same-status evidence edits and current-item pauses remain supported.

  Use `request_replan` and obtain fresh approval to revisit completed work; returning to draft preserves completed leaves and evidence and resets active leaves to `pending`. Historical snapshots remain readable, but nonsequential current active plans require replanning, and nonsequential ready plans require Change Plan or feedback before reapproval.

### Improvements

- **daemon:** Sessions in Azure DevOps repositories are linked to their pull request, and its status is kept up to date in the background, as for GitHub. ([#985](https://github.com/volt-hq/Volt/issues/985))
- **jobs:** A foreground bash command that produces no output for its silence timeout now keeps running as a [background job](https://volt-cli.dev/docs/usage/#background-jobs) instead of being killed, and the model gets the job ID to collect its output with `jobs wait`.
  The silence timeout is still 300 seconds by default. Without the jobs tool, or while the conversation already runs 8 jobs, the command is killed as hung. The bash tool description now also tells the model not to pipe output through `tail`, `head`, or `sort` just to shorten it, since those hide progress until the command exits.
- **review:** The /review target selector offers the current branch's pull request from the daemon's link to it, without waiting on the code host, so Azure DevOps pull requests appear there too. ([#985](https://github.com/volt-hq/Volt/issues/985))
- **rpc:** Pull request review now selects its code-host provider from the repository remote, and `resolve_pr_review` and `prepare_pr_review` report that provider's id in `pullRequest.provider`.
  The value is `github` or `azure-devops`. Protocol clients should accept any provider id and treat `url` and `repository` as display values that provider owns; `@hansjm10/volt-protocol` types `provider` as a string.
- **tui:** A working draft now shows as the agent writes it: in the plan pane beside the conversation at 129x24 and larger, and as its title and outcomes above the editor in smaller terminals.
- **tui:** Reopening a conversation at startup with `--continue`, `--session`, or `--session-id` is faster, since Volt opens the session store once instead of several times.

### Fixes

- **plan:** Plan changes now continue through read-only revision and resubmission without a manual continuation message, while implementation still waits for explicit reapproval.
- **review:** Review accounting now reports the model-priced estimate instead of "unavailable", and requests with complete provider usage count as complete rather than partial.
- **windows:** Stopped /review and other daemon-run helper commands from briefly flashing a console window on Windows.

## [0.6.0] - 2026-10-23

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Breaking Changes

- **compaction:** Compaction and branch summaries now keep every file the session read or modified, including files from before an extension's compaction, files recorded by branch summaries, and files in a long abandoned branch. ([#953](https://github.com/volt-hq/Volt/issues/953))
  Every `branch_summary` entry now records the abandoned branch's files in required `readFiles` and `modifiedFiles` fields, whether Volt or an extension wrote the summary; built-in branch summaries no longer store them in `details`, and `BranchSummaryDetails` is removed. Sessions saved before this release that contain a branch summary no longer open; start a new session, or fork it from an entry before its first branch summary with an earlier release.

  SDK callers: a `ConversationSummarizer.summarizeBranch` result and a navigation `prepare` summary must include `readFiles` and `modifiedFiles`. Protocol clients receive both fields on `branch_summary` entries.

### Improvements

- **tools:** Bash calls can carry a short description, up to 10 words, that tool cards show as their title, with the command shown beneath it.

### Fixes

- **daemon:** Conversation workers and extension inventories now end every process still descended from them when they exit, however they exit, the same way on macOS, Linux, and Windows. ([#952](https://github.com/volt-hq/Volt/issues/952), [#971](https://github.com/volt-hq/Volt/issues/971))
  A process whose parent exited first, such as a server started with `nohup … &` through the bash tool, keeps running when a worker stops; on macOS and Linux a worker crash can still end it. See [daemon.md](https://github.com/volt-hq/Volt/blob/main/packages/coding-agent/docs/daemon.md#processes-a-conversation-started).
- **examples:** Updated the sandbox extension example's shell-quote dependency to 1.12.0 for GHSA-pqg4-j6r4-53mv, which also fixes sandboxed commands containing both `'` and `!` (for example `echo 'hi!'` printed `hi\!`). ([#844](https://github.com/volt-hq/Volt/issues/844))
- **remote:** A phone opening a conversation in use by another client now gets a conversation_in_use rejection naming its workspace and session instead of a handshake protocol error. ([#962](https://github.com/volt-hq/Volt/issues/962))

## [0.5.0] - 2026-10-21

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Highlights

- Background jobs can carry a short [description](https://volt-cli.dev/docs/usage/#background-jobs) that job lists, the work status, job cards, and completion notices show instead of the raw command.
  Job cards now read in plain words ("wait for Run the unit tests", "check on …", "cancel …", "list background jobs") and name the job by its label instead of its id, also while a wait runs. Their table shows "Running" instead of "Running at capture", a Command or Agent type instead of the tool name, and job ids only when expanded.

### Breaking Changes

- **sdk:** A protocol `Profile` now groups its projection settings under `Profile.projection`. ([#935](https://github.com/volt-hq/Volt/issues/935))
  Read `fidelity`, `includes`, `source`, and `sourceCut` from `profile.projection` (the exported `Projection` type) instead of from `Profile`, and `textScalars` and `presentationBytes` from `profile.projection` instead of from `ProfileLimits`. Passing `localProfile` to `serveConnection` is unchanged.
- **remote:** Require log generation when resuming cached conversations so a recreated session cannot mix old and new history. ([#957](https://github.com/volt-hq/Volt/issues/957))
  Update hosts and clients together, including volt-app's generation-fenced resume milestone in [#464](https://github.com/volt-hq/volt-app/issues/464). Keep each snapshot's required `sessionGeneration` alongside its fold and ordinal, and send it with numeric `subscribe.after`. A fresh `after:"snapshot"` request must omit it. Discard ordinal-only recovery records rather than inferring a generation; a generation-mismatch snapshot replaces the old fold and entry-keyed overlays. ProtocolClient and its observations carry the generation automatically.

### Improvements

- **compaction:** Compaction now says how much smaller the context got and how long it took, and explains when a long conversation had to be summarized in parts.
- **compaction:** Extension-provided compaction summaries now keep your earlier messages verbatim and the file lists, which Volt appends to every checkpoint it installs.
- **daemon:** Phone conversation opens no longer load the whole session or start a session store worker per lookup, cutting reconnect latency ([#934](https://github.com/volt-hq/Volt/issues/934)).
- **remote:** Phones open long conversations faster and with about half the bytes: the host sends the newest 100 entries (older ones still load with "Load earlier"), prepares the snapshot from only those, reuses that work when the conversation is reopened or opened on another phone, and redacts workspace paths several times faster ([#935](https://github.com/volt-hq/Volt/issues/935)).
- **review:** Reviews now include optional (P3) findings by default; pass --include-optional=false to leave them out.
- **tui:** The terminal shows tool call durations from the host, so they stay correct after reconnecting or redrawing and appear in resumed sessions. ([#925](https://github.com/volt-hq/Volt/issues/925))

### Fixes

- **compaction:** Extension-provided compactions that keep messages from an invalid boundary, such as one before what the previous compaction kept or one that would keep a tool result without its call, now fail without committing instead of rebuilding a broken context.
- **compaction:** Fixed auto-compaction failing with "Compaction summary exceeded the character limit" in long sessions: compaction now starts earlier, keeps each summary within a length budget, regenerates an oversized summary shorter, and keeps your earlier messages verbatim across repeated compactions.
  A compaction whose result would not fit the context window, or would immediately trigger another automatic compaction, now fails before anything is committed and says what to change. Checkpoints list modified files before read files and shorten long file lists with a count; the complete lists stay in the compaction details. When a long conversation is summarized in parts, each part aims shorter, so fewer are rejected as oversized and regenerated.
- **daemon:** Removing a managed worktree no longer fails once 32 removed checkouts fill the recovery folder: the oldest ones that were clean are deleted to make room.
- **models:** GitHub Copilot now defaults to GPT-6.1 Sol because Copilot retired GPT-5.4, and Copilot's GPT-6 models now use the Responses API.
- **remote:** A phone's conversation open that the same phone's newer connection replaced, or whose conversation host exited or did not take it up in time, is now rejected as retryable, so the app retries it instead of clearing the selected agent. ([#947](https://github.com/volt-hq/Volt/issues/947))
- **remote:** Phones and terminals now receive the final frame a conversation host wrote before it exited, such as why the conversation ended, instead of a reset. ([#937](https://github.com/volt-hq/Volt/issues/937))
- **tui:** Pasted screenshots and image paths are resized to fit prompt attachment limits instead of failing submission with a UTF-8 size error.

## [0.4.0] - 2026-10-17

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Highlights

- Extensions can run agents as conversation work with [ctx.subagents](https://volt-cli.dev/docs/extensions/#ctxsubagents): start one in a directory of the conversation or a managed worktree, under turn, token, cost, and time limits, and get its result.
- Extensions can start reviews on any review engine with [ctx.reviews](https://volt-cli.dev/docs/extensions/#ctxreviews), read their results, record finding outcomes, and post a complete pull request review as a chosen GitHub CLI account with a trailer.
- Extensions in daemon-hosted conversations can list and create the managed worktrees of the conversation's repository with [ctx.worktrees](https://volt-cli.dev/docs/extensions/#ctxworktrees), and run subagents in them.

### Breaking Changes

- **mcp:** OAuth credentials for HTTP MCP servers are now bound to the authorization server that issued them and are never sent to a different one named by the MCP server, fixing GHSA-6qxp-vccf-f47h. ([#843](https://github.com/volt-hq/Volt/issues/843))
  Migration: stored MCP OAuth tokens and client registrations saved by earlier versions carry no authorization server binding and are discarded, so authenticate each affected server again with `volt mcp auth <server>` or `volt mcp auth-device <server>`. A server configured with a pre-registered `auth.clientId` must also set `auth.issuer` to the authorization server URL that client is registered with; without it, authentication fails. If a Volt client may have connected to an untrusted MCP server while holding OAuth credentials, rotate the affected client secrets and revoke their tokens.
- **packages:** Each pinned git ref is now its own package with its own checkout, so store packages from the same repository install side by side instead of replacing each other. ([#659](https://github.com/volt-hq/Volt/issues/659))
  Migration: `volt install git:host/user/repo@new-ref` now installs the new ref beside the installed one instead of moving it. To move a package to a new ref, `volt remove git:host/user/repo@old-ref` and install the new one. `volt remove`, `volt update`, and `volt store remove` with a repository source without a ref still act on the repository's pinned ref when it is the only one configured in the scope, and fail when there are several; name the ref then. A user-scope and a project-scope entry of one repository at different refs are now two packages that both load: when they declare the same extension id, the user-scope one runs and the project one is reported as not loaded, so remove the entry you do not want. Existing pinned packages are cloned again into `<path>@<ref>` on the next start; their previous checkout at `<path>` is no longer used and can be deleted.

  `volt store update` installs a catalog package's new pin beside the installed one and replaces it once its permissions are acknowledged; declining keeps the installed pin. Installing a catalog package that is already installed at another pin points to `volt store update`.
- **config:** Volt no longer migrates or reads configuration, credential, package, daemon, and remote-host files in pre-release formats.
  Migration: rename pre-namespaced ids in `keybindings.json` (for example `cursorUp` to `tui.editor.cursorUp`, `expandTools` to `app.tools.expand`) using the ids `/hotkeys` lists. In `settings.json`, replace `queueMode` with `steeringMode`, `websockets` with `transport` (`"websocket"` or `"sse"`), a `skills` object with a list of skill directories plus `enableSkillCommands`, and `retry.maxDelayMs` with `retry.provider.maxRetryDelayMs`. Move credentials from `oauth.json` or `settings.json` `apiKeys` into `auth.json` with `/login`, and rename a `commands/` directory to `prompts/`. User npm packages are no longer loaded from the global npm or pnpm root; Volt installs them into `~/.volt/agent/npm` on the next start. A `remote/iroh-host.json` from before the daemon is no longer imported, regenerating a daemon `state.json` from before access grants (`volt daemon regenerate-state` or `/remote`) now starts empty state with a new Iroh identity, and a `state.json` missing any host-state section or a workspace's generation record is reported as invalid instead of being filled in; pair phones again. SDK: `InteractiveModeOptions.migratedProviders` is removed, the daemon runtime factory takes `toolPolicy` instead of `allowTools`, the `IrohRemoteGrantedClient`, `IrohRemoteGrantedRevokedClient`, and `IrohRemoteGrantedPendingPairingTicket` types are removed because every record now carries `rpcGrant`, and every `IrohRemoteHostState` section is required. Daemon control protocol: `status_result` no longer carries `capabilities`, and `revokedClients`, `remotePolicy`, and each client's `allowedTools`, `usesDefaultTools`, and `rpcGrant` are always present.
- **sdk:** Session event listeners now share one deeply frozen event typed `DeepReadonly<AgentSessionEvent>`, so streaming costs less CPU when several observers watch a conversation. ([#772](https://github.com/volt-hq/Volt/issues/772))
  Migration: a listener that changed the event it received must build its own values from it instead; writing to an event now throws, and `AgentSessionEventListener`, `SubagentEvent`, and review `onSessionEvent` callbacks receive `DeepReadonly<AgentSessionEvent>` from `@hansjm10/volt-ai`. Replace `session.subscribeRuntimeEvents(listener)` with `session.paceRuntimeEvents(pace)`: the pace is awaited after each loop event and receives no event. Live items for the streaming assistant message are read-only types.

### Improvements

- **daemon:** Reduced CPU use while a large tool call streams: the live state no longer re-parses the call's whole argument text on every delta. ([#775](https://github.com/volt-hq/Volt/issues/775))
- **daemon:** Reduced per-token streaming overhead when no extension handles message or tool execution events. ([#750](https://github.com/volt-hq/Volt/issues/750))
- **jobs:** A background bash or subagent call no longer shows a "Background job" card that kept saying "Started"; the job's live state under the call is the only status shown.
- **remote:** Paired devices can list a workspace's extensions and review engines before a conversation is open.
- **remote:** Paired devices now time tool calls by the host's clock, and calls in a conversation's history keep how long they took. ([#923](https://github.com/volt-hq/Volt/issues/923))
- **remote:** Paired phones now see this computer's name (for example "Jordan's MacBook Pro") instead of only its node ID, including before an agent is open.
- **remote:** Reduced the host CPU each paired device costs while a long answer or tool call streams: path redaction now processes only the newly streamed text instead of the whole message on every token. ([#820](https://github.com/volt-hq/Volt/issues/820))
  Arguments that stream on one long line, such as a file a tool call writes, now reach the device in larger steps.
- **review:** Review runs record the label of the engine that produced them, so clients, posted pull request reviews, and a refused rerun name a past run's engine (such as Swarm) instead of its id.
- **review:** Reviews on every engine can run the project's checks and tests: the reviewTools setting and the tools of ctx.reviews.start now apply to extension engines, and the reviewSetup setting or the setup of ctx.reviews.start first runs a command, such as installing dependencies, in each review checkout.
  A review an extension starts can also follow the previous round of a review loop: it reviews everything again, keeps the id of each finding still open, and closes the ones it finds fixed where they were found. It can also collect follow-ups: verified defects it notices outside the change, kept apart from the findings with a fingerprint that identifies the same defect across reviews.
- **rpc:** The RPC contract declares review run `startedAt`, `endedAt`, `usageUpdatedAt`, and `acknowledgedAt` and the live phase's run and compaction `startedAt` as safe non-negative integer epoch milliseconds (`RpcEpochMilliseconds`) instead of unrestricted numbers. ([#316](https://github.com/volt-hq/Volt/issues/316))
- **rpc:** The RPC contract declares the retry start time, prompt-cache times, worktree creation times, finding-outcome creation time, and daemon status times (paired, last seen, revoked, re-pair approved, and daemon start) as safe non-negative integer epoch milliseconds (`RpcEpochMilliseconds`) instead of unrestricted numbers. ([#842](https://github.com/volt-hq/Volt/issues/842))
- A collapsed failed command now shows its last lines and how it ended, and a collapsed edit shows the first 16 lines of its diff. ([#921](https://github.com/volt-hq/Volt/issues/921))

### Fixes

- **docs:** Fixed the keybindings action tables to list the actual defaults for thinking-level cycling, new line, line start and end, and editor page up and down. ([#797](https://github.com/volt-hq/Volt/issues/797))
- **docs:** Fixed the keybindings Custom Configuration and Emacs examples so ctrl+p moves the cursor up instead of cycling models. ([#796](https://github.com/volt-hq/Volt/issues/796))
- **docs:** Fixed the keybindings Vim example so alt+j moves the cursor down instead of opening the work inspector. ([#792](https://github.com/volt-hq/Volt/issues/792))
- **docs:** Listed the custom messages that `message_start` and `message_end` fire for in the extensions guide. ([#869](https://github.com/volt-hq/Volt/issues/869))
- **docs:** Listed the prompt history, selection left/right/toggle, focus traversal, and review tools toggle actions in the keybindings action tables. ([#804](https://github.com/volt-hq/Volt/issues/804))
- **extensions:** Changing an entry or header read through `ctx.sessionManager` no longer changes the session's committed entries. ([#855](https://github.com/volt-hq/Volt/issues/855))
- **extensions:** Changing the `parameters` or `promptGuidelines` that `volt.getAllTools()` returns no longer changes the schema the model is offered and tool arguments are validated against, or the system prompt, in that session or, for built-in tools, in any other session. ([#794](https://github.com/volt-hq/Volt/issues/794))
- **extensions:** Changing the `sourceInfo` that `volt.getAllTools()` or `volt.getCommands()` returns no longer changes the session, so an extension tool that overrides a built-in can no longer pass as the trusted built-in. ([#789](https://github.com/volt-hq/Volt/issues/789))
- **extensions:** Extension handlers of agent loop events such as turn_end and message_update each get their own copy of the event, so one handler's change no longer reaches later handlers, session listeners, or clients. ([#773](https://github.com/volt-hq/Volt/issues/773))
- **extensions:** Extension session_before_compact and session_before_tree handlers each get their own copy of the preparation, so a handler that returns no result no longer changes what Volt's default summary or later handlers receive. ([#849](https://github.com/volt-hq/Volt/issues/849))
- **extensions:** Extension session_before_switch handlers each get their own copy of the event, so a handler that changes targetSessionRef no longer changes which session Volt opens or what later handlers see. ([#852](https://github.com/volt-hq/Volt/issues/852))
- **extensions:** Extension session_compact and session_tree handlers each get their own copy of the event, so a handler that changes compactionEntry or summaryEntry no longer changes the session's saved entry or what later handlers see. ([#853](https://github.com/volt-hq/Volt/issues/853))
- **extensions:** Work-detail actions can now open and cancel subagent runs started by the same extension.
- **extensions:** Prevented worktree operations from targeting the enclosing repository when a conversation runs in a nested repository inside a managed checkout.
  The worktree example now checks checkout availability and explains how to handle archived worktrees without reusing a missing checkout or its reserved id.
- **extensions:** Made managed worktrees visible and removable across primary and linked checkouts of the same Git repository within a workspace.
  Worktree creation keeps the selected source checkout's default branch or commit, even when the primary checkout is outside the workspace.
- **extensions:** Extensions can no longer change the content, details, or display of the host's custom messages (review, work_notice, plan, and subagent recovery messages) through a message_end replacement; passing one through unchanged still works. ([#867](https://github.com/volt-hq/Volt/issues/867))
- **extensions:** Extensions can no longer commit the host's custom message types (review, work_notice, plan, and subagent recovery messages) through a before_agent_start message or a message_end replacement. ([#865](https://github.com/volt-hq/Volt/issues/865))
- **extensions:** Fixed an `input` handler that mutated `event.images` changing the images committed with the prompt and seen by later handlers. ([#781](https://github.com/volt-hq/Volt/issues/781))
- **extensions:** Fixed a `before_agent_start` handler that mutated `event.images` changing the images committed with the prompt and seen by later handlers. ([#609](https://github.com/volt-hq/Volt/issues/609))
- **extensions:** Editing the `before_provider_request` payload in place now changes only that request instead of the registered tool parameter schemas, which for built-in tools reached every session in the process. ([#806](https://github.com/volt-hq/Volt/issues/806))
- **extensions:** Changing an entry or header read through `writer.sessionManager` in a `ctx.newSession()` setup callback no longer changes the new session, and the view no longer exposes host-only session manager methods. ([#858](https://github.com/volt-hq/Volt/issues/858))
- **extensions:** Extensions can no longer write the host's custom message types (review, work_notice, plan, and subagent recovery messages) through the writer a new session's setup gets. ([#862](https://github.com/volt-hq/Volt/issues/862))
- **extensions:** Subagents an extension starts now close their conversation when the run ends in daemon-hosted conversations too, and ctx.worktrees can remove a worktree and create one on an existing branch, so an extension can free checkouts it is done with.
- **extensions:** Fixed `before_agent_start` handlers and extension commands that mutated `systemPromptOptions` changing the skills and context files the session had loaded; each now receives a copy. ([#782](https://github.com/volt-hq/Volt/issues/782))
- **mcp:** Redacted the value after a secret-named flag such as `--token` or `--password` in array arguments written to the MCP audit log. ([#883](https://github.com/volt-hq/Volt/issues/883))
- **mcp:** Fixed MCP error and audit-log redaction of `Authorization` values with auth-params, such as Digest `response`/`nonce`/`cnonce` or OAuth 1.0 `oauth_signature`, and of `Authorization <scheme> <credential>` without a separator, which left credentials in clear text. ([#900](https://github.com/volt-hq/Volt/issues/900))
  Every auth-param is redacted, including quoted values that contain commas. The `Bearer`, `Basic`, and `token` schemes stay visible.
- **mcp:** Fixed MCP error and argument redaction of `Authorization` values such as `Bearer <token>`, `Bot <token>`, or a quoted `"Bearer <token>"`, which hid the scheme but kept the credential and wrote it to the MCP audit log. ([#884](https://github.com/volt-hq/Volt/issues/884))
  The `Bearer`, `Basic`, and `token` schemes stay visible. With any other scheme, or none, the whole value is redacted up to the next `,`, `;`, quote, or line end.
- **mcp:** Fixed MCP error and argument redaction leaving secrets in clear text after a quoted key such as JSON's `"access_token"` or after `API key:`, including in the MCP audit log. ([#881](https://github.com/volt-hq/Volt/issues/881))
  A quoted string value is now redacted through its closing quote, also inside JSON-encoded text, and an object or array value under a secret key is redacted whole.
- **mcp:** Fixed MCP error, argument, and audit-log redaction missing quoted credentials after leading whitespace and a known authorization scheme, Basic Base64 credentials without digits, or later Cookie values after empty or valueless segments.
- **mcp:** Prevented adversarial text from exposing earlier secrets when MCP redaction reaches its parsing limit.
  When the parsing limit is reached, the entire error or string argument is redacted, including in the MCP audit log.
- **mcp:** Fixed MCP error and argument redaction keeping request signatures such as a presigned URL's `X-Amz-Signature`, an Azure SAS `sig`, or an OAuth 1.0 `oauth_signature` in clear text, including in the MCP audit log. ([#902](https://github.com/volt-hq/Volt/issues/902))
- **mcp:** Kept MCP OAuth error messages such as "token endpoint must use HTTPS" readable while still redacting `token: value`, `token=value`, `--token value`, and credential-like values such as `invalid token ghp_abc123`. ([#876](https://github.com/volt-hq/Volt/issues/876))
- **mcp:** Fixed MCP error and argument redaction leaving parts of secrets in clear text, including in the MCP audit log: quoted values with spaces after any key, a scheme other than Bearer or Basic, a quoted value that starts with a line break, and keys such as `cookie`, `passphrase`, `pwd`, and `auth`. ([#904](https://github.com/volt-hq/Volt/issues/904), [#907](https://github.com/volt-hq/Volt/issues/907), [#908](https://github.com/volt-hq/Volt/issues/908), [#910](https://github.com/volt-hq/Volt/issues/910))
  A quoted value after a key is now redacted through its closing quote, keeping the quotes, and an object or array after a key is redacted whole.

  Quoted credential-like values after whitespace alone are also detected when their content starts with whitespace. Quoted credentials after unknown schemes and all Cookie header pairs are redacted; Set-Cookie attributes stay readable.
- **mcp:** Fixed MCP connections forgetting the OAuth client registered during browser sign-in, which forced a new sign-in once the access token expired. ([#878](https://github.com/volt-hq/Volt/issues/878))
- **models:** NVIDIA now defaults to Nemotron 3.5 Super VL because NVIDIA retired Nemotron 3 Super.
  The model lists also drop the other models their providers retired. Choose another NVIDIA model with /model or --model if you prefer a different default.
- **remote:** Fixed a paired device being sent the start of a workspace path when the host resent a streaming answer, after redaction rewrote text it held or when the device joined mid-stream. ([#823](https://github.com/volt-hq/Volt/issues/823))
- **remote:** Fixed a paired device sometimes missing the last frame of a relayed conversation stream, such as the notice that its workspace was unregistered, when it sent another frame as the stream closed ([#800](https://github.com/volt-hq/Volt/issues/800)).
- **remote:** Paired devices keep receiving streaming tool call arguments past a JSON escape such as `\n` instead of only the finished call. ([#824](https://github.com/volt-hq/Volt/issues/824))
  Streaming text no longer resends the whole message, with the start of an unfinished path in it, when a delta ends inside a word the device already shows part of.
- **remote:** Paired phones no longer receive host paths under the worktrees root when text names them through a symlinked agent directory. ([#930](https://github.com/volt-hq/Volt/issues/930))
- **remote:** Remote host state with a negative, fractional, or unsafe pairing or worktree timestamp now fails to load with a clear error instead of breaking daemon status, client, and worktree responses. ([#861](https://github.com/volt-hq/Volt/issues/861))
- **remote:** Fixed a paired device sometimes losing the answer to an intent that ends its relayed conversation stream, such as unregistering its workspace, when it sent another frame before the stream closed ([#793](https://github.com/volt-hq/Volt/issues/793)).
- **remote:** Fixed a paired device being sent the start of a workspace path from a tool call whose arguments were still streaming, when the host resent a streaming answer or the device joined mid-stream. ([#830](https://github.com/volt-hq/Volt/issues/830))
- **review:** A review on an extension engine that follows an earlier run now decides every earlier finding, so a review loop on any engine can come back clean.
  The host verifies, with the review verifier model, each earlier finding the engine neither decided nor reported again. Before, such a finding stayed open in every later round, so the review never came back clean.
- **review:** Review discussion intents now reject a stale branch as `stale` and a reused reset request id as `conflict`, and report other failures with their own message instead of as an unavailable review source. ([#818](https://github.com/volt-hq/Volt/issues/818))
- **review:** Review run lists and results skip a stored run or acknowledgment whose timestamp is negative, fractional, or beyond the safe integer range instead of sending it to clients. ([#841](https://github.com/volt-hq/Volt/issues/841))
- **rpc:** Assistant transcript items now separate their text blocks with a blank line in `text`, and review discussion or source-unavailable failures reach protocol clients as `unavailable` instead of `failed`. ([#636](https://github.com/volt-hq/Volt/issues/636))
- **sessions:** Fixed a message the host lost while sending it blocking every later message in the session: `/discard-stuck` and the `discard_client_input` intent now discard it without sending it again. ([#492](https://github.com/volt-hq/Volt/issues/492))
- **sessions:** Listed conversations that only ran work, such as extension command work, in /resume, volt -r, and remote session lists. ([#801](https://github.com/volt-hq/Volt/issues/801))
- **subagents:** Oversized duration limits now fail validation instead of cancelling subagents immediately.
- **tui:** Durations past a minute now show as minutes, hours, and days (`47m 12s`, `1h 2m`) in `/work`, tool cards, bash output, and subagent status instead of raw seconds. ([#836](https://github.com/volt-hq/Volt/issues/836))
  The working indicator and `/remote` use the same format, so `/remote` now shows seconds past a minute and days past a day.
- **tui:** Fixed text after a non-SGR terminal escape sequence, such as a cursor movement, being measured as part of the escape, which let lines overflow the terminal width. ([#751](https://github.com/volt-hq/Volt/issues/751))
- **tui:** Fullscreen link clicks open only http and https links; a click on a file:, smb:, or custom-scheme link shows a notice instead of launching its handler. ([#697](https://github.com/volt-hq/Volt/issues/697))
- **update:** On Windows, `volt update` now explains how to update a standalone, source checkout, or other unrecognized installation and shows where the running volt is, and for yarn and bun installs it prints the command to run instead of only rejecting the update. ([#553](https://github.com/volt-hq/Volt/issues/553))

## [0.3.0] - 2026-10-10

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Highlights

- Interactive Volt runs its conversations in the Volt daemon's [conversation workers](https://volt-cli.dev/docs/daemon/#conversation-workers), so closing the terminal leaves a conversation running and several terminals can attach to the same one. ([#585](https://github.com/volt-hq/Volt/issues/585))
  Volt starts the daemon when none runs and shows the terminal while the conversation starts; what you type meanwhile is sent once it is ready. `volt -c`, `-r`, and `--session` reattach to a conversation that is still running, including a turn in progress. Quitting while a turn runs asks whether to stop it or leave it running in the background. When a conversation's worker exits or the daemon restarts, the terminal keeps its transcript, shows "Reconnecting..." or "Host restarting...", and resumes where it was; after `volt daemon stop` it starts the daemon again after 10 seconds. A daemon started this way exits after five minutes without conversations, terminals, or paired devices. A daemon of another Volt version is restarted when it runs nothing; otherwise Volt asks you to run `volt daemon restart`.
- The [Volt daemon](https://volt-cli.dev/docs/daemon/#cli) now runs in standalone binaries, `--omit=optional` installs, and on Intel Macs, serving the TUI and conversation workers with phone transport unavailable, and the TUI connects to it on Windows and in standalone binaries.
  A daemon without phone transport refuses pairing with guidance in `volt daemon status`, `volt remote pair`, and `/remote`; workspace, worktree, and device revocation commands keep working. `volt daemon status` exits 0 when phone transport is unavailable only because the build lacks it (`native_binding_missing`); `volt remote status` still exits nonzero. A standalone binary starts its daemon and workers by re-running its own executable, and its daemon, including one the login service starts, resolves PATH and the rest of the environment from the user's login shell like an npm install does. Local clients, conversation workers, and relays now prove their token instead of sending it, bound to a fresh daemon challenge and the socket they dialed, and only trust a daemon that proves it back, so a stale Windows pipe name taken over by another account is never trusted and a hello it captures works nowhere else.
- Extensions can run [background work](https://volt-cli.dev/docs/extensions/#voltregisterworkkindname-kind) that every client sees, follows, and cancels. ([#585](https://github.com/volt-hq/Volt/issues/585))
  An extension registers a kind with `volt.registerWorkKind(name, kind)` and starts its work with `ctx.startWork(name, { title, input }, run)`: the work is recorded in the conversation as `ext:<extension>/<name>`, reports progress, checkpoints, and output, and ends with a result that can ride the model's next turn (`delivery: "message"`) or wake it (`"wake"`). Only the registering extension starts its kinds, and reloading the extensions interrupts their running work. A paired device cannot read the output of work whose extension kind the host no longer knows. A stop that delivers queued input no longer starts an empty turn when only such a quiet notice is queued.
- Extensions can be [enabled and disabled](https://volt-cli.dev/docs/extensions/#enabling-and-disabling) while a session runs, from `/extensions`, `/extensions enable|disable <id>`, or the `set_extension_enabled` intent, and every open conversation follows without `/reload`. ([#585](https://github.com/volt-hq/Volt/issues/585))
  `extensions.<id>.enabled` in global or trusted project settings decides whether an extension runs; a disabled extension's factory never runs. Disabling one removes everything it contributed (hooks, commands, intents, shortcuts, completion providers, providers, status items, panels, its title, and pending dialogs), cancels its running work, and removes its tools at the next turn boundary once its running tool calls finish. Enabling one whose permissions are not acknowledged asks the client that enables it to acknowledge them; a paired device with `host.manage.v1` may disable extensions but enables only acknowledged ones. Extensions hear `activate` and `deactivate` (`startup`, `enable`, `disable`, `reload`), `session_start` gains reason `enable` and `session_shutdown` reason `disable`. The `extensions` query lists every extension with its state and permissions, and work records keep the remote capabilities their kind required.

### Breaking Changes

- **agent:** Removed `AgentHarness`, its `Session` storage, and agent-core's built-in compaction, JSONL and in-memory session storage, skill and prompt-template loading, `NodeExecutionEnv` and the `./node` entry point, and `AgentState`; the `Conversation` kernel is agent-core's only stateful runtime. ([#585](https://github.com/volt-hq/Volt/issues/585))
  Open a conversation over a log with `await Conversation.open({ log, stream, resolveModel, tools, systemPrompt, policy })` instead of constructing `AgentHarness` with a `Session`. Use `InMemoryConversationLog` or implement `ConversationLog`; the log replaces `SessionStorage`, and its ordinals replace projection cursors, guards, and mutation receipts. Submit input with `prompt`, `steer`, and `followUp` and await the admission's `completion` instead of `run()`, `prompt()`, or `reserveRun()`/`runReserved()`; delivery owners are gone because the conversation commits each delivery itself. Harness event handlers become `ConversationPolicy` hooks (`transformContext`, `beforeProviderPayload`, `afterProviderResponse`, `beforeToolCall`, `afterToolCall`, `messageEnd`, `prepareDelivery`, `nextAction`, `requestBoundary`, `retry`, `compaction`), and `subscribe` delivers `ConversationEvent`s. Resolve credentials in your `stream` function. Coding Agent provides its own compaction, storage, skills, and prompt templates.

  Removed exports: `AgentHarness`, `AgentHarnessError`, `AgentHarnessOptions`, `AgentHarnessEvent`, `AgentHarnessStreamOptions` (use `ConversationStreamOptions`), `AgentHarnessNextActionPolicy` (use `ConversationPolicy["nextAction"]`), the other `AgentHarness*` types, the harness event types (`QueueUpdateEvent`, `ToolCallEvent`, `ToolResultEvent`, and the rest), `AgentState`, `NodeExecutionEnv`, `Session`, `SessionStorage` and its snapshot, cursor, mutation, and receipt types, `SessionError`, the `SessionTreeEntry` entry types, `buildSessionContext` and `SessionContext` (use `fold` and `buildContext`), the delivery-owner types (`AgentDeliveryOwner`, `AgentDelivery`, and their contexts and outcomes), `AgentRunResult`, `AgentRunSnapshot`, and `toError`. `AgentHarnessAdmissionGate` is now `AdmissionGate`, and suspended admission throws `ConversationError` with code `busy`.
- **ai:** The AI library now streams through clients created with `createAiClient`, each with its own providers, models, OAuth providers, and credential source, instead of process-wide registries; it no longer reads API keys from environment variables, and the `volt-ai` login command is removed.
  To migrate, create a client with `createAiClient({ providers: builtInProviders(), models: builtInModels(), credentials })` and call `client.stream`, `complete`, `streamSimple`, `completeSimple`, `refreshPromptCache`, and `generateImages` where you called the global functions; register custom APIs with `client.registerProvider` and OAuth implementations with `client.registerOAuthProvider` (the built-ins come from `builtInOAuthProviders()` in `@hansjm10/volt-ai/oauth`). Pass API keys per request or through a `CredentialSource`, whose `resolve({ model, signal })` the client consults before each request; a rejection fails the request with an `auth` error. `registerFauxProvider` is now `createFauxProvider`, which returns a provider to register on a client.

  In `@hansjm10/volt-agent-core`, `agentLoop` and `agentLoopContinue` require a stream function (for example `client.streamSimple`), and `AgentLoopConfig.getApiKey` is removed.

  In Volt, extensions' `registerProvider` calls are unchanged. Each model registry owns a client (`ctx.modelRegistry.client`) that resolves credentials from auth.json, OAuth refresh, environment variables, and models.json, so extensions make model calls with `ctx.modelRegistry.client.complete(...)` instead of resolving keys themselves. `compact`, `generateSummary`, and `generateBranchSummary` take a required stream function instead of `apiKey`, `headers`, and `env`. Use Volt's `/login` instead of `npx @hansjm10/volt-ai login`.
- **ai:** `calculateCost` no longer writes `usage.cost` in place; it returns a new cost that records the `priceVersion` of the price table it used, and `@hansjm10/volt-ai` now exports TypeBox schemas for messages, content blocks, usage, and model metadata.
  To migrate a custom provider or extension that called `calculateCost(model, usage)` for its side effect, assign the result instead: `usage = { ...usage, cost: calculateCost(model, usage) }`. The second argument only needs the token counts (`input`, `output`, `cacheRead`, `cacheWrite`, and optionally `cacheWrite1h`).

  The schemas are also exported from the `@hansjm10/volt-ai/schemas` subpath, which loads only TypeBox.

  The RPC contract artifact now declares the optional `usage.cost.priceVersion` on assistant messages and the optional `promptCache` model metadata the host already sent with `RpcModel` and `RpcCatalogModel`.
- **ai:** The AI library no longer reads `VOLT_*` environment variables, no longer carries `clientMessageId` on user messages, and no longer applies the conversation replay policy inside providers; callers apply the new `applyReplayPolicy(messages)` before each request.
  Volt itself reads `VOLT_CODEX_REQUEST_DIAGNOSTICS` and `VOLT_OAUTH_CALLBACK_HOST` from the process environment as before, and takes prompt cache retention from the `promptCache.retention` setting. Direct users of `@hansjm10/volt-ai` pass `cacheRetention: "long"` (default `"short"`), `requestDiagnostics: true` for OpenAI Codex request fingerprints, and `callbackHost` in OAuth login options instead. `resolvePromptCacheRetention(model, cacheRetention, options)` no longer takes an `env` argument.

  `UserMessage` and `UserMessageSchema` no longer have `clientMessageId`. Volt stores a client input identity on the session entry beside the message (`{"type":"message","message":{...},"clientMessageId":"..."}`) instead of inside it; existing session files are not migrated. Transcript projections are unchanged.

  Providers now send the messages they are given. Apply `applyReplayPolicy(messages)` (drops errored and aborted turns with their tool results, explains rejected tool calls, synthesizes missing tool results) to the history before calling `stream`, `complete`, `streamSimple`, `completeSimple`, or `refreshPromptCache`; `agentLoop` and `Conversation` in `@hansjm10/volt-agent-core` apply it for you. `onPayload` no longer receives `ProviderPayloadMetadata`, and `toolResultMessageIndices` is removed: Volt marks background-job results collected when they are in the replayed context of a request whose payload hook left the payload unchanged and whose response completed successfully.
- **ai:** Every built-in provider now streams through one shared runner with one retry policy: `maxRetries` (default 0) retries only rate-limit, overload, server, network, and timeout failures, and only before a response starts streaming.
  Each retry waits the server-requested delay, or 1s doubling per attempt, capped at `maxRetryDelayMs`; a server-requested delay above the cap fails immediately. Provider SDKs no longer retry on their own, so Amazon Bedrock no longer makes its two built-in SDK retries: set `maxRetries` (in Volt, `retry.provider.maxRetries`) to retry at the provider level. OpenAI Codex no longer retries quota, authentication, or other rejected requests. An aborted request now always reports "Request was aborted", and a stream emits its `start` event once the provider accepts the request.

  Custom providers can implement only request building and fragment parsing: pass a `StreamProvider` definition to `createProviderStream`, which owns the event stream, abort mapping, retries, and the terminal event.
- **ai:** Failed assistant messages now carry a typed `error` (`{ kind, retryable, providerCode?, message }`) instead of `errorMessage`, and Volt decides automatic retries and context-overflow compaction from that error rather than by matching error text.
  `kind` is one of `rate_limit`, `overloaded`, `server`, `network`, `timeout` (retryable), or `quota`, `auth`, `invalid_request`, `context_overflow`, `refusal`, `invalid_tool_call`, `stream_limit`, `aborted`, `unknown`. Providers set it from HTTP status codes and provider error types, so quota and billing limits are never retried and a provider's own wording no longer changes the decision.

  To migrate, read `message.error?.message` where you read `message.errorMessage`, and check `message.error?.retryable` or `message.error?.kind` instead of matching its text. Custom providers report failures through the stream runner (`createProviderStream`): throw `ProviderStreamError(kind, message)` or supply `mapError`; error fragments pushed into `AssistantStreamNormalizer` take `error: ProviderError` instead of `errorMessage`, and `fauxAssistantMessage` takes `error` instead of `errorMessage`. Session files and the RPC contract store the assistant message's `error` object (`RpcProviderError`) in place of `errorMessage`; the agent proxy protocol's `error` event carries `error` as well. An extension that rewrote `errorMessage` in `message_end` to trigger compaction should set `error.kind` to `"context_overflow"` instead.
- **daemon:** Conversation leases are gone: the session list reports a conversation as `attached` or `detached` in its worker, and phones are never refused `busy` while a desktop TUI takes a conversation over. ([#585](https://github.com/volt-hq/Volt/issues/585))
  Every conversation runs in a daemon worker that keeps it for its whole life, so nothing hands a conversation between processes any more. A paired device's `sessions` query reports `runtimeState` as `attached` (a TUI's or a phone's stream of the session is open, or its worker is still starting) or `detached` (a worker keeps it open with no client attached), and omits it when no worker hosts the session; `tui-owned`, `daemon-active`, `daemon-detached`, and `daemon-draining` no longer occur. A phone's stream relayed to a worker that closed it ends with relay close reason `worker_disconnected` (formerly `tui_disconnected`); `lease_transferred` no longer occurs. `volt daemon status` and `volt remote status` list conversation workers instead of leases, and `/remote` and `/worktree` reach the daemon through the TUI's own connection to it.

  Migration: phone clients decode `runtimeState` as `attached | detached` and auto-connect to `attached` sessions; drop handling of the drain `busy` retry and of `lease_transferred`. The daemon control protocol drops `lease_acquire`, `lease_release`, `lease_granted`, `lease_pending`, `lease_denied`, `viewer_abort`, `viewer_end`, `relay_rpc`, `relay_rpc_result`, `relay_notification_delivery`, `worker_abort`, `worktree_bind.acquireLease`, `status_result.leases`, the `lease_transferred` worker stop reason, and the `worktrees` and `rpc_grants` capabilities; only conversation workers send `change_observe`. Restart a running daemon (`volt daemon restart`) after upgrading. The SDK exports `DEFAULT_INTEGRATED_DETACHED_RUNTIME_TTL_MS`, `parseIntegratedDetachedRuntimeTtlMs`, `scheduleDetachedRuntimeRetention`, and their option types no longer; the daemon's worker registry owns retention.
- **extensions:** A session's extensions now start once, however many clients attach: `session_start` fires once, and every attached client sees extension UI and errors. ([#585](https://github.com/volt-hq/Volt/issues/585))
  The host binds a session's extensions once. Further clients (a second RPC client, a second terminal, a phone) attach without another `session_start`. Dialogs, approvals, notifications, status, panels, and the title belong to the conversation and go to every attached client that accepts them, and the first answer to a dialog or approval wins. A pending dialog or approval stays pending when a client disconnects or the conversation's branch changes, and is shown again to a client that attaches; it ends when answered, when its timeout passes, when the extensions reload, or when the conversation closes. Extension errors reach every client. `ctx.newSession()`, `ctx.fork()`, `ctx.switchSession()`, `ctx.navigateTree()`, `ctx.reload()`, `ctx.abort()`, and `ctx.shutdown()` act for the client whose request is running, or for the oldest attached client outside any client's request; calls for a client that has left do nothing.

  Migration: extensions that counted on one `session_start` per connected client must track clients another way; keep `session_start` handlers idempotent per session. SDK hosts replace `await session.bindExtensions(bindings)` with `await session.attachExtensionClient({ id, mode, remote, commandContextActions, abortHandler, shutdownHandler, onError }).ready`; the returned `detach()` removes the client. To show dialogs and approvals, give the client a `live` view (`acceptsHostRequest(kind)` and `apply(update)`) and answer requests with `conversation.liveState.answer(requestId, response, client.id)`.
- **extensions:** Managed context preparation moved from `ctx.work` to `ctx.services`, and the daemon's session-to-pull-request association is now called the change association, both on the wire and on disk. ([#585](https://github.com/volt-hq/Volt/issues/585))
  Extension authors rename `ctx.work` to `ctx.services` (`ctx.services.tasks.start`, `ctx.services.context.requestWait`) and `volt.getWorkStatus()` to `volt.getServicesStatus()`. The exported `ExtensionWork*` types are now `ExtensionServices*` (for example `ExtensionServicesContext`, `ExtensionServicesTaskContext`, `ExtensionServicesReadResult`, `ExtensionServicesLimits`), except `ExtensionWorkService`, which is now `ExtensionServiceName`, and the SDK option `extensionWorkLimits` is now `extensionServicesLimits`.

  Protocol clients read the session list's and `session_contexts` query's `changeContext` instead of `workContext`; its shape is unchanged. In `@hansjm10/volt-protocol`, `RpcSessionWorkContextSchema` and `RpcSessionWorkPullRequestSchema` are now `RpcSessionChangeContextSchema` and `RpcSessionChangePullRequestSchema`, the `RPC_WORK_*` limits are `RPC_CHANGE_*` (`RPC_WORK_CHANGE_ID_MAX_CHARS` is `RPC_CHANGE_ID_MAX_CHARS`), and the daemon control request `work_observe` is `change_observe`. The daemon stores associations in `changes.json`; it ignores an existing `work-state.json`, so sessions rediscover their pull requests the next time they are observed on their branch.
- **extensions:** The terminal-only extension API is removed: extensions show their UI only as data (status items, panels, notifications, dialogs, forms, and presentations), which every client renders the same way. ([#585](https://github.com/volt-hq/Volt/issues/585))
  To migrate, replace each removed member: `ctx.ui.setWidget` with `ctx.ui.setPanel(name, {placement, node})`; `ctx.ui.setFooter` with `ctx.ui.setStatus(key, text)` status items; `ctx.ui.setHeader` with an `aboveEditor` panel or `ctx.ui.notify`; `ctx.ui.custom` with `ctx.ui.form`, `ctx.ui.dialog`, `ctx.ui.select`/`confirm`/`input`/`editor`, or a panel; `ctx.ui.onTerminalInput` with `volt.registerShortcut(key, {intent})` mapping a key to an intent from `volt.registerIntent` or to a command; `ctx.ui.addAutocompleteProvider` with `volt.registerCompletionProvider(name, {trigger, complete})`; `ctx.ui.theme` and `ctx.ui.getTheme` with semantic tokens in `StyledText` and `UiNode` data. `ctx.ui.setWorkingMessage`, `setWorkingVisible`, `setWorkingIndicator`, `setHiddenThinkingLabel`, `setEditorComponent`, `getEditorComponent`, `getToolsExpanded`, and `setToolsExpanded` have no replacement (use `ctx.ui.setStatus`, `setEditorText`, `pasteToEditor`, `getEditorText`, and shortcuts); the client owns tool expansion. `ctx.ui.getEditorText` is asynchronous and `ctx.ui.setTheme` takes a theme name only.

  Tool definitions render only through `present()`: `renderCall`, `renderResult`, `disposeRenderState`, `renderShell`, `rendersDuration`, and the `ToolDefinition` third type parameter are removed, as are `ToolRenderContext` and `ToolRenderResultOptions`. Custom messages render only through `volt.registerMessagePresenter`: `volt.registerMessageRenderer`, `MessageRenderer`, and `MessageRenderOptions` are removed. Dismissed dialogs resolve `undefined`; `ExtensionUIDismissedError` is removed. The types `TerminalInputHandler`, `WorkingIndicatorOptions`, `AutocompleteProviderFactory`, `EditorFactory`, `ExtensionWidgetOptions`, `WidgetPlacement`, `ExtensionTerminalUI`, `ReadonlyFooterDataProvider`, `KeybindingsManager`, and `AppKeybinding` are no longer exported. `@hansjm10/volt-coding-agent` no longer exports TUI components (`CustomEditor`, `BorderedLoader`, `DynamicBorder`, `FooterComponent`, the selectors, `keyHint`, `renderDiff`, and the rest) or the ANSI theme helpers (`Theme`, `ThemeColor`, `initTheme`, `getMarkdownTheme`, `getSelectListTheme`, `getSettingsListTheme`, `highlightCode`, `getLanguageFromPath`). SDK clients attaching with `attachExtensionClient` no longer pass `ui`, `themes`, or `userInput`: extension UI and `request_user_input` questions reach a client as host requests through its `live` view, and `ExtensionClientThemes` is removed.
- **extensions:** Every extension now declares a manifest whose `id` is its identity, and an extension without a valid manifest fails to load with an error that says what to fix. ([#585](https://github.com/volt-hq/Volt/issues/585))
  A single-file extension (a `.ts` or `.js` file, or a directory's `index.ts`) exports its manifest: add `import { defineManifest } from "@hansjm10/volt-coding-agent"` and `export const manifest = defineManifest({ id: "my-extension", displayName: "My Extension" })`. The id is lowercase letters, digits, and `-`, at most 64 characters; `volt`, `core`, `builtin`, `host`, and `ext` are reserved. Single-file extensions load only from your and a trusted project's extension directories, paths in settings, and `-e` paths.

  A package replaces `"volt": { "extensions": [...] }` in package.json with its manifest: `"volt": { "id": "my-package", "displayName": "My Package", "entry": "src/index.ts" }`, keeping `skills`, `prompts`, and `themes` as before. A package declares one extension; `entry` must be a file inside the package, and the extension's version is the package's `version`. Packages installed from npm or git load an extension only through this manifest, which Volt reads without running package code. A package filter's `extensions` key now only turns the package's extension on (omitted) or off (`[]`).

  Two extensions cannot share an id: a user or `-e` extension beats a project extension, otherwise the one loaded first wins, and the other is reported and not loaded.

  SDK hosts pass `extensionFactories: [{ manifest, factory }]` instead of bare factory functions. `ExtensionError.extensionPath` is now `extensionId` (the manifest id, or a label such as `<runtime>` for host errors), and `RegisteredTool`, `ResolvedCommand`, `ExtensionFlag`, and `ExtensionShortcut` carry `extensionId` instead of `extensionPath`.

  Extension work kinds are `ext:<manifest id>/<kind>` (`EXTENSION_WORK_KIND_PATTERN` in `@hansjm10/volt-protocol` now refuses reserved ids). Protocol clients invoke extension commands as the intent `extension.command.<manifest id>.<command>` instead of an opaque per-catalog name. Command names are a letter or digit, then at most 63 letters, digits, `_`, and `-`; when an earlier extension took a name, the later command is `/<manifest id>:<command>` instead of `/<command>:<n>`. Volt no longer serves `@hansjm10/volt-tui` to extensions; an extension that still imports it must depend on it itself.
- **extensions:** Extensions see `ctx.mode` as `"rpc"` in the interactive TUI, as in every host clients drive; `ExtensionMode` no longer has `"tui"`, and command handlers see who invoked them as `ctx.invokedBy`. ([#585](https://github.com/volt-hq/Volt/issues/585))
  To migrate, replace each `ctx.mode === "tui"` check. For UI, check `ctx.hasUI` (true in every `"rpc"` host; a dialog no client answers resolves to its default). To allow something only a user at the host may do, such as running commands, check `ctx.invokedBy === "local"` together with `ctx.hasUI` in the command handler: `"local"` is the TUI, a stdio RPC client, or the SDK; a paired remote device, or a client the host no longer knows, is `"remote"`. The startup project trust prompt's `project_trust` context also reports `"rpc"`.
- **extensions:** `/new`, `/resume`, `/fork`, `/clone`, `/import`, and the matching extension and RPC actions now open the next session before the current one closes, so a session that fails to open (locked by another process, missing cwd) leaves you in the current session instead of exiting the TUI. ([#585](https://github.com/volt-hq/Volt/issues/585))
  The new session's extension instance receives `session_start` before the old instance receives `session_shutdown`, and the old instance's `session_shutdown` handlers no longer reach the client's UI. A session that fails to open receives no `session_shutdown`. `ctx.newSession()`, `ctx.fork()`, and `ctx.switchSession()` reject inside a subagent's conversation.

  Migration: keep extension state per instance, not in module-level variables shared between the old and new instance; the two briefly coexist. Do not rely on `session_shutdown` running before the next `session_start`, or on showing UI from a `session_shutdown` that moves to another session. SDK hosts drop `runWithStableSession()`, `runSessionInterruption()`, `trackClientInputAdmission()`, `waitForSessionOperations()`, and `isSessionOperationInProgress` (`AgentSessionRuntime` is replaced by `ConversationHost`): commands act on `conversation.session` directly, `HostedConversation.whileOpen(operation)` keeps the current session open until an operation that disposal must wait for settles, and a session change refuses to leave a session that is running a turn, a bash command, a session mutation, or work.
- **extensions:** Extensions now have typed settings that `/extensions`, `volt config`, and paired clients edit as a form, and the permissions an extension declares are shown at install and checked by the extension API. ([#585](https://github.com/volt-hq/Volt/issues/585))
  The settings key that lists local extension paths is renamed from `extensions` to `extensionPaths`, in global, project, and profile settings. `extensions` now holds per-extension state by manifest id: `extensions.<id>.settings` stores an extension's setting values. Volt ignores an `extensions` path list and warns until it is renamed.

  An extension declares `settings` in its manifest (a flat object of string, string enum, boolean, and integer settings) and reads the effective values from `volt.settings`: each default, then the global value, then a trusted project's value. Changes arrive as the `settings_changed` event in every open conversation, and `volt.updateSettings(values, { scope })` stores values. Type them with `ExtensionAPI<ExtensionSettingsOf<typeof manifest>>`. Manifests whose defaults, bounds, patterns, or `required` names do not hold together, or whose string settings name a credential, are refused; keep credentials in the auth storage. Move configuration an extension read from its own environment variables or config files into manifest settings.

  The extension API now enforces declared permissions: `volt.exec` rejects without `exec`; `volt.registerProvider`, `volt.unregisterProvider`, and provider registration through `ctx.modelRegistry` throw without `providers`; and `ctx.modelRegistry.authStorage`, `getApiKeyAndHeaders`, `getApiKeyForProvider`, and `login` throw without `secrets`. Without `secrets`, model requests through `ctx.modelRegistry.client` go only to catalog models as the catalog has them, and `volt.setModel` always sets the catalog's model with the given provider and id. Add the permissions your extension uses to its manifest's `permissions`. `volt install`, `volt update`, `/store install`, and `/store update` list a package's unacknowledged permissions and ask; declining an install removes the package, and declining a `/store update` to a new catalog pin keeps the current pin. Acknowledgments are kept in `~/.volt/agent/extension-permissions.json`.

  `/extensions` lists the conversation's extensions and opens one's detail and settings (`/extensions <id>` opens it directly); installed packages are under "Installed packages". In `volt config`, Enter on an extension row marked "settings" opens its settings, and Space toggles a row.
- **extensions:** Extensions can show panels of UI data above or below the editor and in fullscreen's sidebar, ask dialogs and forms that every client renders, register intents, map shortcuts to them, and complete editor tokens; `ctx.ui.getEditorText()` is now asynchronous and `volt.registerShortcut` maps a key to an intent instead of running a handler. ([#585](https://github.com/volt-hq/Volt/issues/585))
  New: `ctx.ui.setPanel(name, {title?, placement?, node})` shows a `UiNode` panel (at most 32 KB; 16 per extension) whose actions and forms send only the extension's own intents and commands; `ctx.ui.dialog({title, body?, actions})` resolves with the chosen action's id and `ctx.ui.form({title, fields})` with the submitted values; `volt.registerIntent(name, {label, input?, remote?, requires?, handler})` returns the intent's name, `extension.intent.<manifest id>.<name>`, and runs `handler` with input checked against `input`; `volt.registerCompletionProvider(name, {trigger, remote?, complete})` answers the `editor_completions` query (at most 50 items within one second). `ctx.ui.notify` and `ctx.ui.setStatus` also take styled text (spans with semantic tokens), and ANSI styling in their strings becomes tokens.

  To migrate, `await ctx.ui.getEditorText()`, which resolves with the text of the invoking client's editor, or `undefined` when that client has no editor or does not answer within 2 seconds. Replace `volt.registerShortcut(key, {description, handler})` with an intent and a shortcut: `const run = volt.registerIntent("my-action", {label: "My action", handler: (_input, ctx) => ...}); volt.registerShortcut(key, {description, intent: run})`; users rebind it in `keybindings.json` under the intent's name. Status items, panels, and the window title now need an extension's own context: calling them on a `withSession` replacement context throws. Status keys are 1 to 128 characters (an extension sets at most 32 items of at most 1 KB).

  Protocol clients: extension status is keyed `ext_status/<extension id>/<name>` with `{extension, text}` (styled text), panels are `ext_panel/<extension id>/<name>`, `ext_title` carries `extension`, and `ext_widget` is removed. A `patch{key, ops}` live item changes a panel's node or a work item's detail in place (remote clients receive patches too). `notice.message` is styled text, `directive` adds `insert_editor_text`, and host requests add `dialog` (`{value}` answers with an action id) and `editor_text` (asked only of the invoking client, or the first attached client). Extension intents arrive as `extension.intent.<id>.<name>` frames whose input the host checks against the schema in their descriptor; paired devices reach only intents and completion providers their extension marked `remote`.
- **extensions:** `volt.on()` now throws for an event name Volt does not define, so an extension that subscribes to a misspelled or nonexistent event fails to load with an error naming the extension and the event instead of loading a handler that never runs. ([#582](https://github.com/volt-hq/Volt/issues/582))
  Subscribe only to the events listed in the extensions documentation. Remove subscriptions to events that do not exist: for example, replace `volt.on("session_switch", ...)` with `volt.on("session_start", ...)`, which fires with reason `new`, `resume`, or `fork` when the session changes. TypeScript extensions that type `volt` as `ExtensionAPI` already get a compile error for an unknown name.
- **lsp:** Language server install prompts are now host actions kept in the conversation: an approved install shows as a work item with its progress and output, a client granted host management can cancel it, and a prompt still open when Volt stops is recorded as interrupted and never runs. ([#585](https://github.com/volt-hq/Volt/issues/585))
  An install is offered only while a client that accepts approvals is attached; denying, dismissing, or letting the prompt time out records the action as cancelled without running it. Aborting a run leaves an install the user approved running.

  Protocol clients see a host action as `host_action` work (the client fold's `work`, and the live `work/<workId>` value while it runs): its `approval` host request uses the work id as its `requestId`. The live `host_action/<id>` value is removed; read progress from `work/<workId>` and the outcome from the `work_finished` entry. `cancel_work` and `work_output` on a host action need `host.manage.v1` on the remote profile. The `action_completed` push notification kind is removed; it was never sent.

  SDK callers answer approvals by attaching a client that accepts `approval` to `session.liveState` instead of passing `hostInteraction` to `createAgentSession` or calling `session.setHostInteraction()`. The `HostInteraction`, `HostActionDecision`, `HostActionUpdate`, and related exports are removed; `session.hostActions.run(request, executor)` runs a host action, and `LspManager` takes `hostActions` instead of `hostInteraction`.
- **jobs:** Background jobs are now work items kept in the conversation: a finished job's output stays readable after a restart, a job running when Volt stops ends interrupted, and a completed or failed job wakes the conversation with a notice. ([#585](https://github.com/volt-hq/Volt/issues/585))
  A job that finishes while a `jobs wait` watches it, or that the model already read, queues no notice, and a turn that ends on a final response, a policy, or a tool stop no longer wakes the conversation for the jobs it started. Job ids are work ids, and `jobs read` of a job from an earlier session or runtime returns its recorded result instead of failing.

  Protocol clients see jobs as `job` work items (the client fold's `work`, and the live `work/<workId>` value while one runs): replace the `cancel_job{jobId}` intent with `cancel_work{workId}`, the `job_output{jobId}` query with `work_output{workId}`, and the live `jobs` value with `work/<workId>`. Completion notices are `work_notice` custom messages instead of `background_job_notification`. `@hansjm10/volt-protocol` no longer exports the `RpcBackgroundJob*` schemas or `LiveJobsValueSchema`.

  SDK callers read jobs through `session.jobs` and running work through `session.hasRunningWork` and `session.work.waitForIdle()` instead of `session.backgroundJobs`, `session.hasBackgroundJobs`, and `session.waitForBackgroundJobs()`; `HostedConversation.work` is the session's `work` registry.
- **rpc:** The RPC contract artifact moved to the new `@hansjm10/volt-protocol` package, which now also publishes the conversation log entry schemas and the `UiNode` UI schema.
  Read the contract from `packages/protocol/contract/protocol-schema.json` in the repository, or from `@hansjm10/volt-protocol/contract/protocol-schema.json` in the published package. `packages/coding-agent/contract/rpc-schema.json` is gone and the coding agent package no longer ships a `contract` directory; there is no compatibility copy. Existing wire definitions keep their names and shapes; the artifact adds `LogEntry.*`, `LogEntryPayload.*`, and `Ui*` definitions and an `x-volt-limits.uiNode` block. Extensions can import the schemas from `@hansjm10/volt-protocol`.
- **remote:** A phone that starts a new session, forks, or switches now moves alone, and the other clients of its session stay on it. ([#585](https://github.com/volt-hq/Volt/issues/585))
  The phone gets its intent's `accepted{conversation}`, then its stream ends with `ended{moved}` naming the new session. The new session is recorded as the phone's last session, so `target: "last"` lands there, and it opens in a conversation worker when the phone reconnects. The session left behind stays open for its other clients, or detached until retention closes it, and keeps running a turn in progress. Executing a plan in a new session from a phone now works: the plan's execution is queued in the new session and starts when the phone reconnects. A session id no longer stands for another session.

  Migration: phone clients reconnect with `target: "session"` and the new session's id after `ended{moved}`. The handshake selection `session_rekeyed` and its `conversation.requestedSessionId`, and the `conversation_bootstrap` reason `session_rebind`, are removed; drop any handling of them. Restart a running daemon (`volt daemon restart`) after upgrading so it matches the TUI.
- **remote:** Paired devices now speak Volt protocol 1 over Iroh ALPN `volt/1`: a phone subscribes to its conversation's log, receives entries and a live lane on the remote profile, sends intents, and runs queries, whether the daemon or a desktop TUI serves the conversation. ([#585](https://github.com/volt-hq/Volt/issues/585))
  The remote profile carries transcript views only, redacts workspace and worktree paths and provider signatures from every frame at one send, bounds snapshots to the last 200 entries (older ones through `history`) and resumes to 1,000 entries (a snapshot replaces a longer gap), caps each connection at 16 subscriptions and a refilling budget of 16 snapshot, replay, and query reads, resets a device that falls more than 64 MiB behind on a stream (128 MiB across its streams) instead of slowing the conversation, and ends a stream whose frame exceeds 4 MiB with `fatal{frame_too_large}`. Every frame rechecks the device's grant: a stream whose grant or workspace authorization changed ends with `fatal{revoked}`, and revoking a device or changing its access closes its connections at once. A phone's session change answers `accepted{conversation}` and ends its stream with `ended{moved}`. Workspace discovery and management streams serve their purpose's queries and intents. Approvals reach only devices granted `host.manage.v1`, and extension form patterns that could backtrack without bound are refused. MCP calls report progress as live tool items, and `changed` now also announces `sessions`, `intents`, `extensions`, and `host` (keep-awake, web search key, and the shared theme, now the `host_status` query's `theme`). Completion notifications are push only. The `settings` query names the active settings profile that the compaction intents expect, and a branch-fenced intent is rejected `stale` when the branch switches while it runs.

  Migration: update paired apps to protocol 1 (see [docs/iroh-remote-protocol.md](https://github.com/volt-hq/Volt/blob/main/packages/coding-agent/docs/iroh-remote-protocol.md)); a device on `volt-rpc/0` can no longer connect. Restart the daemon after upgrading. In the SDK, serve a paired device's stream with `serveIrohRemoteConnection` instead of `runIrohRemoteRpcMode`; the Iroh command filter, outbound filter, and transcript text exports (`createIrohRemoteFilteredRpcTransport`, `createIrohRemoteOutboundFilteredRpcTransport`, `sanitizeIrohRemoteOutbound`, `getIrohRemoteRpcCommandCapabilities`, the `handleIrohRemote*RpcCommand` handlers, the `IROH_REMOTE_*_RPC_TYPE` constants, and their types) and `ConversationTranscriptCommittedEvent` are removed; `uploadIrohRemoteDeviceLog` uploads device logs, and `attachCompletionNotifications` pushes a device's completion notifications.
- **protocol:** The four review start intents, `review_uncommitted`, `review_branch`, `review_pr`, and `review_commit`, are now one `review` intent with a `target`. ([#725](https://github.com/volt-hq/Volt/issues/725))
  Send `review` with `target` set to `uncommitted`, `branch`, `pr`, or `commit`, plus the fields of that target (`base` for `branch`; `number` and `url` for `pr`; `ref`, required, for `commit`) and the same controls as before. A field that belongs to another target, or a commit review without `ref`, is rejected `invalid_input`. `tools` and `url` stay local only. Completions use `intent_completions` with `intent: "review"` and the field `base`, `number`, `url`, or `ref`. The result is still `{workId}`. The old intent names are no longer accepted; the protocol contract in `packages/protocol/contract/protocol-schema.json` lists the new schema.
- **review:** Review anchors, handoff aliases, the General discussion, and finding discussions are now kept in the conversations' own logs instead of separate store tables. ([#585](https://github.com/volt-hq/Volt/issues/585))
  Opening a session store from an earlier version upgrades it to schema v5, which drops the review anchor, alias, discussion, and discussion-child tables without carrying their rows over. Reviews run before the upgrade stay readable and actionable in each conversation that holds them, as unanchored reports: they no longer link handoff copies to their source, their finding discussions are no longer linked to their source review, and starting discussions or moving the General for them needs a new review run. Older Volt versions cannot open an upgraded store.

  A review run is anchored by the conversation that ran it, from the moment it starts. Fork, clone, and import never carry review or work records, so a copy of a review stays a local report.

  Protocol clients: the `review.general` query result no longer has `generalRevision`; a General moves when its source records the move, and of two concurrent moves from the same General one fails.

  SDK callers: `SessionManager.getReviewDiscussion()` returns the discussion link a child's log records (`discussionId`, `runId`, `findingId`, `source`, `contextSnapshot`) instead of a store lookup, and `SessionManager.getReviewState()` returns a conversation's review state. The session store no longer has review anchor, alias, or discussion operations; `SQLiteSessionStoreClient.findReviewRun`, `findReviewDiscussion`, and `findReviewDiscussionChild` read its derived review indexes.
- **review:** Reviews now run as work items kept in the conversation: every client sees a running review's progress and can cancel it, a review running when Volt stops ends interrupted instead of staying unfinished, and opening a finished review opens a session seeded with its findings. ([#585](https://github.com/volt-hq/Volt/issues/585))
  A review's work id is its run id. Aborting the conversation's run leaves a review running. Reviews no longer write `unfinished` run records or `volt.review.usage` entries: a running review's accounting is its work item's detail, written once per pass, and the finished run's `volt.review.run` record keeps the final accounting. Runs and usage entries written by earlier versions with status `unfinished` are ignored.

  Protocol clients follow a review as a `review` work item (the client fold's `work`, and the live `work/<workId>` value while it runs): the `review` intent answers `{workId}` instead of `{workflowId}`, replace the `review_cancel_workflow{workflowId}` intent with `cancel_work{workId}`, open a finished review's findings with `open_work{workId}` (or `review_open_session`), and replace the live `workflow/<workflowId>` value with `work/<workId>`. The `review.workflows` query is now `review.runs`; it no longer returns `activeWorkflows`, and its runs always carry `endedAt`. Review completion pushes are `work_finished` notifications with `workId` and `workKind` instead of `review_completed` with `workflowId`; a push relay must accept the new kind and fields (the example Firebase relay does). `@hansjm10/volt-protocol` no longer exports the `RpcWorkflow*`, `RpcReviewWorkflowDescriptor`, `RpcReviewWorkflowLifecycleStatus`, `RpcProjectionTruncation`, or `LiveWorkflowValueSchema` schemas, and `ReviewWorkflowStartedSchema` is now `ReviewStartedSchema`.

  SDK callers start and observe reviews through the conversation's `work` registry instead of `HostedConversation.reviewWorkflows`; `runReviewWorkflow` takes the registry as `work`, and its hooks and `executeReviewWorkflow` no longer emit workflow events.
- **rpc:** The legacy RPC command, response, and event schemas are removed from `@hansjm10/volt-protocol` and its contract artifact, and hosts now reject identifiers and conversation input past their byte limits. ([#585](https://github.com/volt-hq/Volt/issues/585))
  The contract artifact (`contract/protocol-schema.json`) declares only protocol 1 frames, log entries, the daemon control protocol, the Iroh handshake, and `UiNode`. The `RpcCommand`, `RpcResponse`, `RpcServerEvent`, and `RpcClientMessage` definitions, the UI action, transcript, session state, and stream frame definitions, and the `x-volt-open-events` note are gone. `x-volt-limits` drops the session state, transcript, session tree, message image, and error code sections; the remote profile's bounds are under `remoteProfile`, and the queue depth is `conversationInput.queueMaxItems`. Intent descriptors carry `IntentStateValue`, `IntentPresentation`, and `IntentSlashAlias`, and `intent_completions` returns `IntentOption`s. Intents and queries reject an identifier longer than 256 UTF-8 bytes, a message longer than 512 KiB, and more than 8 images as `invalid_input`; a frame whose `intentId`, `queryId`, or `subscriptionId` is longer than 256 UTF-8 bytes ends the connection with `fatal{invalid_frame}`. An embedded `runRpcMode(..., { exitProcess: false })` now rejects with the log's error when its conversation loses its log, instead of resolving. The daemon audit log records a completion notification it skipped for a device without an enabled push target as `push_notification_skipped` (was `push_notification_fallback`).

  Migration: import protocol types from `@hansjm10/volt-protocol` (`ClientFrame`, `HostFrame`, `IntentDescriptor`, `IntentInput`, `QueryResult`, `LiveValue`) instead of the `Rpc*` and `UiAction*` types `@hansjm10/volt-coding-agent` re-exported (`RpcCommand`, `RpcResponse`, `RpcSessionState`, `RpcExtensionUIRequest`, `RpcTranscriptItem`, `UiActionDescriptor`, and the rest); payload types such as `RpcGitContext`, `RpcCatalogModel`, and `RpcSessionListItem` are exported by `@hansjm10/volt-protocol`. Session event listeners receive `fast_mode_changed{enabled}` instead of `ui_action_state_changed`. Subagent handles no longer have `getState()` or `getTranscript()`: subscribe to the child's conversation, or read `handle.conversation`.
- **rpc:** RPC mode, JSON mode, and SDK loopback clients now speak Volt protocol 1: a client subscribes to a conversation's log by position, receives its entries and a live lane, sends intents, and runs queries. ([#585](https://github.com/volt-hq/Volt/issues/585))
  `volt --mode rpc` starts with `hello` and `welcome`; a client subscribes to the conversation `welcome` names (`after: "snapshot"`, or the newest ordinal it saw to resume) and receives `snapshot`, `entry`, `head`, and `live` frames. Commands are intent frames (`{type, intentId, input}`) answered `accepted` or `rejected`, with the durable client message id as a prompt's intent id; reads are `query` frames. Streaming text, tool progress, the run phase, token use, Git and prompt-cache status, running work, extension status, and dialogs are live values and items; extension errors are `notice` items. Session changes answer `accepted{conversation}` and end the old subscription `moved`. `volt --mode json` writes one local-profile subscription's frames (a snapshot, entries, live frames, then `ended`) instead of session events.

  Migration: rewrite RPC clients against [docs/rpc.md](https://github.com/volt-hq/Volt/blob/main/packages/coding-agent/docs/rpc.md). State reads (`get_state`, `get_transcript`, `get_messages`, `get_session_stats`, `get_last_assistant_text`, `get_fork_messages`, `get_session_tree`, `get_pending_host_actions`) come from the subscription: the client fold (`clientFold` in `@hansjm10/volt-protocol`), the live `phase`, `usage`, and `git` values, and the `history` and `content` queries. `extension_ui_request`/`extension_ui_response` and `host_action_request`/`host_action_response` become host requests (`host_request/<id>` live values answered with `host_response`; declare the kinds you answer in `hello.accepts.hostRequests`). `invoke_ui_action`, `get_ui_actions`, and `get_commands` become intents and the `intents` query; `cycle_model` and `cycle_thinking_level` become `set_model` and `set_thinking_level` with the `models` query's `cycleScope`; `models_changed` becomes `changed{catalog: "models"}`; `subagent_get_state` and `subagent_get_transcript` become a subscription to the subagent's conversation. JSON mode readers take `entry` frames for committed messages and `live` items for streaming text. In the SDK, `RpcClient` becomes `spawnRpcClient`, `createInProcessRpcClient` becomes `createLoopbackClient`, and both return a `ProtocolClient` (`intent()`, `query()`, `prompt()`, `waitForIdle()`, `state`, `live`); `RpcTransportClient` is no longer exported, so serve other transports with `serveConnection(transport, localProfile, { host, conversation })`. `SubagentManager` no longer takes `requestTimeoutMs`, and subagent events are the child session's events.
- **rpc:** Stopping intents (`abort`, `abort_bash`, `abort_retry`, `cancel_work`) now run as soon as they arrive instead of waiting behind a long intent such as `compact`, and local protocol clients can navigate the session tree, label entries, reload, import and export JSONL, take queued input back, delete and rename stored sessions, and read the conversation's info, resources, and tools. ([#585](https://github.com/volt-hq/Volt/issues/585))
  A stop no longer waits for the frames sent before it. A client that needs an earlier intent admitted before it stops a run waits for that intent's `accepted` first.

  The live fold moved to `@hansjm10/volt-protocol`: import `foldLiveFrame`, `foldLiveItems`, `foldLiveCommit`, `emptyLiveFold`, `liveCommitOf`, `patchLiveValue`, and `LivePatchError` from there instead of `@hansjm10/volt-coding-agent`.

  Every client also sees the host's own notices (a cancelled or failed compaction, retries that gave up, an Anthropic subscription login), when a scheduled retry starts and what failed before it, when work started and finished, and the keys extensions bind to intents; local clients also see how many paired devices are attached (live `presence`). Paired devices are refused every addition that names host paths or the host's stored sessions.
- **sdk:** Agent sessions now run on the conversation kernel over their session log, so `AgentSession.create` is async, the model, thinking level, and Fast mode come from the log, and queued input survives restarts.
  Create sessions with `await AgentSession.create(config)`; the constructor is private. A configured model or thinking level the branch does not name is committed as a `model_change` or `thinking_level_change` entry when the session opens, and `setModel`, `setThinkingLevel`, and `setFastModeEnabled` commit entries; read the current values from the session instead of keeping your own copy. A resumed session whose model has no credentials commits its fallback model.

  Every prompt, steer, follow-up, and extension message is a durable client input. Queued input is recovered after a restart, `clearQueue()` settles it as `withdrawn` (clients still receive `client_input_outcome` with reason `queue_cleared`), and input sent without a `clientMessageId` gets a local identity. A steer or follow-up sent while the session is idle starts a turn instead of waiting for the next prompt. A prompt whose delivery transaction rolls back now fails instead of staying queued, and a turn policy that stops a turn before its first request withdraws the prompt that turn would have delivered.

  While a session is open, its `SessionManager` writes go through the session and are refused after `dispose()`. `appendCompaction`, `branch`, `resetLeaf`, and `branchWithSummary` are refused on a live session; use `session.compact()` and `session.navigateTree()`. The client-input and delivery writers `reserveClientInput`, `markClientInputQueued`, `transitionClientInput`, `rollbackClientInput`, `commitCanonicalCommand`, `issueCanonicalProjection`, `commitDelivery`, `retainDelivery`, `terminalizeDelivery`, `attestDeliveryNoEffect`, and `verifyDeliveryReceipt` are removed; the session records client inputs itself. In agent-core, a next-action policy now sees `pause` as the default action when a turn would compact between requests and may request instead, a turn that a tool batch stopped still compacts past the threshold, and a retry whose loop fails ends with `success: false`.
- **sdk:** The SDK hosts sessions in a `ConversationHost` instead of `AgentSessionRuntime`, and an extension command run through an RPC `prompt` can now change sessions. ([#585](https://github.com/volt-hq/Volt/issues/585))
  Every mode (TUI, print, JSON, stdio RPC, daemon phone streams, subagents) is a client of a `ConversationHost`. The host binds a session's extensions once, in the host's `extensionMode` (`ctx.mode`), and attaches each client's surface (UI, session actions, error listener) whenever the client joins a session, including the one a session change moves it to. A session change opens the new session, fires its `session_start`, then closes the old one with its `session_shutdown`. An extension command that calls `ctx.newSession()`, `ctx.fork()`, or `ctx.switchSession()` from a stdio RPC or phone `prompt` no longer fails with "durable client input outcome is ambiguous": its own prompt input completes as it leaves the session.

  Migration: replace `createAgentSessionRuntime(factory, { cwd, agentDir, sessionManager })` with `new ConversationHost({ factory, agentDir, extensionMode })` and `host.open({ kind: "adopt", sessionManager, cwd })`, then attach a `HostClient` (`id`, `anchor`, `surface`, and `move: { kind: "in_place", prepare?, onMoved }`) with `host.attach(client, conversation)`. Replace `runtime.newSession()`, `switchSession()`, `fork()`, `importFromJsonl()`, and `executePlan()` with `openNewSession(host, client, ...)`, `openStoredSession()`, `openStoredSessionById()`, `openFork()`, `openImport()`, and `executePlan(host, client, ...)`. Move the work of `setRebindSession`, `subscribeSessionReplaced`, and `setBeforeSessionInvalidate` into the client's `onMoved` and `prepare`; put the client's extension UI, session actions, and error listener in its `surface` instead of attaching to each new session yourself. Read `runtime.session`, `services`, `diagnostics`, `lost`, and `conversationProjectionFeed` from the `HostedConversation` (`projectionFeed`), and close it with `host.close(conversation)` or `host.dispose()` instead of `runtime.dispose()`. `CreateAgentSessionRuntimeFactory` is now `ConversationFactory`, `CreateAgentSessionRuntimeResult` is `ConversationFactoryResult`, and `AgentSessionRuntimeDiagnostic` is `AgentSessionDiagnostic`. `runPrintMode` and `runRpcMode` take `(host, conversation, options)` (`InteractiveMode` takes a connector; see the `ConversationConnector` entry), and the RPC option `disposeRuntimeOnClose` is removed. `SubagentManager`'s `onRuntimeCreated` event carries the child's `host` and `conversation` instead of `runtime`.
- **sdk:** `InteractiveMode` connects through a `ConversationConnector`; SDK apps start it with `InProcessConnector`. ([#585](https://github.com/volt-hq/Volt/issues/585))
  The TUI's client follows its session changes by reconnecting: `/new`, `/resume`, `/fork`, `/clone`, `/import`, opening review results, and a plan executed in a new session open the new session in the host, end the client's connection, and the client connects to the new session, which shows from a snapshot. The session it left closes once the new one started, as before.

  Migration: replace `new InteractiveMode(runtime, options)` with `new InteractiveMode(InProcessConnector.start({ host, conversation, modelScopePatterns }), options)`, where `host` is a `ConversationHost` and `conversation` the conversation it opened; `options.modelScopePatterns` moved to `InProcessConnector.start`. `ConversationConnector`, `ConnectorTarget`, `ConnectorOpenOptions`, `OpenedConversation`, `connectThrough()`, `InProcessConnector`, and `InProcessConnectorOptions` are exported. To drive a client yourself, `connectThrough(connector, options)` returns a `ProtocolClient` (option `followMoves: "reconnect"`) that follows the connector's moves. An in-process connector runs without the Volt daemon: it serves no phones, and `/remote` and `/worktree` report the daemon unavailable.
- **sdk:** The steering and follow-up queue is read from the session log's client inputs, so every queued entry names the client input it delivers.
  `queue_update` session events list `{ clientMessageId, text }`: `queueEntryId` is removed, and input sent without a `clientMessageId` carries the `local-` identity the session gave it instead of a `local-queue:` identity. The queue limit counts every queued input, extension messages included.

  `SessionManager.getClientInputRecoveryPlan()` and `getRecoverableQueuedClientInputs()` are removed. Use `clientInputRecovery(sessionManager.getConversationState())` from `@hansjm10/volt-agent-core`; its `records` are the recoverable queued inputs.

  A `client_input_outcome` session event reports the outcome of identified input that was queued, including input queued before a restart.
- **rpc:** Every RPC command, remote host command, and TUI slash command now runs through one intent and query registry, and a paired device reaches each one only within the capabilities its grant holds. ([#585](https://github.com/volt-hq/Volt/issues/585))
  The protocol gains the workspace and push intents and queries (`register_push_target`, `unregister_workspace`, `create_worktree`, `remove_worktree`, `prepare_pr_review`, `worktrees`, `workspace_directories`, `agent_options`, `session_contexts`, `pr_review`), `web_search_status` beside `host_status`, and `set_default_model`, `set_default_thinking_level`, and the MCP device and browser sign-in (`mcp.auth_start_device`, `mcp.auth_start_browser`) as intents. A malformed grant holds no capabilities. `set_model` and `set_thinking_level` with the default persisted save that default after the conversation's model or thinking level changes and its events are published, not before. `mcp.auth_start_browser` without a `redirectUrl` starts the server's configured sign-in instead of failing. Malformed input that the intent schemas catch is rejected as `invalid_input`.

  Migration: `runRpcMode` no longer takes `requireRemoteSafeUiActions`; serve a paired device's stream with `serveIrohRemoteConnection` (see the paired-device protocol entry). `registerPushTarget` now receives the typed `RpcRegisterPushTargetArgs`.
- **extensions:** `ctx.newSession()`, `ctx.fork()`, and `ctx.switchSession()` now resolve with the id of the session the client moved to. ([#585](https://github.com/volt-hq/Volt/issues/585))
  They resolve with `{ cancelled: true }` or `{ cancelled: false, sessionId, seeded }` (`SessionIntentResult`). Executing a plan in a new session records the hand-off in the source session, and a review fix of every finding acknowledges the run in the source session, before the source closes; a failure there keeps you in the source session. Opening a review's findings no longer fails with "opened without findings": the findings are written into the new session before it opens.

  Migration: read the new session's id from `sessionId` instead of reading `ctx.sessionManager` after the switch. A cancelled result no longer carries `seeded`; check `cancelled` before reading the other fields. A call that no client handles now reports `{ cancelled: true }` instead of `{ cancelled: false, seeded: false }`. SDK callers use `SessionIntentResult` in place of the removed `AgentSessionReplacementResult`.
- **sdk:** `SessionManager` is now the session catalog and a read view of one session, sessions are written through a `SessionWriter`, and every session write resolves only after it is saved.
  The write methods moved off `SessionManager`. Before a session opens, write through `sessionManager.logWriter` (`appendMessage`, `appendCustomEntry`, `appendCustomMessageEntry`, `appendModelChange`, `appendThinkingLevelChange`, `appendFastModeChange`, `appendPlanningState`, `appendSessionInfo`, `appendLabelChange`, `recordStartingGitContext`, `recordPrReviewBinding`, and the branch writes `appendCompaction`, `branch`, `resetLeaf`, and `branchWithSummary`). While an `AgentSession` is open, write through `session.sessionWriter`; the log writer refuses writes while a session holds the log. Code that runs in either phase takes the `SessionWriter` interface, whose `sessionManager` is the view it writes. The model, thinking level, Fast mode, plan, name, and label writes resolve to `void`; read the entry they appended from `getLeafId()`. `recordStartingGitContext(gitContext)` no longer takes a session id.

  Writes are async and resolve after the write commits; until then their entries are not in `getEntries()` or `getBranch()`, and nothing observes an entry before its save commits. A write whose save is rolled back rejects with `SessionAtomicAppendError` and leaves the session unchanged and writable. `AgentSession.updatePlan`, `updatePlanProgress`, `requestReplan`, `submitPlan`, `changePlan`, `discardPlan`, `setFastModeEnabled`, and `setSessionName` are async too, and the extension API's `volt.appendEntry`, `volt.setLabel`, and `volt.setSessionName` return a `Promise<void>`. To migrate, await each write before reading what it wrote. `SessionManager.flush()`, `materialize()`, `getIndexedOrdinal()`, and `AgentSession.flushPlanningState()` are removed: await the writes instead, and use `closePersistence()` to wait for every write before closing. `SessionManager.getCommittedOrdinal()` is renamed `getOrdinal()`.

  Extension `ctx.newSession({ setup })` now passes `setup` an async `SessionWriter` for the new session instead of its `SessionManager`; read the new session through `writer.sessionManager`.

  A `SessionManager` holds one session for its whole life: `newSession()` and `createBranchedSession()` are removed. Create a session with `SessionManager.create(cwd, sessionDir, options)` or `SessionManager.inMemory(cwd, options)` (which now takes `id`, `parentSession`, and `origin`), and copy one branch of a session into a new one with `SessionManager.createBranched(source, leafId)`.

  `buildSessionContext` (the function and the method) and `SessionContext` are removed in favor of the conversation fold. `sessionManager.getConversationState()` returns the fold of the session's log: its `context` holds `messages`, `model`, `thinkingLevel`, and `fastMode` (now a boolean), and its `planning` is `null` until the branch commits a plan state. For log entries outside a session, use `fold` and `buildContext` from `@hansjm10/volt-agent-core`. `prepareCompaction(pathEntries, messages, settings, context)` now takes the branch's context messages.
- **sdk:** `AgentSession` drops the members only the TUI used, and `ExtensionRunner` and `ModelCycleResult` are no longer exported. ([#585](https://github.com/volt-hq/Volt/issues/585))
  To migrate: `executeBash(command, onChunk, options)` becomes `runUserBash(command, { excludeFromContext, operations })` (extensions see `user_bash` first; output shows as the live `bash` value), and `recordBashResult` has no replacement beyond `runUserBash` with the operations that produce the result. `getSteeringMessages()`, `getFollowUpMessages()`, and `getQueuedWorkNotices()` are replaced by the `queue_update` event or `clientInputRecovery(sessionManager.getConversationState())`. `cycleModel()` and `cycleThinkingLevel()` are replaced by the `models` query's `cycleScope` and `setModel(model, { source: "cycle" })` or `setThinkingLevel(level)`; `toggleAgentMode()` by `setAgentMode(mode)`. `getUserMessagesForForking()` and `getLastAssistantText()` are replaced by reading `sessionManager.getEntries()` and `messages`. `InteractiveMode`'s `options.settingsScope` says where the TUI reads its display settings before its client connects.
- **sessions:** Forked, cloned, and imported sessions now start with a `forked_from` entry that records their source, followed by a copy of only the source's branch up to that point, and imports get a new session ID.
  `/fork`, `/clone`, `--fork <id>`, and imports (`/import`, or a path to `--session` or `--fork`) copy the branch from the root to the fork point, then its labels; other branches stay in the source. `--fork <id>` and imports previously copied every branch. An imported session gets a new ID instead of the snapshot's; pass `--session-id` with `--fork <path>` to choose it. The snapshot header's parent locator is no longer restored on import. SDK code reads the lineage with `SessionManager.getForkedFrom()`, and `SessionManager.createBranched(source, null)` creates a fork of an empty branch. In `@hansjm10/volt-protocol`, `forked_from.entryId` is `null` for an empty branch.
- **sessions:** A session can be open for writing in only one Volt process at a time; opening it from `volt -p`, `--mode json`, `--mode rpc`, or an SDK embedding while another process has it open is refused with a `conversation_locked` error that names the session.
  To migrate, quit the session in the process that has it open, or switch that process to another session, then retry. Listing, searching, exporting, and forking from a session still work while it is open elsewhere. SDK code that opened the same session twice in one process must close the first `SessionManager` before calling `SessionManager.open` again, or read it with the new `SessionManager.openReadOnly`. Protocol clients get the intent rejected with reason `locked`, and phones receive the `conversation_locked` handshake outcome. Interactive Volt and phones attach to a session a conversation worker has open instead of opening it again.

  A session whose saved state can no longer be confirmed (another writer appended, the session was deleted, or a commit's outcome could not be resolved) now always ends with an error instead of being reconciled and reloaded in place: the TUI exits with an error that suggests `/resume`, print runs exit with an error, `volt --mode rpc` reports the error and exits with code 1 without a stack trace, and the conversation's worker closes it. Reopen the session with `/resume` (or `--session`); it resumes from what was saved. Extensions observe the end through the aborted `ctx.signal` of their commands and then receive `session_shutdown` as usual; session writes after the loss throw. SDK code replaces `SessionManager.getConversationAuthorityStatus()`, `subscribeConversationAuthorityChanges()`, `assertConversationAuthorityAvailable()`, and `retireConversationAuthority()` with the `lost` promise on `AgentSession` and `HostedConversation`, and replaces `drainPersistence()` with `closePersistence()`, which no longer rejects for a lost log. `SessionConversationStateUnavailableError` and `SessionAtomicAppendError.authority` are removed.
- **settings:** Prompt cache retention is now the `promptCache.retention` setting, and Volt no longer reads `VOLT_CACHE_RETENTION`. ([#744](https://github.com/volt-hq/Volt/issues/744))
  The setting is `"short"` (the default) or `"long"`. It applies to conversations that start afterwards and to open ones after `/reload`. An invalid value is reported when settings load and `"short"` applies.

  Migration: replace `VOLT_CACHE_RETENTION=long` with `"promptCache": { "retention": "long" }` in `settings.json`, globally or in a profile.
- **store:** The store reads catalog schema version 2, in which every package pins a reviewed commit and lists its manifest id, version, permissions, and review record; the `verified` flag is gone. ([#585](https://github.com/volt-hq/Volt/issues/585))
  `volt store` and `/store` show each catalog package's permissions and review (commit, reviewer, date, and notes), and install and update a catalog package only at its reviewed commit: `--ref` and `--track` no longer apply to catalog ids, and `volt store update <id>` moves an install that tracks a branch to the catalog's pin. `volt store show` and install plans show the package's manifest (id, display name, entry, permissions, and settings) instead of the raw `volt` field.

  Migration: a custom catalog (`VOLT_STORE_CATALOG_URL`) moves to `"schemaVersion": 2`. Drop `verified`; add `version`, `permissions`, and `review` (`{ "commit", "reviewer", "date": "YYYY-MM-DD", "notes" }`) to each entry, with `id`, `name`, `version`, and `permissions` equal to the package's manifest `id`, `displayName`, `version`, and `permissions`; `repo`, `author`, `license`, `categories`, and `resources` are now required. Each `source` must be `git:https://github.com/<owner>/<repo>@<40-character commit>` and `review.commit` must be that commit; npm and local catalog sources are refused. Packages drop `image` and `video` from the `volt` field of package.json, which now holds only the manifest and `skills`, `prompts`, and `themes`; previews belong in the catalog entry.
- **store:** The azure-devops, build-ios-apps, review-loop, rtk, and terminal-bench-harbor store packages take their configuration from extension settings, which `/extensions` and `volt config` edit as a form. ([#585](https://github.com/volt-hq/Volt/issues/585))
  Migration: after updating the packages, move `.volt/azure-devops.json` into the azure-devops project settings (`/ado-config save` writes the current values there), `VOLT_XCODEBUILDMCP_WORKFLOWS` into the build-ios-apps `workflows` setting, and `RTK_DISABLED=1` into the rtk `enabled` setting (off). Settings live in `settings.json` under `extensions.<id>.settings`. review-loop gains `maxLoops` and `baseBranch`, and terminal-bench-harbor `model`, `taskLimit`, and `concurrentTrials`. azure-devops no longer declares the `fs-write` permission.
- **sessions:** Stored the sessions of every working directory in one default session store.
  Every working directory's sessions are now in one store, `~/.volt/agent/sessions/sessions.sqlite` (under `VOLT_CODING_AGENT_DIR` when set). Custom session directories (`--session-dir`, `VOLT_CODING_AGENT_SESSION_DIR`, the `sessionDir` setting) keep their own store.

  Migration: sessions in the per-directory stores of earlier versions, `~/.volt/agent/sessions/--<directory>--/sessions.sqlite`, are not moved, read, or deleted. Open one with `volt -r --session-dir ~/.volt/agent/sessions/--<directory>--`; opening it upgrades that store to the new schema.

  The current folder in `volt -c`, `volt -r`, `/resume`, and `SessionManager.list`, `search`, and `findContinuation` is exactly the directory Volt runs in, by its real path: a subdirectory's or a worktree checkout's sessions are listed under All. `--session-id` with the ID of another directory's session is refused instead of opening it.

  SDK: `getDefaultSessionDir(agentDir?)` and `getDefaultSessionDirPath(agentDir?)` no longer take a cwd and return `<agentDir>/sessions`; `listAll()` and `searchAll()` read that one store.
- **subagents:** Subagents are now work items kept in the conversation that started them: a subagent running when Volt stops is suspended instead of lost, and resumes only when asked. ([#585](https://github.com/volt-hq/Volt/issues/585))
  Each child is recorded as `subagent` work before its first prompt, and its final report stays readable after a restart. A suspended subagent costs nothing until it is resumed with the subagent tool's `{ resume: "<id>" }` mode or `resume_work`, which reopens its conversation and lets it finish its task; the first turn after a restart lists suspended subagents to the model. Stopping a turn no longer stops a subagent started outside a tool call; `cancel_work` does. Subagent statuses use work terms: `aborted` is now `cancelled`, and a list shows `suspended` and `interrupted` runs.

  Protocol clients start a subagent with `start_subagent{agent, prompt}` (answering `{workId, conversation}`) instead of `subagent_start`, stop it with `cancel_work{workId}` instead of `subagent_abort`, and follow it through the live `work/<workId>` value instead of `subagent/<id>`; `subagent_dispose` is gone, since a subagent's conversation closes with its work. A subagent outlives the connection that started it, not its conversation. A client may read only the child conversations its conversation links by subagent work (`work_started.child.conversation`); paired devices may neither start, cancel, nor resume subagents. Logs no longer hold `subagent_spawn` entries, and `@hansjm10/volt-protocol` no longer exports `SubagentSpawnEntryPayloadSchema` or `LiveSubagentValueSchema`.

  SDK callers: a `SubagentManager` passed as `subagentToolManager` belongs to that one session. `SessionWriter.appendSubagentSpawn`, `SessionManager.getSubagentSpawnEntries`, and the `spawnRecord` start option are removed (pass `toolCallId` instead); `SubagentActivityStatus`, `SubagentRegistryStatus`, `SubagentToolStatus`, and `SubagentToolOverallStatus` are replaced by `SubagentRunStatus`, and `resumeDelegation` takes no `allowedTools` (a resumed child gets the session's tool policy).
- **extensions:** Tool calls and custom messages now render from presentations, UI data that every client shows the same way: every built-in tool and the host's own messages present themselves, and extensions present their own tools, custom messages, and work. ([#585](https://github.com/volt-hq/Volt/issues/585))
  bash, read, write, edit, grep, find, ls, lsp (diagnostics as a table with severity tokens), inspect, web_search (one card per result), web_fetch (the page's details and its text as literal lines), the mcp gateway, request_user_input, jobs (a table of jobs with cancel actions), the planning tools (the plan's checklist as steps), and subagent (a timed step per child, a card per child with an action that opens its conversation) present themselves. Background jobs show as a job card with the job's live status and output under the call. Progress steps show how long each step ran. Edit previews no longer read the file before the edit runs: a pending edit shows its replacements as a diff, and the file's diff with line numbers once it ran. The HTML export presents every tool call and presented custom message.

  New: `volt.registerTool({..., present})` takes a pure, synchronous `present({args, argsComplete, state, result, cwd})` that returns `{title, activity?, summary?, body?, actions?, hidden?, showsDuration?}` of `UiNode` data; `volt.registerMessagePresenter(customType, present)` presents custom messages as `{title?, summary?, body}`; and `volt.registerWorkKind(name, {..., detail})` presents a running item's detail from its title, input, progress, and output (a kind that `requires` remote capabilities is presented without its input and output, since every client sees the detail). Presenters run on the host and must be synchronous; a presenter that throws, returns a promise, or returns data that is invalid or larger than 64 KB (16 KB for paired devices) gets the generic presentation (the tool's name, its arguments, and its output), as do calls of tools without a presenter, including a disabled extension's. Actions in presentations send only the extension's own intents and commands, and `open_work`/`cancel_work` for its own work.

  To migrate, give tools a `present` function and custom messages a presenter (the terminal renderers are removed; see the terminal-only extension API entry). An extension tool that takes a built-in tool's name without its own `present()` presents as the built-in, binding only the extension's own actions. `volt.registerMessagePresenter` throws for the host's message types (`work_notice`, `review`, `subagent_recovery`, `volt-plan-checkpoint`, `volt-plan-execution`), which `volt.sendMessage` also refuses. `ToolExecutionComponent` and `CustomMessageComponent` are no longer exported.

  Protocol clients render tool calls from `TranscriptItem.presentation` (a `ToolPresentation`); a custom message whose type has a presenter carries a `MessagePresentation`. The per-tool fields `summary`, `path`, `args`, `details`, `output`, `outputTruncated`, `diffPreview`, and `patchPreview` are removed from the transcript view (a result's content is fetched with the `content` query), and a tool item's `text` is now its presentation's title and how the call ended (`$ npm test (completed)`). The live `tool` start item carries the running call's `presentation`, later items carry `patch` (`{summary?, body?}` patches of the trees the client holds, at most every 100 ms, so streaming output arrives as appended lines) or a whole `presentation`, and `partial` carries only `content` (`partial.details` and its `toolDetailsMaxSerializedBytes` limit are removed). A client that cannot apply a patch resubscribes after its position. Paired devices receive presentations redacted like every other frame, with image nodes as their description and within 16 KB. Work values' `detail` changes arrive as `patch` items, and a background job's live value now changes with its output, so clients read `work_output` again when the value changes instead of polling it.
- **tui:** The `remote.background` setting is removed: interactive Volt always starts the Volt daemon, which now hosts its conversations. ([#585](https://github.com/volt-hq/Volt/issues/585))
  Migration: delete `remote.background` from your `settings.json`; it no longer has any effect. Interactive Volt starts the daemon on demand, and a daemon started that way exits after five minutes without conversations, terminals, or paired devices. To keep a daemon running across logins, run `volt daemon install-service`; `volt daemon stop` stops it. Print, JSON, and RPC modes still run without the daemon.
- **tui:** `/work` and Alt+J open one work inspector for jobs, subagents, reviews, host actions, and extension work, replacing `/jobs`, `/subagents`, and their keys; a conversation stays open, and a session switch waits, while its work runs. ([#585](https://github.com/volt-hq/Volt/issues/585))
  The inspector lists every work item with its state (suspended and awaiting approval included), progress, kind detail, result, and newest output, and offers what each kind allows: Ctrl+K cancels after a confirmation, Ctrl+R resumes suspended work, and Enter opens the conversation the work runs in or produced. A subagent opens read-only, also after it ended or a restart suspended it. The footer shows open work on one line; a finished job's launch card shows its recorded outcome after a restart instead of "Running at capture"; an extension's own notice text renders as Markdown; notices of finished work queued for the next turn show above the editor; and work that delivers no notice says how it ended in a status line.

  Migration: use `/work` instead of `/jobs` and `/subagents`. In `keybindings.json`, rename `app.jobs.open` to `app.work.open`, `app.jobs.cancel` to `app.work.cancel`, and `app.jobs.follow` to `app.work.follow`; `app.work.resume` (Ctrl+R) is new, and `app.subagents.open`, `app.subagents.previous`, and `app.subagents.next` are removed. Leaving a conversation (`/new`, `/resume`, `/fork`, and their intents) is refused while its work runs; cancel the work or wait for it. A daemon keeps a detached conversation while work runs or an operation holds it, but no longer for work awaiting approval or suspended work.

  Protocol clients: `open_work` on a subagent whose conversation closed answers its conversation, and subscribing to a closed subagent conversation your conversation links answers a snapshot of its log, then `ended{closed}`. Work progress text, step labels, and step keys a host cut no longer show the start of a host path on paired devices, and a work checkpoint or live work value stays within its bound after redaction (its detail, then steps, are dropped). Extensions can no longer send `work_notice` custom messages, which are the host's. SDK callers use `HostedConversation.isActive()` and `waitForIdle()` instead of `session.hasRunningWork` and `session.work.waitForIdle()` for retention, `WorkRegistry.busy()` for running work, and `WorkRecord.checkpoints`; a kind's `maxActive` now counts suspended work, and an item records at most 256 checkpoints.
- **extensions:** Volt no longer loads Pi extension packages: the `pi` package.json manifest key and the `@earendil-works/pi-*` and `@mariozechner/pi-*` import aliases are removed.
  To migrate a Pi extension package, replace its `pi` key in package.json with a `volt` manifest (see the extension manifest entry), import from `@hansjm10/volt-ai`, `@hansjm10/volt-agent-core`, and `@hansjm10/volt-coding-agent` instead of the Pi package names, and depend on `@hansjm10/volt-tui` yourself if the extension imports it. Then apply the other extension API changes in this release.

### Improvements

- **compaction:** Compaction now gives each summarization request its own 10-minute deadline under a 30-minute overall limit, records per-request timing, and writes a debug record when compaction fails. ([#569](https://github.com/volt-hq/Volt/issues/569))
- **daemon:** Compaction failures in daemon-hosted sessions are now recorded in the daemon log with the session, reason, model, and error. ([#470](https://github.com/volt-hq/Volt/issues/470))
- **daemon:** Conversations run in worker processes the daemon supervises, conversations in the same workspace share a worker, and running conversations pick up settings and logins saved by other Volt processes without a restart. ([#585](https://github.com/volt-hq/Volt/issues/585))
  A conversation opens in a running worker of its workspace that was started with the same environment, extensions, tool policy, and project trust, up to six conversations per worker, instead of starting a process of its own. A detached, idle conversation closes after the daemon's retention time while the others in its worker keep running, and a worker exits once it hosts no conversation. A worker that crashes interrupts every conversation it hosts; their clients reconnect and reopen them. A worker that loses its daemon finishes its running turn (at most 60 seconds) and exits, and a restarted daemon waits for those workers before it serves.

  Each worker writes its own log under `daemon/workers/`, and `volt daemon status` lists every worker's pid and log. A worker reloads its conversations' settings when the global or project `settings.json` changes, and its credentials and models when `auth.json` or `models.json` changes, and tells attached clients to refetch them.
- **extensions:** The `request_user_input` tool's questions and an extension's `ctx.ui.setTheme` now reach clients through the protocol, so RPC clients and paired phones can answer the tool's questions too. ([#585](https://github.com/volt-hq/Volt/issues/585))
  The model is offered `request_user_input` while an attached client accepts `user_input` host requests: the TUI, an RPC client, or a phone granted conversation control. The questions go to every such client, the first answer wins, and they wait for a client while none is attached. `ctx.ui.getAllThemes()` lists the host's themes in every mode, and `ctx.ui.setTheme(name)` sends local clients a `set_theme` directive instead of saving the theme as the user's: a TUI whose user picked a theme keeps it, and phones never receive it.
- **extensions:** `ctx.newSession()`, `ctx.fork()`, and `ctx.switchSession()` that a phone invokes on a daemon-hosted session run `withSession` once the phone reconnects to the new session, and report `seeded: true`. ([#585](https://github.com/volt-hq/Volt/issues/585))
- **review:** Review a branch together with its uncommitted changes with `/review branch-uncommitted [base]`, and in the `review` intent as target `branch_uncommitted`.
- **review:** Extensions can register a review engine with `volt.registerReviewEngine`, and `/review --engine <name>` runs a review on it with the engine's own options as flags, completions, and a usage line.
  The host runs the engine as review work, validates what the engine submits, and records the run. The `/review` launcher asks which engine reviews when an extension offers one for the target and adds the engine's options to the options form, and the `reviewEngine` setting makes an engine the default. Protocol clients pass `engine` and `engineParams` to the `review` intent.
- **review:** `/review` starts the review as work and opens the work list on it instead of replacing the editor with a loader, so several reviews can run at once; a review that completes there opens its findings.
  `/review` reads its command line, usage, and completions from the host's declaration of the review command, shows one options form after you pick a target, and echoes the equivalent command.
- **rpc:** A tree navigation (`navigate_tree`) runs beside a client's other intents like `bash` and `compact`, so input sent while it summarizes the branch it leaves queues at once. ([#585](https://github.com/volt-hq/Volt/issues/585))
  `set_model` takes `source: "cycle"` for a client's model-cycle control, which extensions see on `model_select`, and the `conversation_info` query reports whether the conversation's project is trusted (`projectTrusted`, local clients only).
- **rpc:** RPC clients' `!` commands now go through extensions' `user_bash` hooks and show as they run, and opening a session in another project asks that client the project trust question.
  Protocol clients can also change the settings the host reads (`set_settings`), switch settings profiles (`set_profile`), choose the models the model-cycle control steps through (`set_model_scope`), inspect, restart, and trace language servers (`lsp.status`, `lsp.restart`, `lsp.set_trace`), save a debug report (`debug_report`), and sign in to or out of providers (`auth.providers`, `auth.login`, `auth.logout`). Sign-in pages, device codes, and API key entry reach only the client that started the sign-in, never a paired device, and the key never appears in a frame the host sends. MCP audit records now name the caller as `model`, `local`, `remote`, or `cli`.
- **subagents:** Running subagents report the tool they are using as their work progress, in the TUI and on remote clients.
- **subagents:** Subagents working in their parent's directory now share one Git status tracker instead of each running its own git status scans. ([#47](https://github.com/volt-hq/Volt/issues/47))
  The parent session's Git status now also updates when its subagents change files. SDK hosts can share trackers the same way by passing a `GitContextProviderPool` to `createAgentSessionServices`.
- **tui:** Keys you are typing when the project trust prompt or an extension's confirmation appears no longer answer it.
  The trust prompt lists its "Do not trust" answers first, a hook's confirmation lists "No" first, and letters do not move the selection. A decision for this session only applies to the same terminal's later conversations of that project, never to another terminal's. Dismissing the prompt leaves that conversation untrusted and saves nothing; quitting before you answer opens nothing. A managed worktree whose own checkout holds project resources is asked about even when its parent checkout holds none.
- **tui:** Bash, read, and write calls with long output collapse to a line count, such as 600 lines or exit 1 · 600 lines, instead of a few lines of the output.
  A write counts its content up while the model generates it and shows short content whole once written; its diagnostics and errors stay visible collapsed.
- **tui:** Plan tool cards now show what each call changed: the steps a progress update moved and their notes, the steps a draft update added, a submitted plan's synopsis, and a replan's reason, without the internal revision number.
- **tui:** The footer lists open work one row per tool call, with elapsed time and progress, instead of only counts.
- **tui:** Tool calls show a status icon instead of a [success] or [failure] label, with their output indented and dimmed under the title and one expand hint for the newest call.
  Read results no longer end with the continuation note meant for the model, and say how many lines of the file they left. Edits show their +N -M beside the path instead of repeating the path above the diff.
- **tui:** The TUI runs `/model`, `/scoped-models`, `/settings`, `/profile`, `/login`, `/logout`, `/lsp`, `/mcp`, `/extensions`, `/usage`, `/debug`, `/review`, `/plan`, `/build`, and `/fast` through its host as a client, and masks API keys as you type them. ([#585](https://github.com/volt-hq/Volt/issues/585))
  Settings the host reads (personality, transport, review model, images, timeouts, warnings, compaction, queue modes) change through the host; the TUI's own display settings are written by the TUI. A subscription sign-in shows its page in the sign-in dialog and opens it only when it is an http or https address; the code it asks for is entered in the same dialog. An API key shows as bullets and never enters the editor or its history.

  An extension's `ctx.reload()` reloads the TUI's keybindings and theme too.

  `/store` installs, updates, and removes packages as the TUI and offers to reload the conversation, which loads the change; an installed extension starts with the reload instead of at once.

  Protocol clients can pin the pull request a `review` with target `pr` reviews with `url` (the `url` completions offer the current branch's pull request; local clients only), and `set_settings` and the `settings` query carry `warnings`.
- **tui:** The TUI reads its own display settings, themes, and startup notices through its protocol client, so after moving to a session in another project or settings profile it applies that project's display settings and themes. ([#585](https://github.com/volt-hq/Volt/issues/585))
  The model scope line shows under the startup header instead of above the TUI.
- **tui:** The TUI sends what you type, `!` commands, and its model, thinking, and mode keys to its host as a client, and messages sent during a compaction wait in the conversation's queue for every client. ([#585](https://github.com/volt-hq/Volt/issues/585))
  The queue shown above the editor is the conversation's: the dequeue key and Esc take it back from the host. `!` and `!!` commands run on the host and show their output as they run; one run during a turn waits below the transcript until the turn ends. The slash menu, extension shortcuts, and completion triggers come from the conversation's commands, so a prompt template's argument hint shows in the menu, and the TUI reports an extension shortcut that one of its own keys takes.

  Protocol clients can send `steer` and `follow_up` while a compaction or a tree navigation runs: the input waits in the queue and is delivered once it ends. A `bash` intent no longer holds back the intents and queries sent after it on the same connection; `bash` intents still run one at a time. The `resources` query reports keys two extensions bind among its diagnostics. Extension command argument completions use `ExtensionCompletionItem` (`label` is optional).
- **tui:** The TUI's session commands (`/clear`, `/resume`, `/fork`, `/clone`, `/tree`, `/name`, `/session`, `/copy`, `/share`, `/export`, `/import`, `/compact`, `/reload`, `/worktree`, and `/quit`) go to its host as a client. ([#585](https://github.com/volt-hq/Volt/issues/585))
  The `/resume` picker lists and searches sessions through the host and deletes only sessions of the current folder; it says so for a session of another folder in the All scope. A session resumed or imported whose folder is gone still asks to continue in the current one, and so does an extension command's `ctx.switchSession()`. Messages sent during `/compact` wait in the conversation's queue without waiting for the compaction to answer. `/reload` shows the errors the reloaded setup reports, such as a `models.json` the host could not read. A `/worktree` session is stored where the session it leaves is, and is bound to its worktree once the TUI moved to it.

  Protocol clients: a `compact` intent runs in the same lane of its own as `bash`, so the intents and queries sent after it (input, `withdraw_queued`) no longer wait for the compaction. `sessions` items carry a local-only `sessionDir`. An extension command's `ctx.fork()` sends the invoking local client a `set_editor_text` directive with the text it forked before once the client shows the fork, and `ctx.navigateTree()` one with the message it navigated before when the client's editor is empty.
- **tui:** The TUI's footer, working, retry, and compaction indicators, alerts, plan, work inspector, and extension panels follow the conversation as a client of its host. ([#585](https://github.com/volt-hq/Volt/issues/585))
  The host's own notices (a compaction cancelled or failed, retries that gave up, an Anthropic subscription login billing extra usage) show as they arrive; the subscription warning also shows at startup with the other notices the host keeps. In `/work`, a subagent's conversation lists its own work, so the conversations it started open read-only too, closed ones included. Tab from an empty editor moves to the actions, forms, and trees of extension panels; Tab past the last one or Esc returns to the editor.
- **tui:** The TUI draws its transcript as a client of its host, from the conversation's log, its live lane, and the presentations the host computes. ([#585](https://github.com/volt-hq/Volt/issues/585))
  Switching sessions shows the new session once it loaded, and a session that loses its log ends the TUI as before.
- **tui:** A session whose queued input the TUI replays at startup shows, and takes typing, while that input runs, instead of after it finished. ([#585](https://github.com/volt-hq/Volt/issues/585))

### Fixes

- **ai:** Together's DeepSeek V4 Pro, now listed as deepseek-ai/DeepSeek-V4-Pro-0813, keeps its high reasoning level.
- **compaction:** Fixed compaction failing on every attempt with a provider error about tool calls missing results when the session held a turn whose tool calls were rejected or never answered.
- **compaction:** Fixed a session failing every request, compaction included, with a provider error about a tool result that has no tool call, after a compaction summarized away the turn that made the call.
- **daemon:** Fixed long sessions slowing the daemon by copying the whole conversation each time a message committed. ([#749](https://github.com/volt-hq/Volt/issues/749))
- **daemon:** The login service from `volt daemon install-service` keeps starting after `brew upgrade node` removes the previous Homebrew Node version. ([#563](https://github.com/volt-hq/Volt/issues/563))
  The service now records Homebrew's `opt/<formula>/bin/node` link instead of the versioned Cellar path. Services installed earlier switch to it at the next `volt update`; to switch now, run `volt daemon install-service`.
- **daemon:** `volt update` now points an installed login service at the updated installation when the daemon is not running, so the service still starts after an update moves volt. ([#556](https://github.com/volt-hq/Volt/issues/556))
  The service is rewritten without starting the daemon. Previously, a pnpm global update or a renamed package left the service pointing at a removed path, and the daemon failed to start at the next login. On macOS the service is unloaded until the next login; run `volt daemon install-service` to start it sooner.
- **daemon:** `volt update` no longer breaks the installation while the daemon is running; it asks to stop the daemon, updates, and starts it again. ([#546](https://github.com/volt-hq/Volt/issues/546))
  The daemon starts from wherever the package manager put the updated package, including pnpm global installs and renamed packages. A daemon the login service was running is restarted through the service. Non-interactive updates refuse instead and print the stop, update, and start commands. If the install step still fails, the error now says the installation may be incomplete and explains how to recover.
- **deps:** Updated brace-expansion, fast-uri, ip-address, and proxy-addr to versions that fix published security advisories.
- **extensions:** Extension form field patterns with two repeats that can trade characters, such as `a*a*` or `\w+.\w+`, are now refused when the form is asked, so an answer cannot make the host backtrack for polynomial time. ([#585](https://github.com/volt-hq/Volt/issues/585))
- **extensions:** Extensions can no longer write the host's volt.review.* log entries through volt.appendEntry or the writer a new session's setup gets.
- **mcp:** Fixed the mcp tool failing for a server that has not connected yet and for resource, prompt, and tool listings with missing optional fields. ([#683](https://github.com/volt-hq/Volt/issues/683))
- **remote:** Listed, opened, and switched to conversations a terminal started in a workspace's subdirectory or managed worktree checkout on paired phones. ([#722](https://github.com/volt-hq/Volt/issues/722))
- **remote:** A pairing request that names no workspace is now refused instead of registering Volt's agent directory as a shared workspace named "voltd".
  The daemon control protocol's `pair_request` now requires `workspaceName`. `volt remote pair` and `/remote` already send it.
- **remote:** Volt no longer registers a filesystem root, your home directory, or a directory containing or inside its agent directory as a phone-visible workspace without asking.
  Starting Volt in one of those directories asks whether paired devices with access to all workspaces may reach it: yes registers it as usual, no registers it local to this host. Volt asks once; `volt remote workspace add` shares it later. A workspace can now be local to the host: paired devices never see or reach it unless their grant names it, and `volt daemon status` marks it local only.
- **review:** Cancelling a PR review no longer leaves Git processes running in the review checkout, which could keep Windows from removing it.
- **review:** Cancelling a PR review while its checkout is being validated no longer reports the checkout as changed.
- **sessions:** Closing a session waits for the Git status scan it stopped to exit, so Volt can remove the session's worktree right after it closes on Windows.
- **sessions:** Fixed session store opens on Windows failing with EPERM while SQLite was removing a database sidecar file ([#483](https://github.com/volt-hq/Volt/issues/483)).
- **sessions:** Opening a session store while another Volt process initializes or upgrades it no longer fails with "store is busy". ([#712](https://github.com/volt-hq/Volt/issues/712))
- **settings:** A path list under "extensions" in a profile is now reported with the profile it is in and the "extensionPaths" setting to use.
- **store:** Installing azure-devops from /store now loads the extension instead of failing on a missing @earendil-works/volt-ai module, and catalog packages install from volt-hq/Volt. ([#583](https://github.com/volt-hq/Volt/issues/583))
- **store:** `volt store install` and `volt store update` review an extension's permissions as `volt install` does, and an update without a terminal keeps a catalog package at its installed pin when the new pin asks for permissions the installed one did not. ([#585](https://github.com/volt-hq/Volt/issues/585))
  In a terminal, an install asks to acknowledge the permissions not acknowledged yet and removes the package when declined; an update to a new catalog pin asks for the new ones and reinstalls the previous pin when declined (or removes the package when the previous pin cannot be reinstalled). Ending a permission prompt with Ctrl+C or Ctrl+D now declines, in `volt install` and `volt update` too, instead of exiting with the package installed. Without a terminal, permissions are listed unacknowledged, and an update to a new catalog pin reads the pin's manifest before installing it and skips the package (exit code 1) when it declares a permission the installed pin does not, or cannot be read.
- **store:** `volt install` reviews the permissions of a package installed by a path relative to the current directory, and `volt update <source>` reviews the package it updated however its source is spelled. ([#585](https://github.com/volt-hq/Volt/issues/585))
  `/store` in the TUI does the same, and when you decline an update's new permissions it reinstalls the reviewed pin, removes the package if that fails, and reviews the reinstalled revision when its source follows a branch, as `volt store update` does. Declining that revision's permissions too now removes the package in both, instead of leaving it installed unacknowledged, and an install whose package cannot be found to review is removed.
- **tui:** Fixed fullscreen mode redrawing slowly as a conversation grew, which made scrolling a long conversation laggy.
- **tui:** Fixed the footer showing "cache expired" mid-turn while requests were still renewing the prompt cache. ([#724](https://github.com/volt-hq/Volt/issues/724))
- **update:** On Windows, the recovery instructions printed when `volt update` cannot restore a native addon now show normal file paths instead of paths prefixed with `\\?\`.
- **update:** `volt update` no longer breaks an npm installation while other volt processes, such as a daemon for another agent directory or an open session, have its native modules loaded. ([#555](https://github.com/volt-hq/Volt/issues/555))

## [0.2.3] - 2026-09-29

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Improvements

- **extensions:** Extension command handlers now get a `ctx.signal` that aborts when the session loses conversation authority or is disposed, and pending extension dialogs settle when Volt tears down extension UI, with `ctx.ui.custom()` rejecting with `ExtensionUIDismissedError`. ([#525](https://github.com/volt-hq/Volt/issues/525))
- **models:** Updated the model catalog with GPT-6.1 Sol, Grok 4.7 on Bedrock, and current provider pricing and limits.
  GPT-6.1 Sol is available through OpenAI, Azure OpenAI, OpenAI Codex, GitHub Copilot, OpenCode, OpenRouter, and Vercel AI Gateway. It supports low through max reasoning and Fast mode, but not disabled reasoning. OpenAI Codex now defaults to GPT-6.1 Sol instead of GPT-5.5.

  All OpenAI Codex models now use Codex's default 272K-token context window, including GPT-5.6 Sol (previously 1M) and GPT-6 Astra (previously 1.05M). GPT-6 and GPT-5.6 models accept up to 872K tokens through a `contextWindow` model override.

  Removed GPT-5.3 Codex Spark, GPT-5.4, and GPT-5.4 mini from OpenAI Codex, where they are retired for ChatGPT sign-in. Removed retired Together Kimi K2.6 and Kimi K2.7 Code and Mistral Magistral Small entries; Together now defaults to Kimi K3 instead of Kimi K2.6.

### Fixes

- **tui:** Fixed volt exiting when a session's saved state could not be confirmed; it now reloads the session from the store and keeps unsent input in the editor. ([#525](https://github.com/volt-hq/Volt/issues/525))

## [0.2.2] - 2026-09-28

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Improvements

- **docs:** Added current Volt screenshots to the README and guides, including the terminal UI, the session tree, and one conversation shared between the iOS app and the terminal, replacing the inherited Pi images. ([#484](https://github.com/volt-hq/Volt/issues/484))
- **models:** Anthropic, Amazon Bedrock, and Cloudflare AI Gateway now default to Claude Opus 5.5. ([#511](https://github.com/volt-hq/Volt/issues/511))
- **models:** Updated the model catalog with Claude Sonnet 5.5, DeepSeek V4.1 Flash, OpenAI Daybreak aliases, and current provider pricing and limits. ([#528](https://github.com/volt-hq/Volt/issues/528))
  Removed retired OpenCode Go and OpenRouter entries; OpenCode Go now defaults to Kimi K3 instead of Kimi K2.6.

  Claude Sonnet 5.5 offers adaptive reasoning from low through max. Daybreak aliases require separate OpenAI approval. Direct DeepSeek cost estimates use published off-peak prices; peak-hour rates are twice those estimates.
- **plan:** Ready plans now wait at an explicit approval checkpoint with a persistent PLAN READY cue and next-step key hints. ([#330](https://github.com/volt-hq/Volt/issues/330))
  The plan chooser opens once the planning run settles, and the approval cue stays in the plan status line, plan pane, and composer border until you decide. Turn-done notifications say the plan is ready for approval.

  Text typed or pasted while the chooser is focused goes to the composer instead of being dropped, so Enter sends feedback rather than executing the plan. The chooser no longer takes focus mid-run or from a composer holding a draft, and Change Plan keeps any draft already in the composer.
- **site:** Reorganized the volt-cli.dev homepage around a new showcase video, with phone setup requirements and a closing call to action.

### Fixes

- **daemon:** Fixed volt -r keeping an outdated transcript after taking a session over from the daemon, which made the first message fail with a revision conflict. ([#524](https://github.com/volt-hq/Volt/issues/524))
  When a turn or review is still running on the desktop, the transcript reloads after it finishes; typed input stays in the editor until then.
- **extensions:** Extension source context is no longer dropped on a busy machine when revalidation misses a 25 ms deadline; the deadline is now 100 ms. ([#509](https://github.com/volt-hq/Volt/issues/509))
  `volt.getWorkStatus()` now reports `validation_deadline` for context whose sources could not be revalidated in time, instead of `source_unverified`.
- **models:** Z.ai, Z.ai Coding CN, and Cerebras now default to models that exist in the catalog. ([#511](https://github.com/volt-hq/Volt/issues/511))
- **sessions:** Fixed forking or re-syncing a session resumed with "continue in current cwd" switching it back to its original, possibly missing, working directory. ([#524](https://github.com/volt-hq/Volt/issues/524))
- **site:** Fixed missing spaces around installation commands and attribution links on the homepage, blog, and legal pages.
- **standalone:** Windows standalone executables no longer carry a broken signature entry inherited from Node.js, so Windows treats them as unsigned instead of as having an invalid signature. ([#510](https://github.com/volt-hq/Volt/issues/510))
- **store:** The default `/store` catalog is now fetched from volt-cli.dev after the retired GitHub Pages deployment was shut down. ([#485](https://github.com/volt-hq/Volt/issues/485))

## [0.2.1] - 2026-09-27

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Improvements

- **docs:** Updated Volt's project overview and onboarding to explain built-in features, iPhone pairing, and installation requirements.
- **extensions:** Extension `session_before_compact` and `session_compact` events now include `reason` and `willRetry`, so extensions can tell manual, threshold, and overflow compaction apart. ([#239](https://github.com/volt-hq/Volt/issues/239))
- **lsp:** Subagents now share language servers with their parent session instead of starting their own. ([#47](https://github.com/volt-hq/Volt/issues/47))
  `/reload` now keeps healthy language servers running when their server settings are unchanged, and `/lsp restart` also restarts the servers shared with subagents. If subagents fail to start a missing language server, the interactive session still offers once to install it.
- **subagents:** Subagents no longer start their own copy of every eager and keep-alive MCP server; they connect to a server the first time they use it. ([#498](https://github.com/volt-hq/Volt/issues/498))
- **tui:** Completed and handed-off plans can now be closed from the plan pane or with /plan-close, and Volt notes when a plan finishes.

### Fixes

- **ai:** The volt-ai CLI help now shows stable npm commands instead of the retired beta tag.
- **auth:** The local Anthropic and OpenAI Codex sign-in result pages now show the current Volt icon. ([#486](https://github.com/volt-hq/Volt/issues/486))
- **compaction:** Split-turn compaction now works with providers that permit only one active request, and compacting a split turn with no new history keeps the previous summary instead of replacing it with "No prior history." ([#239](https://github.com/volt-hq/Volt/issues/239))
- **daemon:** Daemon-hosted sessions now resolve tools from your login shell environment instead of the environment of whatever started the daemon. ([#464](https://github.com/volt-hq/Volt/issues/464))
  The login shell starts from your session's environment: the launchd or systemd user environment when the login service starts the daemon, or the systemd user manager's environment when a terminal starts it on Linux. Service-manager and desktop-session variables such as `launchctl setenv` values, `environment.d` files, display, and proxy settings are kept. Variables exported only in the terminal that started the daemon no longer reach its sessions. The environment is resolved once per daemon start; run `volt daemon restart` after changing PATH or your shell profile. Set `VOLT_DAEMON_INHERIT_ENV=1` to keep the inherited environment, and check `volt daemon status` for the environment source.
- **daemon:** Fixed relay-disabled phone pairings failing to reconnect after a daemon restart. ([#487](https://github.com/volt-hq/Volt/issues/487))
  Existing relay-disabled pairings need to pair once more after upgrading; later restarts keep them working. A change of the host's LAN IP address still requires pairing again.
- **lsp:** Fixed language servers keeping outdated file contents when a file changed on disk while Volt was syncing it.
- **models:** Fireworks now defaults to DeepSeek V4.1 Flash because Fireworks retired Kimi K2.6.
  The Fireworks model list also drops the other models Fireworks retired. Choose another Fireworks model with /model or --model if you prefer a different default.
- **remote:** Fixed remote sessions rejecting every new message after a prompt failed before reaching the model and the session was later reopened. ([#474](https://github.com/volt-hq/Volt/issues/474))
- **remote:** Relay access now shows when Volt next checks a lapsed Volt Pro subscription, /remote can check immediately after renewal, and daemon status exits nonzero while relay access is unavailable. ([#375](https://github.com/volt-hq/Volt/issues/375))

## [0.2.0] - 2026-09-25

Standalone Windows executables in this release are not code-signed. Windows may show a SmartScreen warning when you first run them.

### Highlights

- Added a Simplified Technical English personality for user-facing responses without changing code or repository artifacts.
- Agents can now use [`web_fetch`](https://volt-cli.dev/docs/usage/#tool-options) to retrieve approved public URLs as bounded readable text after `web_search` or a user-provided link.
  Only links supplied by the user or returned by approved tools are eligible. Non-public destinations are rejected before and after redirects, and response size, parsing work, metadata, and DNS cancellation remain bounded.

  Readable HTML extraction removes navigation and footer chrome while preserving code formatting.
- Added bounded first-request preparation waits, structured LSP discovery, and exact loaded-skill reads for managed extensions. ([#435](https://github.com/volt-hq/Volt/issues/435))
- Added GPT-6 Astra support for OpenAI API, Azure OpenAI, and ChatGPT OAuth.
- Added managed extension tasks, policy-aware repository reads, and ready-only context contributions. ([#431](https://github.com/volt-hq/Volt/issues/431))
- Added subscription-backed managed relay access that moves securely between paired computers. ([#309](https://github.com/volt-hq/Volt/issues/309))
- Added native read-only [Plan mode](https://volt-cli.dev/docs/quickstart/#switch-models) with structured checklists and an explicit, context-clearing handoff into execution.
- After a response sits idle for a minute, the transcript records how long the work took and when it finished.
- Answer focused agent questions with keyboard choices, free-form input, notes, and a review step without leaving the conversation.
- Configure host auto-compaction and exact-model token thresholds from a paired phone with scope-aware, stale-target-safe controls.
- Added session-scoped [Fast mode](https://volt-cli.dev/docs/usage/#slash-commands) with `/fast` controls, a TUI status indicator, and OpenAI Priority processing for eligible OpenAI and OpenAI Codex models. ([#110](https://github.com/volt-hq/Volt/issues/110), [#111](https://github.com/volt-hq/Volt/issues/111), [#112](https://github.com/volt-hq/Volt/issues/112))
  Fast mode persists per branch independently from thinking, synchronizes across attached clients, carries into review inference and findings sessions, and is advertised only for models that support it.
- Added [GPT Image 2 generation and editing](https://volt-cli.dev/docs/usage/#tool-options) for local, attached, and conversation images when using an OpenAI Codex model.
- Added an optional [fullscreen interactive mode](https://volt-cli.dev/docs/usage/#other-options) with fixed input controls and application-owned transcript scrolling.
  Start it with `--tui-mode fullscreen` or select it in `/settings`; regular terminal-owned native scrollback remains the default.
- Review runs retain their current General destination across context replacements and host restarts.
- [Remote clients can now run detached reviews](https://volt-cli.dev/docs/rpc/#detached-review-workflows) of uncommitted changes, branches, commits, and pull requests while the conversation remains available. ([#66](https://github.com/volt-hq/Volt/issues/66), [#80](https://github.com/volt-hq/Volt/issues/80))
  Accepted invocations return a workflow ID immediately and stream sanitized progress events. Clients can fetch findings, list or cancel workflows, and open completed findings in a fresh session on demand.
- Run Bash commands and subagent tasks in the background while Volt continues independent work.
  Use `background: true` on native Bash or confirmed subagent spawning calls, then use `jobs` to list, read, wait for, or cancel the work. Jobs retain bounded output and respect session cancellation, tool grants, and branch ownership. Running jobs do not survive runtime shutdown or restart.
- [Subagents can now discover, follow, and resume runs across the session tree](https://volt-cli.dev/docs/usage/#subagents-mvp), with bounded pagination and confirmation before duplicate work starts. ([#129](https://github.com/volt-hq/Volt/issues/129), [#136](https://github.com/volt-hq/Volt/issues/136), [#146](https://github.com/volt-hq/Volt/issues/146))
  Spawn preflights show the live registry and require exact one-time confirmation before new work starts, helping agents reuse equivalent runs instead of duplicating them.

  Interrupted children can resume from their transcripts after restarts or disconnects. Registry listing and follow remain available when spawning is disabled, and followed output remains explicitly marked as untrusted data.
- The footer now counts down to prompt-cache expiry and warns when the next message will resend the conversation uncached, and RPC clients receive the same status through get_state and prompt_cache_changed.
- Volt keeps supported prompt caches warm while work runs and for 15 minutes after it finishes, so long tool calls and short breaks no longer resend the whole conversation uncached.
  Keepalive replays the previous request without output about a minute before the cache expires (Claude models on the Anthropic Messages API today, with adaptive thinking or thinking off; requests with a Claude 4.5 thinking budget are not refreshed or shown as warm). Extension commands count as work, including while they wait for your input. The footer shows `cache warm 12m` while the idle window runs, refresh costs count toward session totals, and `promptCache.keepAlive` / `promptCache.keepAliveIdleMinutes` or `/settings` control it. After each real request, refreshing stops once it would cost more than the cache miss it avoids (24 refreshes on Opus 5.5's 5-minute cache), and a late timer skips its refresh instead of risking a full-price cache write.
- Volt writes metadata-only prompt-cache audit logs to ~/.volt/agent/prompt-cache-audit/ so cache hit rates and keepalive costs can be compared over time.
  Records cover request token counts and gaps, refresh outcomes and costs, and keepalive stops, never prompt or response content. Set `VOLT_PROMPT_CACHE_AUDIT=0` to turn them off.
- Added an offline, read-only `volt lsp audit` command with content-free usage, outcome, freshness, and latency reports across saved sessions.
- Added per-model auto-compaction token thresholds, configurable with Compact at in /settings or settings.json.

### Breaking Changes

- **agent:** Changed low-level agent dispatch to use delivery-aware next actions and explicit event-stream failure propagation.
  Exhaustive `AgentEvent` consumers must handle `delivery_start`. Low-level loops now always use delivery-aware dispatch: migrate `prepareNextTurn` to `prepareRequest`, and replace `shouldStopAfterTurn`, `getSteeringMessages`, and `getFollowUpMessages` with `nextAction` plus explicit deliveries. Migrate queued-message hooks to an `AgentDeliveryOwner` installed before admission.
- **tui:** Changed custom components to return explicit render frames so terminal image placement survives composition.
  Migrate `render(width): string[]` to `render(width): RenderFrame` and wrap text-only output with `createRenderFrame(lines)`. Use the exported frame composition helpers instead of flattening `child.render(width).lines` when building another component.
- **tui:** Replaced the constructible `TUI` class with explicit main-screen and fullscreen renderers.
  Migrate `new TUI(terminal)` to `new TuiMainScreen(terminal)` and use `TUI` only as a renderer-neutral type. Use `TuiAltScreen` when the application needs an alternate-screen viewport and constrained `VStack`/`HStack`/`ScrollView` layout.
- **remote:** Changed paired-device defaults to track daemon tool grants and include `host.manage.v1`, `inspect`, and `lsp` capabilities. ([#153](https://github.com/volt-hq/Volt/issues/153), [#154](https://github.com/volt-hq/Volt/issues/154))
  Devices paired before this release retain their frozen pair-time tool grant and no longer receive extension-registered tools through the default grant. Re-pair the device or reset its access to the coding preset to adopt the tracking grant. Explicitly customized grants remain pinned.

  `host.manage.v1` enables capability advertisement, host-action responses, and keep-awake without a custom access grant. The `inspect` and `lsp` tools make Plan mode inspection available from paired devices; `lsp` is classified as unsafe alongside `bash`, `edit`, and `write` because its rename and fix actions can edit workspace files.
- **remote:** Removed ActivityKit Live Activity support from remote sessions.
  Clients must stop sending `register_live_activity` and `unregister_live_activity` RPC commands or ActivityKit token data in `register_push_target`. Use ordinary completion notifications through `register_push_target` instead.
- **agent-session:** Removed Agent injection and mutable runtime exposure from AgentSession.
  Construct `AgentSession` with model, stream, conversion, and queue configuration. Use the explicit session capabilities for abort, runtime events, transport, active tool projections, and scoped turn policy.
- **agent:** Removed the legacy Agent wrapper in favor of AgentHarness.
  Migrate stateful integrations to `AgentHarness` with a `Session` and execution environment, or use `agentLoop()` only when the host owns persistence and lifecycle orchestration.
- **subagents:** Replaced implicit delegation-tree consumption budgets with explicit structural safeguards and host-configured token, cost, and deadline limits.
  Hosts that rely on finite tree-wide token, cost, or deadline budgets must configure them explicitly. Hosts that need more than depth 5, 100 total starts, or 16 concurrently active descendants must raise the corresponding `SubagentManagerOptions.delegationLimits` values.

  Structural admission failures reject only new starts without aborting admitted descendants. Per-call, per-definition, and per-child turn safeguards continue to apply.
- **daemon:** UI action invocations now require a correlation ID that the daemon echoes in every response.
  Clients must add a unique, trimmed, non-empty `id` of at most 256 UTF-8 bytes to every `invoke_ui_action` command and correlate the result using the identical response `id`. Invocations without a usable id now receive an uncorrelated `command: "invalid"` failure instead of an id-less `invoke_ui_action` response.
- **review:** Upgraded review to immutable two-pass verification with durable structured findings and lifecycle actions. ([#228](https://github.com/volt-hq/Volt/issues/228))
  RPC clients must migrate review results from transient workflow IDs and legacy `file`/`line` and model-authored coverage fields to durable run IDs, structured change/evidence locations, verification metadata, and host-derived coverage. Clients must also handle complete and incomplete results, paginate durable run listings, and use the new finding lifecycle actions.

  The lifecycle now also:

  - Opens all findings when a blank finding selection starts a fix session.
  - Persists detached review records for empty sessions across restarts.
  - Reports incomplete reviews consistently through host actions, detached workflows, and notifications.
  - Inherits unchanged incremental coverage only from the requested compatible completed review.
  - Requires verification passes to independently inspect in-scope changed files before completion.
  - Keeps feedback export local-only so remote clients cannot write caller-selected host paths.
  - Allows paired remote clients to record outcomes, rerun reviews, and publish reviews.
  - Preserves changed-line locations when reviewed source begins with diff header markers.
  - Keeps reviews with unsupported in-scope changes incomplete.
- **remote:** Local development credential brokers now support separate approvals and repeated pairings on the same device using nonce-prefixed proofs.
  Development callers must replace bare shared-secret `signedAppTransaction` values with `<64-lowercase-hex nonce>.<shared secret>`. Generate the nonce with `openssl rand -hex 32` once per new proof instance and retain the exact composed proof, device ID, app node ID, and refresh-token hash for retries of the same claim. New pairings require a fresh nonce; keep the device ID stable. `VOLT_DEVELOPMENT_APP_STORE_PROOF` remains the shared secret. No database reset or migration is required, and Apple verification is unchanged.
- **rpc:** Added explicit epoch and sequence positions to assistant streaming frames. ([#72](https://github.com/volt-hq/Volt/issues/72))
  RPC clients must adopt assistant base, snapshot, and final frames unconditionally, apply only contiguous compact deltas within an epoch, and seed resumable tool arguments from snapshot `toolState`. TypeScript clients can use `StreamProjectionDecoder` for this reconstruction.
- **jobs:** Background-job waits now suspend until selected jobs finish or steering arrives, without repeated polling turns.
  Replace `jobs wait` arguments using `id` with `ids: [id]`. The default `mode` is `any`; use `all` to await every selected job. Waits no longer have a default deadline; supply `timeoutMs` (0–300000) when a bounded wait is required. Wait results use a `backgroundJobWait` envelope with terminal `results`, metadata-only `pending` jobs, and a `reason` rather than a single `backgroundJob` snapshot. `read` and `cancel` continue to use `id`.

  Source launchers enable private, metadata-only background-job performance logs. Set `VOLT_BACKGROUND_JOB_DIAGNOSTICS=0` to disable them. Logs stay outside conversations and can be analyzed with the repository performance-report script.
- **plan:** Activating Plan mode is now asynchronous so its read-only Git, GitHub, and explicitly trusted MCP inspection tools are ready before planning starts.
  SDK migration: `AgentSession.setAgentMode()` is now asynchronous. Callers must `await session.setAgentMode(...)` before reading planning state or active tools.
- **agent:** Replaced tool termination hints with bounded final-response dispositions and added typed local abort provenance. ([#199](https://github.com/volt-hq/Volt/issues/199))
  Migrate `AgentToolResult.terminate` and `AfterToolCallResult.terminate` to `disposition: "stop"`; use `disposition: "final_response"` when a successful tool should authorize one additional tool-free response.
- **sessions:** Enforced lossless JSON data for persisted session payloads and isolated event snapshots while containing subscriber failures. ([#213](https://github.com/volt-hq/Volt/issues/213))
  Custom messages, tool details and updates, diagnostics, compaction details, branch summaries, and extension replacements must now use plain JSON values. Replace `Map`, `Set`, `Date`, typed arrays, shared memory, cycles, and other rich objects with plain object, array, string, number, boolean, or null representations, and omit optional properties instead of assigning `undefined`.
- **remote:** Remote conversations now use an atomic resumable attachment and input-delivery protocol across reconnects and daemon restarts.
  Remote conversation clients must upgrade with the daemon because conversation attachment now uses the versioned atomic bootstrap-and-tail protocol instead of the legacy snapshot replay sequence.

  Prompt, steer, and follow-up commands now require a stable `clientMessageId`, which the host echoes on the canonical user transcript entry.

  The host now durably deduplicates prompt, steer, and follow-up retries by `clientMessageId`, including across daemon restarts. Input acknowledgements and queued delivery remain durable across branch changes, outstanding records are bounded, and audits identify the acting device.
  Private retry receipts never appear as blank conversations in local or remote session history.

  Conversation runtime, lease, direct-stream, and relay ownership now remain under one stable coordinator through handoff, rekey, reconnect, and retirement.
- **streaming:** Made assistant streaming events immutable and self-contained. ([#72](https://github.com/volt-hq/Volt/issues/72))
  Custom providers must emit fragments through `AssistantStreamNormalizer`. Event consumers must read the immutable `snapshot`, contiguous `seq`, and typed `toolState` fields instead of `partial` or provider-owned argument scratch fields.
- **sessions:** Made session listing, exact-ID resolution, continuation lookup, and remote history discovery independent of transcript payload size by moving live session storage to SQLite ([#328](https://github.com/volt-hq/Volt/issues/328)).
  Persisted `SessionManager.create`, `open`, `continueRecent`, and `forkFrom` calls are now asynchronous. Replace live session-file paths and `getSessionFile()` with `SessionReference` values and `getSessionRef()`. JSONL remains available only for explicit current-format snapshot import and export. Awaited `AgentSession` or `AgentSessionRuntime` disposal releases its manager; callers that directly own a persisted `SessionManager` must await `closePersistence()`. Deep fuzzy, phrase, and regex search still scans extracted searchable text, bounded to one session document in memory at a time.
- **caching:** Replaced legacy long-cache flags with model-specific prompt-cache metadata and provider overrides.
  Custom providers and `models.json` configurations must replace `compat.supportsLongCacheRetention` with model or provider `promptCache` metadata. Declare `retention.long` to enable the `long` preference, or set `promptCache` to `null` in an override to clear inherited cache behavior for an incompatible proxy.
- **boundaries:** Public input, reducer, session-state, and queue-publication boundaries now expose owned readonly projections.
  Migrate code that assigns through `AgentSession.state` to the corresponding session mutation APIs; every state property and its tool/message arrays, pending-tool set, and pending-tool map are now readonly. `AgentHarness.steer()` and `followUp()` now resolve only after passive queue publication completes, while `queueSteer()` and `queueFollowUp()` remain synchronous.
- **review:** Added durable parallel finding discussions with independent read-only conversations and upgraded session storage. ([#341](https://github.com/volt-hq/Volt/issues/341))
  Before opening existing session stores with this version, stop older Volt CLI and daemon processes that own those stores. The first open upgrades the exact supported v1 schema transactionally to v2 while preserving sessions and transcripts. Older binaries cannot reopen upgraded stores. Update the iOS companion together with the host; the discussion RPC contract has no older-host fallback.
- **review:** Review runs retain initial-review request, token, and model-priced cost accounting across completion and interruption ([#409](https://github.com/volt-hq/Volt/issues/409)).
  RPC clients must accept the `unfinished` review status and an absent `endedAt` until a terminal result is committed. Use `usage` summaries and `usageBreakdown` details instead of reconstructing cost from workflow events; absent historical accounting is explicitly unavailable. Costs are model-priced USD estimates, not invoices or subscription charges. Initial-review usage remains separate from discussion usage.

  Custom text providers should set `Usage.availability` to `complete`, `partial`, or `unavailable` according to reported counters; missing metadata is unknown, not reported zero.
- **policy:** Background jobs no longer resume runs explicitly stopped by host turn policies.
  SDK hosts must return `undefined` from next-action hooks and registered turn policies when leaving the suggested action unchanged, rather than returning `context.defaultAction`. Return `pause` for resumable interruptions such as compaction; an explicit `stop` revokes automatic continuation for existing jobs without cancelling workers or discarding their results. Natural completion still permits background wakes, and later explicit prompts remain available.
- **session:** Canonical continuations and structural operations now use store-issued cursors and guarded atomic batches. ([#211](https://github.com/volt-hq/Volt/issues/211))
  Custom `SessionStorage` implementations must provide atomic branch snapshots, exact/descendant guarded `commitBatch()` operations, opaque mutation receipts, and committed/rolled-back/uncertain classification. Harness continuation state now tracks a `ProjectionCursor` plus owned overlay messages; canonical appends reconcile, rewrites invalidate arbitrary overlays, compaction installs a replacement, and tree navigation clears it.

  Runs, compaction, and tree navigation share one Harness operation coordinator. Structural hooks remain abortable until the coordinator seals and submits their single noncancelable canonical commit.
- **delivery:** Replaced delivery participants with stable owners, attempt-bound store receipts, and fence-first closure. ([#205](https://github.com/volt-hq/Volt/issues/205), [#207](https://github.com/volt-hq/Volt/issues/207), [#214](https://github.com/volt-hq/Volt/issues/214))
  Replace `prepareDelivery` and transaction participants with an `AgentDeliveryOwner` installed before admission. Implement side-effect-free `prepareLogical()`, atomic `commitAttempt()`, and passive `finish()`; committed and retained outcomes require store-verifiable receipts bound to delivery ID, inbox epoch, attempt ID, and exact canonical projection delta.

  `AgentHarness.dispose()` is now a synchronous fence-only alias for `requestClose()`. Call `waitForClosed()` externally to join active operations, delivery settlement, notifications, and persistence. Owner callbacks may request abort or close but must not join closure from inside themselves.
- **rpc:** Changed `message_update` frames to carry only deltas instead of accumulated partial messages. ([#44](https://github.com/volt-hq/Volt/issues/44))
  Every `message_update` frame previously serialized the full accumulated assistant message twice (as `message` and as `assistantMessageEvent.partial`), making streaming bandwidth quadratic in message length on stdio RPC, Iroh remote, `--mode json`, and daemon viewer feeds. Frames now carry only the streaming delta; `message_start` seeds the accumulator, `message_end` carries the final message, and a client attaching mid-message receives one full `message` snapshot on its first update. Daemon viewer feeds still carry full messages but drop the duplicated partial.

  Migration: clients using the bundled RPC client (`RpcClientBase` and SDK clients built on it) are unaffected — full `message` and `partial` fields are reconstructed transparently. Clients reading raw JSONL frames must accumulate deltas per the reconstruction rules in `docs/rpc.md` (`text_delta`/`thinking_delta` append to the block at `contentIndex`; `toolcall_start` carries an id/name stub, `toolcall_delta` streams raw argument JSON, `toolcall_end` is authoritative), or read only `message_end` for final content.
- **extensions:** Omit prepared context when tool policy changes before provider admission, without retrying validation. ([#433](https://github.com/volt-hq/Volt/issues/433))
  Host turn policies now snapshot callbacks: replace mutation of a registered policy object with `registration.update(nextPolicy)`. After changing callback closure state, call `registration.invalidate()` synchronously. Extension `tool_call` and `tool_result` registrations return the same update/invalidate/removal handle; loaded handler lists are host-owned rather than mutable maps.

  Custom Harness request-boundary callbacks must return `{ messages, authorization: { isCurrent, settle } }` instead of a message array. Both authorization callbacks are synchronous; `settle` reports final provider-handoff inclusion or omission, not provider success. Do not change authority or invoke extension code from these callbacks.

### Improvements

- **agent:** Added collaborative and pragmatic personality options selectable from settings and the TUI.
- **agent:** Added ordered AgentHarness host-policy hooks, optional-model startup, and complete provider stream configuration.
- **agent:** Improved task continuity across side questions and compaction, clarified approval blockers, and reduced unnecessary repeated validation. ([#356](https://github.com/volt-hq/Volt/issues/356))
- **agent:** Kept coding tasks scoped to the requested outcome when reviews or validation reveal unrelated issues.
- **blog:** Made the Volt origin story easier to discover from the GitHub repository.
- **cli:** Reduced cold startup latency for npm installations by shipping a bundled CLI entrypoint. ([#285](https://github.com/volt-hq/Volt/issues/285))
- **compaction:** Compact context in one cache-preserving request when it fits, with a small summary budget, bounded retries and cancellation-safe fallback for oversized input.
  Built-in summary generation keeps the current reasoning setting for cache reuse, requests at most 4096 summary tokens, and has a five-minute deadline. Empty, truncated, tool-calling or overlong summaries leave the original context intact.
- **compaction:** Show and save cache-hit token usage for each compaction request, keeping native requests, retries, and chunked fallbacks separate.
- **compaction:** Added opt-in redacted Codex request diagnostics to compare compaction cache reuse with normal replies.
- **daemon:** Associated trusted sessions with exact pull requests in remote Work lists.
- **daemon:** Preserved each new session's starting Git context for remote work organization.
- **daemon:** Reduced background daemon memory usage by favoring memory-efficient Node.js optimizations.
- **daemon:** Preparing successive pull-request reviews is faster when checkouts for other pull requests are retained. ([#426](https://github.com/volt-hq/Volt/issues/426))
- **docs:** Updated the product philosophy to reflect native Plan mode and subagents.
- **extensions:** Added an opt-in deterministic context-preparation example with bounded skill and source excerpts. ([#437](https://github.com/volt-hq/Volt/issues/437))
- **lsp:** Automatic diagnostics now report bounded changes with freshness labels, independent check controls, and conservative Swift project-context evidence.
- **lsp:** Make language-server failures and diagnostic freshness explicit, validate native TypeScript compatibility, and support Swift/SourceKit without automatic project setup.
- **lsp:** Enabled navigation, diagnostics, and refactoring across workspace boundaries, including sibling repositories and symlinked dependencies.
- **lsp:** Inspect language-server readiness, capabilities, failures, and idle or disabled state without starting servers, while Plan mode blocks automatic repair installs.
- **lsp:** TypeScript projects now use TypeScript 7's native language server for diagnostics and navigation. ([#334](https://github.com/volt-hq/Volt/issues/334))
- **mcp:** Find tools with fewer discovery calls and retrieve selected fields or complete rows from cached results without loading entire catalogs or outputs into context. ([#469](https://github.com/volt-hq/Volt/issues/469))
- **models:** Added GPT-6 Sol, GPT-6 Luna, and Claude Opus 5.5 with updated pricing and supported reasoning levels, and refreshed the provider model catalog.
- **plan:** Plan details now wrap complete checklists, and planning updates show focused semantic checklists instead of JSON.
- **plan:** Plan execution now freezes approved scope and requires explicit reapproval before structural changes.
  Plan state now travels through append-only checkpoints and progress results so ordinary planning and execution turns remain provider-cacheable.
- **plan:** Plan mode now creates a working draft early and refines it as research changes its understanding.
- **plan:** Made submitted plans self-contained for current-context and fresh-session execution.
- **prompts:** Actionable questions now execute in the same turn unless safety, authority, or material ambiguity requires clarification.
- **providers:** Updated available models, pricing, and token limits from provider catalogs, including Vercel AI Gateway.
- **release:** Stable releases now publish through npm `latest` and GitHub's latest non-prerelease channel.
- **remote:** Remote clients can now inspect session branches without loading the full conversation tree. ([#240](https://github.com/volt-hq/Volt/issues/240))
- **remote:** [Configured remote agents](https://volt-cli.dev/docs/daemon/#configured-remote-agents) can now discover read-only workspace defaults and retry caller-named conversation creation safely.
  Clients can discover workspace model defaults without side effects, provision worktrees separately, and safely retry the normal configured attach flow with the same session identity.
- **remote:** [Managed relay enrollment](https://volt-cli.dev/docs/daemon/) now runs through the normal daemon pairing flow, so paired iOS clients connect without manually configured relay credentials.
  The credential service refreshes and explicitly revokes node-bound credentials, persists state across broker restarts and replicas, and keeps enrollment retryable through reconnects, pairing cancellation, daemon restarts, and stalled networking.

  Production and canary relay fleets are bound to their exact broker and relay origins. Expired, revoked, or cross-environment credentials are rejected, and established connections close when access expires.
- **remote:** Remote clients can now display [path-free Git context](https://volt-cli.dev/docs/rpc/#get_state), including branch, divergence, operation, and status, from session state and live updates.
- **remote:** Added authoritative start and end times to detached review lifecycle events.
- **remote:** Added host-authoritative agent run timestamps so connected clients can show accurate elapsed time.
- **remote:** Added plan-ready and target-aware review completion notifications with canonical workspace metadata. ([#151](https://github.com/volt-hq/Volt/issues/151))
- **remote:** Notification deep links now open on their source host. ([volt-app#118](https://github.com/volt-hq/volt-app/issues/118), [#289](https://github.com/volt-hq/Volt/issues/289))
- **remote:** Remote clients can request a correlated assistant-stream recovery snapshot after detecting frame loss, restoring live transcripts without waiting for the message boundary.
  Recovery validates the client's exact stream position and continues from a matching checkpoint.
- **remote:** Iroh handshake failures now distinguish permanently missing workspaces (`workspace_missing`) from transiently unavailable ones (`workspace_unavailable` with a `retryAfterMs` hint), so clients can stop or pace retries. ([#88](https://github.com/volt-hq/Volt/issues/88))
- **remote:** Made mobile Work discovery load only the pinned session context it needs.
- **remote:** Phone pairing QR codes render as sharp images in terminals with Kitty or Sixel graphics, so they fit standard 80x24 windows such as Windows Terminal.
- **remote:** Made /remote explain relay access problems and guide confirmed credential resets into fresh phone pairing.
- **remote:** Made reviews started in the TUI visible and cancellable from paired Volt apps.
- **remote:** Reduced remote session resume overhead for long histories.
- **remote:** Review discussions apply the selected chat model and thinking level before their first turn and retain them on reset.
- **remote:** Remote clients can now retrieve complete sanitized assistant transcript text for the latest turn and paginated older entries. ([#85](https://github.com/volt-hq/Volt/issues/85), [#86](https://github.com/volt-hq/Volt/issues/86))
  The branch-latest assistant message is served complete (up to the 256 KiB live assistant content budget) in conversation bootstraps, resync checkpoints, `get_transcript` head pages, and its transcript commit frame. Older or over-budget entries remain bounded in transcript pages and can be retrieved through the paginated `get_transcript_entry_text` RPC.
- **review:** Show concise review results with expandable evidence and clear static-validation limits. ([#359](https://github.com/volt-hq/Volt/issues/359))
- **review:** Added pull request discussions and linked issue context to both review passes.
- **review:** Exposed pull request headers and truthful changed-file summaries to paired apps. ([#331](https://github.com/volt-hq/Volt/issues/331))
- **review:** Reduced Git subprocess overhead when preparing and validating PR review checkouts.
- **review:** Finding discussions use their finding titles in session lists and chat headers. ([#341](https://github.com/volt-hq/Volt/issues/341))
- **review:** The footer now displays the active review context and cumulative review cost.
- **rpc:** RPC client authors can now validate integrations against the committed `packages/coding-agent/contract/rpc-schema.json` JSON Schema, which CI keeps aligned with the wire contract.
- **rpc:** RPC commands now reject unknown fields and validate every command type against the schema-derived contract.
- **rpc:** Local and remote clients can now complete workspace branch names for the `review.branch` action through `get_ui_action_completions`. ([#79](https://github.com/volt-hq/Volt/issues/79))
- **rpc:** RPC clients can list, inspect, and cancel background jobs, receive live status updates, and recover current job summaries after reconnecting.
- **rpc:** The host now emits a terminal `subagent_disposed` event whenever it releases a local RPC-managed subagent (abort, dispose, failed start, or a session switch disposing active subagents). ([#44](https://github.com/volt-hq/Volt/issues/44))
  Host-side disposals (for example a session switch while a subagent streams) previously produced no terminal frame, so the bundled RPC client retained that subagent's message-delta accumulator indefinitely. The bundled client now drops the accumulator on `subagent_disposed`; raw-frame consumers should treat it as the end of that subagent's event stream.
- **session:** Session saves no longer block active conversation work while preserving ordered, durable shutdown and handoff behavior. ([#46](https://github.com/volt-hq/Volt/issues/46))
- **sessions:** Bounded deep-search accumulation to one session document while preserving matching and ranking.
- **sessions:** Kept live session history listings responsive for long conversations.
- **sessions:** Kept long session saves responsive as conversation history grows.
- **sessions:** Made cold session browsing avoid full-store foreign-key scans during routine opens.
- **site:** Added blog social metadata, RSS discovery, and crawler guidance.
- **site:** Updated the public site to use Volt's app icon, purple TUI palette, and current product links.
- **sqlite:** Reduced session listing, recent-session lookup, and SQLite index write overhead for workspaces with long histories.
- **subagents:** Reduced in-process subagent streaming overhead by roughly 4–7× for long outputs.
  Parent-child RPC frames now pass as structured objects in-process, avoiding repeated serialization and quadratic work.
- **subagents:** Made subagent delegation local-first by default. ([#143](https://github.com/volt-hq/Volt/issues/143))
- **subagents:** Long-running subagents now receive a wrap-up warning at 80 turns and a tool-free final-report prompt at 120 turns.
  Host `turnLimits` overrides stay consistent: an unset warning threshold clamps to `min(80, maxTurns)`, an explicit `warnAtTurns` above a finite `maxTurns` is rejected, and an infinite `maxTurns` without an explicit warning disables both stages.
- **tools:** Bash commands that stop producing output are now killed as hung after five minutes, and timed-out commands no longer leave stray processes running. ([#125](https://github.com/volt-hq/Volt/issues/125))
  Silence, not elapsed time, is what separates a hung command from a slow one, so long-running commands no longer need an inflated `timeout` to stay safe. Pass `stallTimeout` to adjust the window for commands that are legitimately quiet for long stretches, or `0` to disable the check. Explicit `timeout` values are now capped at one hour.

  Teardown now enumerates the whole process tree before signalling, so a child that moved itself into its own process group — as test runners and daemons commonly do — is killed rather than orphaned. Commands also get a brief SIGTERM grace period to clean up before SIGKILL.
- **tui:** Background jobs now show live status, elapsed time, and recent output, with a `/jobs` inspector for scrolling output and cancelling individual jobs ([#378](https://github.com/volt-hq/Volt/issues/378)).
- **tui:** Background jobs use a single compact status line, and completed, failed, or cancelled notices disappear after the agent collects their results.
- **tui:** Reduced duplicate background-job details by keeping one main card, hiding redundant completion notices, and collapsing inspection snapshots to expandable single-line entries.
- **tui:** Simplified job tool cards by hiding collapsed IDs, redundant snapshot labels, duplicate hints, and model-only wait instructions while keeping status and output warnings visible.
- **tui:** Fullscreen mouse-wheel scrolling now moves three lines per event instead of one.
- **tui:** Improved the startup wordmark's V alignment.
- **tui:** Expanded OpenAI Codex GPT-5.6 Sol sessions to a 1M-token context window and added a configurable 350K-token context warning threshold.
- **tui:** Added a responsive plan inspector that keeps canonical plan lifecycle state visible beside the conversation in regular and fullscreen modes.
  Wide terminals keep at least 80 columns for the conversation and show a focusable, independently scrollable 48–72-column plan pane above the full-width footer. Compact terminals retain Plan Details, while responsive transitions preserve regular-mode scrollback and fullscreen paging, search, pointer routing, images, overlays, and custom UI focus.
- **tui:** Show background job completion notices with clear statuses and task names instead of internal instructions.
  Expand job details with the configured tool-output shortcut to see full job IDs and elapsed times. Model-facing notices remain unchanged.
- **tui:** Show live tool preparation and execution progress, with bounded private debug capture and never-started call diagnostics.
- **tui:** Reduced Plan mode noise with compact working drafts and grouped execution substeps that expand only when relevant ([#314](https://github.com/volt-hq/Volt/issues/314)).
- **tui:** Added negotiated [Sixel image rendering](https://volt-cli.dev/docs/terminal-setup/#windows-terminal) in Windows Terminal 1.22+, including fullscreen scrolling, cropping, and stale-image repainting.
  Sixel output uses deterministic adaptive quantization with up to 256 colors for improved fidelity without dithering.
- **usage:** Added normalized [subscription quota reporting](https://volt-cli.dev/docs/usage/#slash-commands) through `/usage` and local or paired-device RPC for Claude and ChatGPT OAuth logins. ([#260](https://github.com/volt-hq/Volt/issues/260))
- **web-search:** Structured OpenAI and OpenAI Codex search results now use roughly 14x less context and respect requested result limits.
- **website:** Added privacy and terms pages for Volt's managed services.
- In-app release notes and extension catalog links now point to the Volt repository under the `volt-hq` GitHub organization.

### Fixes

- **agent:** Prevented session message snapshots from mutating canonical conversation history.
- **agent:** Exported usable branch-summary options and allowed successful tools to return non-cloneable details when no result hooks are registered.
- **agent:** Fixed retries, compaction, and paused continuations losing current context or final-response authority.
- **agent:** Canceled prompt preflights and retained delivery retries now preserve the context they were admitted with.
- **agent:** Made automatic context compaction retry transient summary failures, stop safely when recovery cannot complete, and use supported reasoning levels.
- **agent:** Prevented long tool-heavy sessions from exhausting memory as session history grows.
- **agent:** Fixed structural requests bypassing provider policy and no-op continuation requiring model-backed state.
- **agent:** Prevented automatic session naming from breaking tool continuations.
- **agent:** Prevented new turns and pending operations from starting while session cancellation drains background work. ([#380](https://github.com/volt-hq/Volt/pull/380))
  Hosts can share an `AgentHarnessAdmissionGate` across foreground and detached work. Cancellation preserves queued context and job inspection, and admission resumes after cleanup unless the session was disposed.
- **ai:** Batched streaming tool previews and stopped overloaded event queues from growing without a bound. ([#354](https://github.com/volt-hq/Volt/issues/354))
- **ai:** Bound tool argument preparation with independent time and byte budgets, and stop safely when a limit is reached. ([#350](https://github.com/volt-hq/Volt/issues/350))
- **ai:** Fixed Claude Opus 5 and Claude Sonnet 5 requests failing with a 400 error when thinking or a temperature is set, and made their xhigh and max thinking levels available.
  Claude models now use adaptive thinking unless they are Claude 4.5 or earlier, and omit temperature from Claude 4.7 onward, so new Claude releases no longer need a code change to accept these requests. Claude Opus 4.7 and later expose the max thinking level on Anthropic, Amazon Bedrock, and gateway providers. GitHub Copilot now routes Claude 5 models through the Anthropic Messages API. Amazon Bedrock application inference profiles whose name mentions Claude without a version now use adaptive thinking.
- **ai:** Fixed malformed diagnostic getters interrupting otherwise valid streamed responses and compaction.
- **ai:** Fixed resumed conversations failing with orphaned tool results after interrupted tool generation. ([#355](https://github.com/volt-hq/Volt/issues/355))
- **ai:** Let long document and tool arguments keep streaming while bytes arrive, timing out after five minutes without progress by default.
  Use `toolArgumentLimits.maxIdleMs` to adjust the idle timeout. A total preparation deadline applies only when `toolArgumentLimits.maxDurationMs` is explicitly configured. Byte limits and complete-JSON validation still apply before execution.
- **anthropic:** Updated Claude subscription request headers to match the verified Claude Code 2.1.280 client identity.
- **atomic-append:** Fixed uncertain atomic session appends without exposing stale live conversation state. ([#217](https://github.com/volt-hq/Volt/issues/217))
  Reconciliation now classifies storage effect separately from generation authority, retires stale managers before they can overwrite newer session bytes, fences queued canonical projection responses, and permits a fresh runtime generation to reopen the authoritative session.
- **caching:** Codex models that opt out of prompt-cache retention no longer reuse WebSocket connections or continuation state.
- **compaction:** Fixed compaction failing on Claude adaptive-thinking models such as Opus 5.5, on Anthropic and Amazon Bedrock, because thinking used up the summary's output limit.
- **compaction:** Preserved other models' compaction thresholds when multiple sessions save global or profile settings.
- **compaction:** Compaction now reserves context for active tool definitions and keeps retained messages within the effective budget.
- **compaction:** Kept the full conversation in native compaction requests to improve cache reuse while preserving recent messages verbatim.
- **compaction:** Preserved earlier constraints and progress when fallback compaction splits an ongoing turn with no complete history turns.
- **compaction:** Recover from provider context overflows that return no summary output by using chunked compaction, while continuing to reject genuinely truncated summaries.
- **compaction:** Fixed threshold compaction repeatedly re-triggering when a conversation ended in a long run of tool results; the compaction cutoff now advances past trailing tool results, and the reported estimate matches the context actually retained for the retry. ([#25](https://github.com/volt-hq/Volt/issues/25))
- **daemon:** Prevented closed Iroh transcript streams from crashing voltd. ([#57](https://github.com/volt-hq/Volt/issues/57))
- **daemon:** Keep active managed checkouts protected from reclamation when the daemon disconnects or restarts. ([#442](https://github.com/volt-hq/Volt/pull/442))
- **daemon:** Concurrent daemon starts wait for the winning daemon to become ready instead of failing when the losing process exits.
- **daemon:** Made daemon restarts recover promptly from stalled network teardown without interrupting admitted work.
  Accepted remote streams, pairing tickets, control requests, and startup state now drain within a bounded shutdown window before durable state closes. If the operating system refuses termination, shutdown fails closed instead of risking overlapping daemon ownership.
- **daemon:** Allow slow daemon startup up to 60 seconds and distinguish a still-running child from an exited process when readiness cannot be confirmed. ([#395](https://github.com/volt-hq/Volt/issues/395))
- **daemon:** Prevented long lease-drain overlays from truncating assistant output. ([#63](https://github.com/volt-hq/Volt/issues/63))
- **daemon:** Allowed slower Windows daemon startups to become healthy before reporting failure. ([#188](https://github.com/volt-hq/Volt/issues/188))
- **daemon:** Kept Windows workspaces and worktrees available when opened through equivalent long-form or 8.3 paths.
- **daemon:** Contained failed background Work association refreshes and retried them with backoff.
- **daemon:** Custom push relays retain their configured authentication and never receive managed relay credentials.
- **daemon:** Fixed daemon workspace matching and remote path sanitization on Windows. ([#32](https://github.com/volt-hq/Volt/issues/32))
- **daemon:** Fixed interrupted prepared PR sessions resuming without their original PR and commit constraints.
- **daemon:** Fixed large Work histories repeatedly failing to persist near the storage limit.
- **daemon:** Fixed namespaced feature branches being treated as base branches across sessions.
- **daemon:** Fixed older registered workspaces missing PR-aware Work grouping.
- **daemon:** Fixed phone reconnects through pre-rekey TUI session aliases. ([#259](https://github.com/volt-hq/Volt/issues/259))
- **daemon:** Fixed prepared PR reviews blocking independent sessions with the same ID in another workspace.
- **daemon:** Fixed remote sessions failing to open after the daemon started SQLite session storage.
- **daemon:** Fixed source-checkout daemon startup failing when compiled workspace packages are stale.
- **daemon:** Fixed the daemon freezing when a remote client detached while a ! command, extension command, or reload was running; shutdown and TUI lease handoff now also wait for that work instead of cutting it off.
- **daemon:** Fixed warm TUI lease handoffs leaving a conversation permanently unreachable from paired phones with "conversation owner changed; retry" until the TUI released the session. ([#81](https://github.com/volt-hq/Volt/issues/81))
  After a warm daemon-to-TUI handoff the conversation authority kept its retired runtime lifecycle and rejected every subsequent phone relay attach. Relay attaches now succeed while the TUI owns the session, a daemon reservation racing relay closure reports the accurate transient reason, and rejected relay handshakes record the underlying error in the daemon audit log.
- **daemon:** Keep conversations recoverable when workspace session storage is unavailable.
- **daemon:** Kept review-created sessions grouped with their parent pull request in Work.
- **daemon:** Kept sticky Work associations refreshing after their branch head advances.
- **daemon:** Linked pull request status in Work now keeps refreshing after a session leaves the PR branch, its runtime ends, or the daemon restarts. ([#468](https://github.com/volt-hq/Volt/issues/468))
  Existing Work associations are reset once on upgrade; active sessions relink their pull request the next time their branch is observed.
- **daemon:** Preserved structured Iroh handshake failures until remote clients close the connection. ([#67](https://github.com/volt-hq/Volt/issues/67))
- **daemon:** Prevented delayed Work discovery from overwriting newer branch observations shared across sessions.
- **daemon:** Prevented hidden daemon subprocesses from flashing command windows on Windows.
- **daemon:** Prevented stale TUI Git observations from replacing newer remote Work state.
- **daemon:** Kept phone relay connections responsive while warm conversation switches finish.
  Relay offers now wait until the target session runtime is ready instead of reaching it mid-switch.
- **daemon:** Fixed worktree-bound conversations failing to resume after a daemon restart with "stored session working directory is outside the authorized workspace". ([#83](https://github.com/volt-hq/Volt/issues/83))
  Session rekeys (fork/new), missing-session replacements, and TUI-side rekeys now keep the durable worktree binding covering the current session id, and resume/relay resolution heals stranded bindings (including subagent sessions) from the session's stored working directory. Attach failures additionally audit the target session id.
- **daemon:** Fixed Windows worktree reclamation, leaked capacity after rejected restores, pending review source protection, and capacity errors when retrying archived reviews.
- **daemon:** Allow fresh local sessions in managed worktrees to start and retain checkout protection with default or custom session stores. ([#442](https://github.com/volt-hq/Volt/pull/442))
- **daemon:** Prevented PR review preparation from running Git filters enabled only in the destination worktree.
- **daemon:** Preserve source checkouts required by bound PR reviews during automatic worktree reclamation.
- **daemon:** Prevented concurrent worktree reclamation from removing a pull-request review's source while preparation is in progress. ([#442](https://github.com/volt-hq/Volt/pull/442))
- **daemon:** Local resume completes interrupted checkout restoration and protects managed worktrees from reclamation until session teardown, including print and JSON runs. ([#442](https://github.com/volt-hq/Volt/pull/442))
- **daemon:** Preserve prepared PR review checkouts until conversation attachment instead of removing them during retention cleanup.
- **daemon:** Reclaim safe inactive worktree checkouts before capacity is exhausted while retaining session history and exact resume placement ([#426](https://github.com/volt-hq/Volt/issues/426)).
  Retention defaults to one hour and reconciles after restart. Protected work remains untouched, and PR preparation reports worktree capacity failures distinctly from GitHub or checkout failures.
- **daemon:** Failed archived-session resumes no longer consume checkout capacity when the branch is already checked out elsewhere.
- **daemon:** Isolated fallback control sockets for distinct agent directories. ([#126](https://github.com/volt-hq/Volt/issues/126))
- **daemon:** Allow overlapping local sessions and subagents to acquire the same managed checkout without spurious restoration failures.
- **diagnostics:** Fixed private Windows review diagnostics failing to be retained when PowerShell startup takes longer than 10 seconds.
- **diagnostics:** Fixed Windows diagnostic captures hanging after the private writer process exits.
- **diagnostics:** Fixed Windows diagnostic captures waiting for input pipe closure after receiving a complete request.
- **diagnostics:** Windows private diagnostics no longer launch PowerShell for each write, avoiding startup delays during session shutdown.
- **extensions:** Context preparation now ignores incomplete source references at the input cutoff instead of reading a different file or range.
- **extensions:** Preserved context validation concurrency limits and cancellation ownership when preparation waits are enabled.
- **extensions:** Omit prepared repository context when tool policies change during source validation.
- **extensions:** Prevented the context preparation example from reading local path suffixes embedded in URLs or absolute paths.
- **extensions:** Fixed the context preparation example to recognize complete digit-leading and numeric-only skill names instead of omitting them or selecting an alphabetic suffix.
- **extensions:** Fixed contractions and possessives suppressing later explicit source paths in the context-preparation example.
- **extensions:** Fixed context preparation selecting potentially ambiguous skill guidance from truncated catalogs while preserving explicit-source excerpts.
- **extensions:** Prevented the context preparation example from reading unintended file suffixes from unterminated quoted paths.
- **extensions:** Exposed prompt cache metadata when extensions register model providers.
- **extensions:** Applied valid top-level provider registrations before selecting the initial session model while reporting invalid registrations without aborting startup.
- **github:** Stopped pull request reviews from retrying repeated GitHub pagination cursors indefinitely.
- **jobs:** Automatically resume idle conversations to collect completed or failed background work, without waking after cancellation. ([#392](https://github.com/volt-hq/Volt/issues/392))
- **jobs:** Preserve long-line Bash output tails alongside truncation footers and exit status in background job snapshots.
- **jobs:** Show truncation warnings in live background Bash reads and the inspector when earlier output has been dropped.
- **jobs:** Preserved automatic background outcome handling across resumable policy pauses without repeatedly retrying paused work.
- **lsp:** Built-in Go and Rust language servers now start when installed outside PATH, and a missing rust-analyzer component offers the reviewed install instead of failing to start ([#459](https://github.com/volt-hq/Volt/issues/459)).
- **lsp:** Fixed diagnostics collection reporting spurious failures when other files synchronize concurrently.
- **lsp:** Fixed existing cross-file errors being reported as newly introduced when baseline diagnostics are stale or unavailable.
- **lsp:** Fixed explicitly named Windows language-server executables being skipped when their extension was absent from PATHEXT.
- **lsp:** Fixed repeated diagnostic timeouts hiding new errors in other open files.
- **lsp:** Preserved symlinked workspace aliases and isolated automatic language-server install prompts between sessions.
- **lsp:** Fixed macOS path aliases causing absolute navigation output and rejected workspace edits.
- **lsp:** Preserved Windows executable ordering, caller-independent installs, and valid case-insensitive workspace paths.
- **lsp:** Made language-server startup deterministic and workspace-confined, limited automatic installs to missing unchanged built-ins, and preserved complete startup diagnostics.
- **lsp:** Prevented failed servers from hanging startup and stale documents from reading outside the project workspace.
- **lsp:** Prevented unsafe or stale language-server workspace edits from changing unintended files. ([#278](https://github.com/volt-hq/Volt/issues/278))
- **lsp:** Fixed offline audits missing session stores when the workspace path uses a symlink.
- **lsp:** Prevent cancelled installation prompts from restoring stale server failures after restart or reload.
- **lsp:** Report cancelled installations instead of leaving their status running when restart or reload races with installer completion.
- **lsp:** Verify language-server readiness after installation and explain launcher repair without restarting the conversation. ([#399](https://github.com/volt-hq/Volt/issues/399))
- **lsp:** Keep language-server startup failures handled and health evidence accurate after callers cancel.
- **lsp:** Preserve current diagnostics published during dependency refresh instead of returning a spurious timeout.
- **lsp:** Report one final readiness status for shared language-server installations without hiding failures in other project roots.
- **mcp:** Keep tool discovery and MCP results within the configured output budget, with compact tool summaries and cache retrieval for large results. ([#469](https://github.com/volt-hq/Volt/issues/469))
- **packaging:** Fixed local builds failing to resolve the optional Iroh native adapter.
- **plan:** Plan mode no longer becomes ready without preserving the feedback that produced the final plan. ([#212](https://github.com/volt-hq/Volt/issues/212))
- **plan:** Submitted plans now accept queued revision feedback without redundant research while requiring fresh evidence after tree navigation.
- **plan:** Completed approved plans now persist a final assistant summary while preserving Build tools for the next request, and known cancellations record their source. ([#199](https://github.com/volt-hq/Volt/issues/199))
- **planning:** Encourage approved checklist updates as work starts and verified outcomes finish, rather than deferring progress until the end. ([#417](https://github.com/volt-hq/Volt/issues/417))
- **relay:** Carried authorized workspace catalogs through TUI relays so initial remote host metadata matches daemon-owned conversations. ([#250](https://github.com/volt-hq/Volt/issues/250))
- **relay:** Fixed canary credential-broker deployment to preserve both App Store subscription product IDs.
- **relay:** Fixed pairing and entitlement reconciliation rejecting subscriptions in billing grace after a scheduled product change.
- **remote:** Limited repeated relay subscription checks to once per hour while preserving suspended pairing heartbeats and notification-based recovery.
- **remote:** Prevented connection cleanup from interrupting sibling Iroh handshake responses. ([#69](https://github.com/volt-hq/Volt/issues/69))
- **remote:** Pairing QR codes fit in terminals with four fewer rows, and size warnings show the required and available dimensions.
- **remote:** Allow choosing workspace folders with ordinary paired-device access while keeping workspace removal restricted.
- **remote:** Avoided forced App Store authentication during pairing by requiring a fresh installation-bound approval assertion.
- **remote:** Canceling a phone pairing now allows a replacement QR immediately.
- **remote:** Retained committed remote sessions when runtime setup fails.
- **remote:** Fixed host-authorized phone relay revocation being blocked by an inactive Volt Pro subscription.
- **remote:** Fixed managed push relay registration failing after successful App Check verification.
- **remote:** Fixed starting a fresh conversation from daemon-backed app sessions.
- **remote:** Hosts now reconnect to the relay within seconds of a Volt Pro renewal instead of up to an hour later, and the daemon logs a subscription suspension once instead of on every retry.
- **remote:** Include the configured relay in first-time pairing tickets before managed relay enrollment completes.
- **remote:** Remote-access and Iroh protocol documentation now use the actual relay modes, `production` default, pairing-ticket fields, secret handling, and workspace availability metadata. ([#51](https://github.com/volt-hq/Volt/issues/51), [#97](https://github.com/volt-hq/Volt/issues/97))
- **remote:** Phone requests that take longer than 15 seconds, such as a slow Runs refresh, no longer lose their host connection. ([#461](https://github.com/volt-hq/Volt/issues/461))
- **remote:** Preserved empty assistant content blocks so live conversation transcripts stay synchronized.
- **remote:** Prevented refreshed review discussions from leaving duplicate open Work entries.
- **remote:** Prevented remote phone sessions from disconnecting after submitting a prompt.
- **remote:** Prevented remote payloads from exposing host-local SQLite session locators.
- **remote:** Prevented silent phone transport outages and bounded mobile reconnect recovery.
- **remote:** Stopping a conversation from a remote client now sends its queued steering and follow-up messages instead of leaving them stuck in the queue.
- **remote:** Restored phone pairing retries after computer storage is freed.
- **remote:** Streamed message deltas can no longer bypass host path redaction on Iroh remote connections.
  Delta-only `message_update` frames are now derived from sanitized accumulated text, and the host replaces the client accumulator with a fully sanitized snapshot whenever redaction rewrites text that already streamed (including tool-call arguments), so remote clients can no longer reassemble a complete redacted host path from deltas split across frames. As before, an incomplete prefix of a path may still appear in individual frames until the completing snapshot rewrites it.
- **remote:** Prevented shared conversations from emitting blank compaction rows.
- **remote:** Preserved operation elapsed time across automatic compaction, retries, and reconnects. ([#421](https://github.com/volt-hq/Volt/issues/421))
- **remote:** Preserve notification retries when the Firebase push relay cannot retrieve valid signing keys.
- **remote:** Kept Git work associations updating after replacing a session.
- **remote:** Refresh cached push relay signing keys when a notification uses a newly published key, while keeping key-service failures retryable.
- **remote:** Fixed Register current directory in /remote silently using a registered parent instead of registering the child directory. ([#418](https://github.com/volt-hq/Volt/issues/418))
- **remote:** Rejected malformed assistant tool state before publishing it to remote clients.
- **remote:** Rejected incomplete Iroh frames, preserved successful workspace unregister responses, fenced stale attaches across workspace re-registration, and retired direct and relayed conversations after unregister. ([#49](https://github.com/volt-hq/Volt/issues/49))
- **retry:** Made active runs more resilient to short transient provider outages by increasing the default automatic retry budget. ([#124](https://github.com/volt-hq/Volt/issues/124))
- **review:** Prevented incremental reviews from retaining stale duplicate findings for re-reviewed files.
- **review:** Bound published GitHub reviews to the commit that was actually reviewed.
- **review:** Kept review snapshots and searches fast, bounded, and reliable across large trees, unusual Git paths, sparse checkouts, and Windows. ([#249](https://github.com/volt-hq/Volt/issues/249))
  Snapshot collection now returns safe incomplete results for binary or oversized content. Searches read immutable Git trees directly, return bounded pages without prefetching excess blobs, preserve ignored and sparse tracked files, and handle non-UTF-8 or oversized pathnames, configured Git pathspec modes, and Windows `NUL` artifacts.
- **review:** Keep the Current PR picker aligned with the tracked repository and reject capture if the selected repository changes.
- **review:** Recheck verifier concerns before completing a review and show unresolved code locations, explanations, and next steps instead of a generic incomplete result. ([#372](https://github.com/volt-hq/Volt/issues/372))
  Reviews perform at most one follow-up discovery and independent verification cycle on the captured snapshot. Unresolved concerns remain distinct from verified findings, private PR analysis stays private, and failed follow-up checks preserve the earlier verified result. Review failures identify the failed stage and a recovery action.
- **review:** Allow requested code fixes and current-context plan execution in finding discussions, including resumed conversations. ([#341](https://github.com/volt-hq/Volt/issues/341))
  Discussion linkage no longer claims read-only permissions. Normal tool grants and Plan-mode restrictions still apply; source-owned reset and canonical finding outcomes remain separate from code editing.
- **review:** Applied Git URL rewrites only once when fetching isolated review snapshots.
- **review:** Branch review reruns now recapture their resolved base after earlier snapshots are disposed.
- **review:** Branch reviews now refresh upstream bases without losing shallow-clone history boundaries, so already-merged changes are excluded safely.
- **review:** Cancelled reviews now dismiss pending confirmation and setup promptly.
- **review:** Fixed current-PR capture in fork checkouts with differently named tracking branches and kept capture reads pinned to the resolved pull request. ([#405](https://github.com/volt-hq/Volt/issues/405))
- **review:** Fixed new-session creation in a different session directory when no review runs are transferred.
- **review:** Fixed cancelled reviews leaving subprocesses and temporary directories behind on Windows.
- **review:** Fixed current-PR reviews failing when historical PRs have unavailable head repositories alongside a unique open match.
- **review:** Fixed numbered pull request reviews selecting the upstream repository instead of the workspace fork.
- **review:** Fixed PR reviews failing on GitHub CLI versions that do not expose baseRefOid, while retaining exact commit verification. ([#443](https://github.com/volt-hq/Volt/issues/443))
- **review:** Fixed prepared PR reviews being rejected when Git global configuration supplies ignore rules or repository trust.
- **review:** Fixed pull request review publishing to use the captured repository and GitHub host instead of GitHub CLI defaults.
- **review:** Fixed pull request snapshots fetching from a different remote than the selected repository.
- **review:** Fixed review reports misrepresenting verifier provenance or usage and pull request discussion captures including drafts or falsely reporting truncation.
- **review:** Fixed uncommitted reviews for repositories containing tracked paths that differ only by case.
- **review:** Kept incremental pull request reviews scoped after code revisions when GitHub discussion is unchanged.
- **review:** Keep finding conversation status consistent with queued requests, recovery, and the selected transcript branch.
- **review:** Keep the current General conversation selected when its replacement cannot be published.
- **review:** Kept pull request review conversations grouped with the pull request they review.
- **review:** Made review startup visible, cancellable, and faster for pull requests.
- **review:** Completed reviews no longer resurface after their findings are opened or dismissed over RPC. ([#78](https://github.com/volt-hq/Volt/issues/78), [#281](https://github.com/volt-hq/Volt/issues/281))
  A declined or failed open keeps the review available. After a successful open, `get_review_result` for that workflow ID fails and the findings live in the seeded session.
- **review:** Preserved conditional Git authentication and proxy settings for isolated review fetches.
- **review:** Preserved prepared PR checkout and pinned-head enforcement across review handoffs and subsequent reruns.
- **review:** Preserved pull request review identity when display metadata is unavailable and rejected missing file statistics instead of reporting zero changes.
- **review:** Preserved repository-local Git authentication and transport settings when fetching isolated review snapshots.
- **review:** Starting a fresh review discussion no longer loses the review record needed for rerun and publish actions.
- **review:** Preserved review findings when executing approved plans with cleared context.
- **review:** Prevented captured pull request discussion text from entering durable or remote review results.
- **review:** Prevented partial clones from causing missing-object failures during remote-backed reviews.
- **review:** Resolved relative local Git remote URLs for isolated review snapshots.
- **review:** Opening review findings no longer drops them when post-replacement input recovery fails. ([#92](https://github.com/volt-hq/Volt/issues/92))
- **review:** Short branch review bases now ignore colliding tags and refresh matching remote branches.
- **review:** Show final accounting in the transcript when an interactive review fails or is cancelled.
- **review:** Show interrupted finding requests in the review conversation list until a new request is answered.
- **review:** Skipped tag-only names when auto-detecting review base branches.
- **review:** Prevented pull request reviews from failing when the base branch advances during snapshot capture.
- **review:** Prevented PR checkout preparation and validation from executing filters configured only in submodules, including nested submodules.
- **review:** Prevented PR reruns from switching repositories and fixed Work PR discovery when local and tracked branch names differ. ([#406](https://github.com/volt-hq/Volt/issues/406))
- **review:** Protected private review diagnostics with Windows ACLs and added a local warning when diagnostic retention fails.
  Review verdicts remain unchanged, and private error details stay out of public results, sessions, and exports.
- **review:** Omitted recoverable tool-attempt warnings from review reports while keeping completion blockers and material coverage limits visible.
- **review:** Kept detached review terminal events consistent with durable run status when cancellation races finalization.
- **review:** Rejected findings anchored outside the effective explicit-path or incremental review scope.
- **review:** Restored recorded token and estimated-cost subtotals when reopening an interrupted review.
- **review:** Retained private verifier assessments and challenges for diagnosing incomplete reviews in source-development runs.
- **review:** Failed remote reviews no longer retain private provider diagnostics.
- **review:** Fixed pull request snapshots failing in shallow repositories.
- **reviews:** App-started PR reviews and their discussions now use a prepared PR-head worktree instead of an unrelated checkout ([#414](https://github.com/volt-hq/Volt/issues/414)).
- **rpc:** Mid-turn attaches that land exactly on `toolcall_start` now stream tool-call arguments instead of freezing them until `toolcall_end`.
- **sdk:** Retained committed sessions when SDK session setup fails.
- **security:** Updated bundled dependencies to resolve known HTTP, URI parsing, and brace expansion vulnerabilities.
  Also updated development-only YAML, CSS, and ID-generation dependencies and deduplicated Vite's esbuild onto the existing patched version.
- **session:** Captured starting Git context for sessions branched from an existing conversation.
- **session:** Rejected JSONL imports with compaction boundaries outside their active branch.
- **session:** Prevented persisted session replacement while accepted writes are still settling.
- **session:** Fixed Windows context discovery and deep session traversal performance. ([#236](https://github.com/volt-hq/Volt/issues/236))
- **session:** Session flush and shutdown now wait for atomic SQLite transactions to settle. ([#329](https://github.com/volt-hq/Volt/pull/329))
- **sessions:** Rejected malformed or contradictory session data before mutation and reported corrupt canonical SQLite rows with one stable bounded integrity error.
- **sessions:** Made first-time SQLite session storage reliable when multiple Volt processes start together.
- **sessions:** Imported persisted and in-memory JSONL snapshots through one canonical timestamp-preserving path while retaining committed imports after runtime setup failures.
- **sessions:** Fixed Volt crashing with a bus error or reading a malformed session when another Volt process opened the same project's session store.
  This affected running several Volt sessions, the daemon, or `volt lsp audit` against one project at the same time.
- **sessions:** Generated a fresh session ID when forking a JSONL snapshot by path unless --session-id is provided.
- **sessions:** Kept healthy project sessions available when another session store cannot be read.
- **sessions:** Kept session modified times stable when live runtimes attach or detach.
- **sessions:** Preserved fuzzy relevance ranking for full-history session searches.
- **sessions:** Preserved pending client input recovery when continuing a session.
- **sessions:** Rejected imported session snapshots with dangling entry or leaf references.
- **sessions:** Rejected out-of-range message timestamps before changing session state.
- **sessions:** Retained committed sessions when new-session preparation fails.
- **sessions:** Fixed session store lock timeouts, full disks, and I/O failures being reported as rejected writes or corrupt sessions instead of busy, full, or unavailable storage.
- **sessions:** Resolved relative custom session directories before publishing reusable session references.
- **sessions:** Finalized failed CLI and remote session resources exactly once, audited late daemon cleanup failures, preserved concurrent cleanup errors, and resolved exact session IDs through isolated indexed summaries without duplicate transcript opens.
- **sessions:** Enforced SQLite client-input bounds and canonical client-input and search projections at write time, then verified retained projections on open.
- **sessions:** Continued tool-free length-limited turns after compaction while preserving strict retained-history boundaries.
- **sessions:** Pooled equivalent physical SQLite stores across parent path aliases while rejecting session-directory symlink leaves.
- **sessions:** Kept imported and cross-store-forked labels available before reopening or branching. ([#329](https://github.com/volt-hq/Volt/pull/329))
- **sessions:** Rejected malformed thinking-level and Fast mode values before importing JSONL snapshots.
- **sessions:** Report corrupt session entry sequences with a stable integrity error.
- **site:** Displayed blog social cards on the index and article pages.
- **sqlite:** Fenced stale session managers when a reconciled commit is already behind authoritative state.
- **streaming:** Retry transient provider failures during tool-call responses without restarting the task or executing incomplete calls.
  Preserve the original provider error in retry and failure messages. Malformed completed arguments, cancellation, and local resource safeguards remain non-retryable.
- **subagents:** Subagents re-prompted after reaching their turn limit now return a tool-free reply instead of aborting.
- **subagents:** Explicitly aborted subagent retries now appear as aborted in activity, registry list, and follow results.
- **subagents:** Retained committed child sessions while consuming supplied managers at invocation, finalizing partial startup and resumed handles once, and reporting every cleanup error.
- **subagents:** Parent results now agree with aborted child status, and canceled prepared subagents no longer accept work. ([#184](https://github.com/volt-hq/Volt/issues/184))
- **subagents:** Prevented subagents rejected before prompt acceptance from appearing in the inspector or daemon. ([#56](https://github.com/volt-hq/Volt/issues/56))
  A first prompt rejected before the start is published (including a daemon registration commit failure after acceptance) now also disposes the SDK subagent handle, so later handle calls fail with a clear disposed-handle error instead of hitting a rolled-back runtime.
- **subagents:** Internal aborts (tree budget crossed, run timeout) that land while a child is being cleaned up no longer discard the child's already-computed result or a parallel run's per-task failure details.
- **subagents:** Bounded subagent tool detail payloads so large parallel outputs and error messages stay under remote RPC frame limits instead of disconnecting the session.
  Details snapshots retain at most 100 task entries with one shared output-text budget and clamp per-task error messages; omitted entries are counted in the summary and full output stays reachable through child sessions and the registry. The parallel aggregate is also built incrementally under its byte limit instead of materializing one unbounded string.
- **subagents:** A `runTimeoutMs` expiry now aborts children whose start was still in flight when the timeout fired, instead of letting them run to completion on a shared delegation scope.
- **subagents:** Definition-less SDK `start()` children now join the session tree — sharing the session-wide registry, delegation ceilings, and depth accounting — instead of acting as fresh roots, and are fail-closed for nested delegation.
- **subagents:** Restored responsive TUI rendering with large delegation trees by caching rosters, collapsing long lists, bounding nested rendering, and throttling progress snapshots.
- **subagents:** Kept untrusted delegation labels and task text out of child system prompts while preserving them in registry tool results.
- **subagents:** Fixed completed subagent usage stats shrinking after compaction; final message, tool-call, token, and cost totals are now computed from lifetime session history instead of retained context. ([#24](https://github.com/volt-hq/Volt/issues/24))
- **tools:** Prevented incomplete or malformed streamed tool arguments from executing or triggering automatic retries. ([#351](https://github.com/volt-hq/Volt/issues/351))
- **tools:** Bash full-output files are fully written before their path is reported, so opening the saved output no longer shows an empty file.
- **tools:** Responses rejected for malformed tool-call JSON, such as literal tabs inside strings, now retry immediately with feedback explaining the rejection instead of ending the turn. ([#452](https://github.com/volt-hq/Volt/issues/452))
- **tools:** Rejected tool calls now name unescaped control characters such as tabs, and the next request tells the model why its call was not executed without replaying the malformed arguments. ([#452](https://github.com/volt-hq/Volt/issues/452))
- **tui:** Background job notices remain visible when provider payload hooks change or fail to verify result delivery, or when the model response fails or is aborted.
- **tui:** Distinguish generating file content and tool arguments from queued calls and active execution, and keep tools with partial output labeled as running.
- **tui:** Kept fullscreen clipboard reads and selection copies responsive while system clipboard commands run.
- **tui:** Kept terminal images intact across renderer switches and constrained side-by-side layouts.
  Cropped images now survive differential sibling updates and scrolling without displacing adjacent text.
- **tui:** Prevented contained nested scroll views from forwarding edge wheel input to the primary viewport.
- **tui:** Displayed non-PNG tool images after delayed terminal image capability detection.
- **tui:** Prevented discarded subagent rows from increasing background repaint work in long-running TUI sessions.
- **tui:** Made independently configured prompt history keybindings navigate editor history.
- **tui:** Fixed backslash+Enter prematurely submitting custom answers and option notes in structured questions.
- **tui:** Fixed Escape aborts crashing the interactive TUI. ([#105](https://github.com/volt-hq/Volt/issues/105))
- **tui:** Fixed fullscreen pointer interactions remaining active after terminal focus loss.
- **tui:** Fixed opening daemon-owned phone conversations in the TUI with their latest transcript state instead of failing with `target_in_use`.
- **tui:** Fixed the fullscreen Plan split leaving blank rows beneath the conversation composer.
- **tui:** Routed Page Up and Page Down to focused fullscreen dedicated views.
- **tui:** Fullscreen mode now exits cleanly when transcript or terminal-restore output stalls.
- **tui:** Cleared stale Kitty placements and released removed image data during scrollback-preserving viewport redraws.
- **tui:** Made TUI-started reviews visible and cancellable to attached clients throughout preparation.
- **tui:** Made TUI-started reviews visible to attached clients during preparation and confirmation.
- **tui:** Kept fullscreen search scoped to the selected plan pane while the search overlay is open.
- **tui:** Preserved complete grow-region content when fullscreen sessions restore terminal scrollback.
- **tui:** Prevented hidden overlays from being discarded when switching TUI modes.
- **tui:** Printed the conversation transcript instead of temporary views when exiting fullscreen mode.
- **tui:** Preserved the first character when starting a custom question answer on terminals using modifyOtherKeys.
- **tui:** Restored terminal state after fullscreen render crashes and preserved editor text when regular mode stops.
- **tui:** Restored focus to the visible plan or conversation pane when fullscreen search spans a responsive layout transition.
- **tui:** Clearing or resuming a conversation no longer renders from a session that has already been replaced.
- **tui:** Preserved active deep-search results and ranking while session lists load or refresh.
- **tui:** Fullscreen content now uses the correct layout on first display and after terminal resizing.
- **tui:** Kept clipped Sixel images visible after stopping and restarting the renderer.
- **tui:** Distributed stack growth and shrinkage proportionally without sibling-order bias.
- **tui:** Prevented viewport-only redraws from splitting multi-row terminal image blocks.
- **tui:** Enabled DA1-confirmed Sixel images when Windows Terminal is the default host and omits `WT_SESSION`.
- **tui:** Running Volt on Windows no longer blocks branch switches while native helpers are loaded.
- **tui:** Preserved Windows clipboard text without adding a trailing newline during right-click paste.
- **tui:** Fixed Shift+Enter inserting a newline instead of submitting input on Windows terminals that send a raw carriage return.
- **tui:** Background job notices no longer disappear when provider conversion omits their results.
- **tui:** Protect active work from accidental quits and capture diagnostics with configurable F12 or /debug. ([#353](https://github.com/volt-hq/Volt/issues/353))
- **tui:** Fixed terminal scrollback being corrupted during live transcript updates; offscreen rows keep their last painted content until re-exposed, and the bottom anchor survives terminal height shrinks. ([#30](https://github.com/volt-hq/Volt/pull/30))
- **windows:** Resolve short-name and case aliases consistently so workspace files are not incorrectly rejected as escaping symlinks. ([#343](https://github.com/volt-hq/Volt/issues/343))
- **worktrees:** Restore reclaimed managed checkouts when resuming sessions through local /resume or CLI startup, without redirecting failed restorations to another directory.
- Sessions report busy while a prompt waits in auto-retry backoff, so quit confirmation, daemon shutdown drains, RPC idle waits, and extension isIdle() no longer treat a retrying prompt as idle.

## [0.1.0] - 2026-07-13

Volt's first release: a terminal coding agent with a companion daemon that can hand a running session to your phone and back. Volt is a fork of [Pi](https://github.com/badlogic/pi-mono); this release restarts the version line under the `@hansjm10/volt-coding-agent` package identity.

### Highlights

- **Remote sessions on your phone** — Pair the Volt iOS app with your machine over an end-to-end encrypted Iroh connection (QR-code pairing, no port forwarding or accounts), attach to live conversations, steer runs from anywhere, and get push notifications and Live Activities as turns complete. Every device pairs with an explicit access preset: `coding`, `review`, `chat`, or `full`.
- **`voltd` daemon and `/remote` control center** — A background daemon owns workspaces, runtimes, and conversation leases, so sessions survive TUI restarts and move cleanly between desktop and phone. The `/remote` command manages daemon health, workspace registration, pairing, paired devices, active leases, and runtime tool policy from inside the TUI. See [Daemon](docs/daemon.md).
- **Subagent delegation** — A built-in `subagent` tool discovers user- and project-defined child agents, ships reserved `general`, `researcher`, `design-doc`, and `security-reviewer` roles, enforces bounded recursive delegation budgets, and renders live nested delegation trees in the TUI and on remote clients.
- **Native MCP support** — Trusted config loading, a built-in `mcp` gateway tool, stdio/Streamable HTTP/SSE transports, and OAuth (browser PKCE and device-code) with host-side token storage. See [MCP](docs/mcp.md).
- **LSP-backed editing** — Language servers spawn lazily per project and append diagnostics to `edit`/`write` results by default, and the `lsp` tool adds navigation, references, call hierarchy, project-wide rename, and quick fixes. See [LSP Diagnostics](docs/lsp.md).
- **`/review`** — Review uncommitted changes, branch diffs, GitHub PRs, or single commits in an isolated session, then continue from the numbered findings with clean context.
- **Built-in web search** — A `web_search` tool enabled by default across SDK, CLI/RPC, and remote sessions, with OpenAI/Codex, custom-endpoint, and Brave Search backends.
- **Settings profiles** — Workflow-specific settings and resource overlays selectable with `--profile`, `VOLT_PROFILE`, or `defaultProfile`, plus `/profile` for switching interactively.

### Breaking Changes

- Volt now ships as `@hansjm10/volt-coding-agent` with the release line restarted at 0.1.0; npm beta installs use the `beta` dist-tag.
- Paired remote devices and pending pairing tickets require a versioned per-device access grant; pairings created before this release fail closed and must re-pair with `volt remote pair --access coding|review|chat|full`.

### Also in this release

- Standalone releases are Node.js Single Executable Applications for six OS/architecture targets, with checksum-verified installers, pinned license manifests, and a reviewed exact-commit release pipeline.
- Live model catalog updates, mid-turn reconnect state (`get_state` active tools), remote model/thinking-level switching, and remote-safe transcript projection for paired clients.
- Proactive mid-run compaction, an `agent_settled` idle-boundary event, and bounded summarization input for long conversations.
- Pi extension compatibility: `volt install` reads `pi` manifests when no `volt` manifest is present and aliases Pi core imports to Volt modules at load time.
- A redesigned interactive shell: responsive startup lockup, electric purple themes, Bash syntax highlighting, tool duration suffixes, focus-aware turn-done alerts, and `/clear` replacing `/new`.
- Extensive hardening across daemon lifecycle and Windows support, Iroh pairing and connection admission, push delivery, MCP and OAuth handling, local persistence, and release integrity. The full engineering log for this release (~180 entries) is preserved in this file's git history.
