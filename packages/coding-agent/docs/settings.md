# Settings

Volt uses JSON settings files with project settings overriding global settings.

| Location | Scope |
|----------|-------|
| `~/.volt/agent/settings.json` | Global (all projects) |
| `.volt/settings.json` | Project (current directory) |

Edit directly or use `/settings` for common options.

## Who reads a setting

Settings belong to the side that reads them. The host (the process that runs the conversation: for interactive Volt, the conversation's worker in the [background daemon](daemon.md#conversation-workers)) reads most of them; the interactive TUI, a client of its host, reads its display settings itself.

- **Host settings change through the host, and apply to the running conversation at once.** `/settings` and protocol clients change them with intents: `personality`, `transport`, `reviewModel`, `reviewVerifierModel`, `promptCache` keepalive, `images.autoResize`, `images.blockImages`, `httpIdleTimeoutMs`, `enableInstallTelemetry`, and `warnings` (`set_settings`); `steeringMode` and `followUpMode`; auto-compaction and its per-model threshold; the thinking level; the model cycle (`enabledModels`, through `/scoped-models`); the default model and thinking level; the settings profile (`/profile`, which reloads the conversation's resources and extensions and applies the profile's model scope and default model); and extension settings and enablement. They save where the host keeps them: globally, or in the active profile for the keys a profile holds (extension settings in the scope the client names). Other conversations in daemon workers reload their settings when the settings file changes (each watches the global and project `settings.json`); conversations of other hosts take the change when they reload. Extension settings reach every open conversation at once. See [Intents](rpc.md#intents).
- **Display settings belong to the TUI**, which writes them itself and applies them at once: `theme`, `hideThinkingBlock`, `terminal.showImages`, `terminal.imageWidthCells`, `terminal.clearOnShrink`, `terminal.scrollbackReplayLines`, `terminal.showTerminalProgress`, `terminal.programStatus`, `terminal.reportWorkingDirectory`, `terminal.turnDoneAlert`, `editorPaddingX`, `autocompleteMaxVisible`, `showHardwareCursor`, `quietStartup`, `collapseChangelog`, `doubleEscapeAction`, `treeFilterMode`, `branchSummary.skipPrompt`, `markdown.codeBlockIndent`, `tuiMode`, `fullscreenExitOutput`, `fullscreenScrollbar`, `collapseFinishedTurns`, `enableSkillCommands`, `reviewEngine`, `reviewTools`, `reviewSetup`, and `defaultProjectTrust`. The TUI reads them where the conversation it shows runs: global settings, the active profile, and, for a trusted project, the project's `.volt/settings.json`. It reads them again when it moves to a conversation in another folder, another project trust, or another profile. `warnings.contextTokens` is a host setting the TUI's footer reads from the host.
- **Credentials** are never settings: `/login` and `/logout` change them through the host. Every daemon worker watches `auth.json` and `models.json`, so a login in one conversation reaches the others.
- **Packages** (`/store`) are installed by the TUI into the settings files, then load when the conversation reloads.

An edit to the global or project `settings.json` reloads the settings of the conversations daemon workers host. The TUI's display settings, and other hosts' settings, follow edits to the files after `/reload`, which reloads the host's settings and the TUI's, or on the next start.

If Volt cannot read a `settings.json`, it shows the reason and the file's path at startup and after `/reload`. A fresh start ignores the unreadable file, so global settings still apply if the trusted project's file is broken. On `/reload`, Volt keeps the previous values for the unreadable scope. `volt -p`, `--mode json`, and `--mode rpc` print the error on stderr at startup.

The daemon cannot start while the global file is unreadable. If no daemon is running, interactive `volt` exits with the reason and the path.

## Project Trust

Volt asks before trusting a project folder that contains project-local settings, MCP server config, resources, or project `.agents/skills` and has no saved decision for the folder or a parent folder in `~/.volt/agent/trust.json`. Trusting a project allows volt to load `.volt/settings.json`, `.mcp.json`/`.volt/mcp.json`, and `.volt` resources, install missing project packages, and execute project extensions.

In interactive Volt, the conversation's worker in the [background daemon](daemon.md#project-trust) decides when it opens a conversation in such a project, at startup or when you move to a conversation in another project: user/global and `-e` extensions' `project_trust` handlers first, then the saved decision, then `defaultProjectTrust`, whose `ask` shows the trust prompt in the TUI that opened the conversation. Closing the prompt without an answer runs that conversation untrusted and saves nothing. `--approve`/`-a` and `--no-approve`/`-na` decide the startup project's trust without asking.

Non-interactive modes (`-p`, `--mode json`, and `--mode rpc`) do not show a trust prompt. Without an applicable saved trust decision, they use `defaultProjectTrust` from global settings: `ask` (default) and `never` ignore those project resources, while `always` trusts them. Pass `--approve`/`-a` or `--no-approve`/`-na` to override project trust for one run.

If no extension or saved decision applies, `defaultProjectTrust` controls the fallback behavior. Set it to `"ask"`, `"always"`, or `"never"` in `~/.volt/agent/settings.json`, or change it with `/settings`.

`volt config` and package commands use the same project trust flow, except `volt update` never prompts. Pass `--approve` to trust project-local settings for one command or `--no-approve` to ignore them.

Use `/trust` in interactive mode to save a project trust decision for future sessions, including trust for the immediate parent folder. It writes `~/.volt/agent/trust.json` only: the current conversation keeps its trust, and so does a conversation still open in its worker when you attach to it again. Conversations opened after you restart volt read the saved decision.

MCP server configuration is not stored in `settings.json`; use `~/.volt/agent/mcp.json` for user-local servers, shared `~/.config/mcp/mcp.json`, trusted project `.mcp.json`, or trusted project `.volt/mcp.json`. OAuth tokens for MCP HTTP/SSE servers are stored separately in `~/.volt/agent/mcp-auth.json`. See [MCP](mcp.md).

## Profiles

Profiles are named settings overlays for switching workflows. Select one at startup with `--profile <name>`, set `VOLT_PROFILE`, or set `defaultProfile` in settings. In interactive mode, use `/profile` to show the active profile, switch to another profile, or create an empty global profile and switch to it. When interactive mode exits, Volt remembers the active profile by saving it as `defaultProfile`. Profiles can override normal settings such as packages, extensions, skills, prompts, themes, model defaults, model cycling, thinking level, and UI preferences.

Global and project profiles follow the normal settings precedence and trust model: global settings load first, the selected global profile overlays them, trusted project settings overlay that, and the selected trusted project profile overlays last. Without project trust, project profiles are ignored. Switching profiles with `/profile` reloads the current session's settings-backed resources so profile resource changes apply without restarting.

```json
{
  "defaultProfile": "development",
  "profiles": {
    "development": {
      "packages": ["npm:@me/dev-tools"],
      "extensionPaths": ["./extensions/dev.ts"],
      "enabledModels": ["anthropic/*", "openai/*"]
    },
    "work": {
      "packages": ["npm:@corp/work-tools"],
      "defaultProvider": "github-copilot",
      "enabledModels": ["github-copilot/*"]
    }
  }
}
```

Profiles do not isolate auth or sessions yet. `sessionDir` and reserved profile `storage` settings are ignored for now so future auth/session profile support can be added without changing the profile shape.

## All Settings

### Profiles

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `defaultProfile` | string | - | Profile to apply when `--profile` and `VOLT_PROFILE` are not set; updated to the active profile when interactive mode exits |
| `profiles` | object | `{}` | Named settings overlays keyed by profile name |

### Agent Behavior

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `personality` | string | `"default"` | Communication style for Volt's built-in system prompt: `"default"` for a collaborative, adaptive voice, `"pragmatic"` for direct recommendations focused on simple, maintainable solutions, or `"simplified-technical"` for ASD-STE100-inspired Simplified Technical English in user-facing prose. Ignored when a custom `SYSTEM.md` replaces the built-in prompt |

In interactive mode, run `/settings` and change **Personality**. The selection applies to the next turn.

The `"simplified-technical"` personality keeps source code, identifiers, commands, configuration, quoted text, and repository artifacts in their normal technical form. It follows project conventions for code comments and documentation unless the user requests Simplified Technical English. It is a writing aid and does not certify full ASD-STE100 compliance.

```json
{
  "personality": "simplified-technical"
}
```

### Model & Thinking

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `defaultProvider` | string | - | Default provider (e.g., `"anthropic"`, `"openai"`) |
| `defaultModel` | string | - | Default model ID |
| `defaultThinkingLevel` | string | - | `"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` |
| `defaultFastMode` | boolean | `false` | Start new sessions with priority processing on supported models. May cost more. `/fast` saves this in global settings or the active global profile. Volt ignores `defaultFastMode` in project settings, but a trusted project's `defaultProfile` can select a global profile with Fast enabled. |
| `reviewModel` | string | - | Discovery model for `/review`; falls back to the session model. **Review model** in `/settings` › Review sets it |
| `reviewVerifierModel` | string | - | Independent verifier model for `/review`; falls back to `reviewModel`. **Verifier model** in `/settings` › Review sets it |
| `reviewTools` | string[] | `[]` | Optional auxiliary review tools, for every review engine; immutable snapshot tools are always enabled. **Auxiliary tools** in `/settings` › Review sets it, and `/review tools` opens that checklist |
| `reviewSetup` | object | - | `{ "command": "...", "timeoutMs": 600000 }`: a shell command run in each disposable checkout a review's `reviewTools` run in, such as installing dependencies; applies only with `reviewTools`. `timeoutMs` defaults to ten minutes, at most an hour. **Checkout setup** in `/settings` › Review sets `command` and keeps `timeoutMs` |
| `reviewEngine` | string | `"standard"` | The engine `/review` runs on without `--engine`: `standard`, or an extension's engine by name (`swarm`). `--engine standard` overrides it for one review. **Default engine** in `/settings` › Review sets it |
| `reviewLastOptions` | object | - | Written by the Review screen (`/review`): by engine id (`standard` for the built-in review), the options it last started a review with where they differed from their defaults (effort, optional findings, scope mode, and the engine's own options). The screen's options form opens with them |
| `hideThinkingBlock` | boolean | `false` | Hide thinking blocks in output |
| `thinkingBudgets` | object | - | Custom token budgets per thinking level |

#### thinkingBudgets

```json
{
  "thinkingBudgets": {
    "minimal": 1024,
    "low": 4096,
    "medium": 10240,
    "high": 32768
  }
}
```

### UI & Display

On first launch or after an update, interactive Volt asks only about setup choices you haven't already made or skipped. A theme or TUI mode saved globally or in your active profile counts as an answer. For example, if you've picked a theme but never set a mode, Volt asks only about the mode. **Fullscreen (Recommended)** keeps the editor visible while you scroll. **Regular** uses your terminal's scrollback.

Press Escape to skip the current setup without changing your preferences. Volt remembers completed or skipped questions in `setupQuestionsAsked` in `~/.volt/agent/settings.json`, across profiles. New questions can still appear after an update. You can change your choices in `/settings`.

Passing `--tui-mode` defers the mode question without saving the override. Setup doesn't run with a custom `VOLT_CODING_AGENT_DIR`.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `theme` | string | `"dark"` | Theme name (`"dark"`, `"light"`, or custom) |
| `quietStartup` | boolean | `false` | Hide startup header |
| `defaultProjectTrust` | string | `"ask"` | Fallback project trust behavior: `"ask"`, `"always"`, or `"never"`. Global setting only |
| `collapseChangelog` | boolean | `false` | Show condensed changelog after updates |
| `enableInstallTelemetry` | boolean | `true` | Send an anonymous install/update version ping after first install or changelog-detected updates. This does not control update checks |
| `enableAnalytics` | boolean | `false` | Opt-in analytics data sharing. First-time setup asks about analytics only with `VOLT_EXPERIMENTAL=1` |
| `trackingId` | string | - | Analytics tracking identifier, generated when `enableAnalytics` is turned on |
| `doubleEscapeAction` | string | `"tree"` | Action for double-escape: `"tree"`, `"fork"`, or `"none"` |
| `treeFilterMode` | string | `"default"` | Default filter for `/tree`: `"default"`, `"no-tools"`, `"user-only"`, `"labeled-only"`, `"all"` |
| `editorPaddingX` | number | `0` | Horizontal padding for input editor (0-3) |
| `autocompleteMaxVisible` | number | `5` | Max visible items in autocomplete dropdown (3-20) |
| `showHardwareCursor` | boolean | `false` | Show the terminal cursor while TUI positions it for IME support |
| `tuiMode` | string | `"fullscreen"` | Interactive TUI mode: `"fullscreen"` uses an application-owned alternate-screen viewport; `"regular"` uses terminal-owned native scrollback. Changes from `/settings` apply immediately; `--tui-mode` overrides this setting only for the current run |
| `fullscreenExitOutput` | string | `"transcript"` | Fullscreen shutdown output: `"transcript"` prints the final transcript before the normal resume hint, while `"resume-hint"` restores the previous screen without printing the transcript. Has no effect in regular mode |
| `fullscreenScrollbar` | string | `"auto"` | Fullscreen transcript scrollbar: `"auto"` shows it temporarily while scrolling, `"always"` reserves the rightmost column and keeps it visible, and `"hidden"` hides it. Has no effect in regular mode |
| `collapseFinishedTurns` | boolean | `true` | In fullscreen mode and the `/transcript` viewer, fold a finished turn's tool calls, thinking, and intermediate assistant text into one summary row (duration, tool call count, failed calls) between the prompt and the reply. Running, aborted, and failed turns stay expanded (an error the run retried past does not end its turn); `app.turns.expand` (`alt+o`) expands every folded turn. Has no effect on regular mode's transcript |

### Telemetry and update checks

`enableInstallTelemetry` controls install/update telemetry and provider attribution headers. Hosted install/update pings are disabled unless `VOLT_REPORT_INSTALL_URL` is set. Hosted version checks are disabled unless `VOLT_LATEST_VERSION_URL` is set.

Set `VOLT_SKIP_VERSION_CHECK=1` to disable the Volt version update check. Use `--offline` or `VOLT_OFFLINE=1` to disable all startup network operations described here, including update checks, package update checks, and install/update telemetry.

### Network

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `httpProxy` | string | - | HTTP proxy URL applied as `HTTP_PROXY` and `HTTPS_PROXY`. Global setting only. |

```json
{
  "httpProxy": "http://127.0.0.1:7890"
}
```

### Warnings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `warnings.anthropicExtraUsage` | boolean | `true` | Show a warning when Anthropic subscription auth may use paid extra usage |
| `warnings.contextTokens` | number | `350000` | Turn footer context usage to the warning color at this absolute token count, in addition to percentage-based warnings. Set to `0` to disable the absolute threshold |

Both options are available under **Warnings** in `/settings`.

```json
{
  "warnings": {
    "anthropicExtraUsage": false,
    "contextTokens": 350000
  }
}
```

### Prompt Cache

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `promptCache.retention` | `"short"` \| `"long"` | `"short"` | `"long"` asks for the provider's extended cache lifetime on models that offer one (Anthropic: 1 hour, OpenAI: 24 hours); other models keep their default lifetime. The footer's cache countdown follows it. A change applies to conversations that start afterwards, and to open ones after `/reload`; a request already sent keeps the lifetime it asked for. Any other value, including one in a profile, is reported when settings load and ignored |
| `promptCache.keepAlive` | boolean | `true` | Refresh the prompt cache shortly before it expires, so the next request reuses it instead of resending the conversation uncached |
| `promptCache.keepAliveIdleMinutes` | number | `15` | How long to keep refreshing after work finishes. `0` refreshes only while work runs: a turn, compaction, background job, `!` command, or extension command (including one waiting for your input) |

Keepalive applies only to models whose provider documents a cache lifetime that renews on each hit and supports a refresh that generates no output. Today that is Anthropic's Messages API with adaptive thinking or thinking off (for example Claude Opus 5.5 with its 5-minute cache). Claude 4.5 and earlier models with thinking on use a thinking budget, which cannot be refreshed; keepalive stays off for those requests, and changing the thinking level ends keepalive until the next request. A refresh replays the previous request with `max_tokens: 0`, about a minute before expiry. It bills as a cache read (for example $0.20 per million tokens on Opus 5.5), usually a small fraction of resending the whole conversation. On a Claude subscription, refreshes count toward plan usage at the same reduced rate as other cache reads.

After each real request, Volt sends at most as many refreshes as cost less together than the cache miss they prevent, even when work keeps running (for example a long background job). On Opus 5.5 that is 24 refreshes, about 96 minutes, on the 5-minute cache. Models without cache prices are never refreshed. A refresh whose timer fires late, for example after the computer sleeps, is skipped instead of being sent so close to expiry that it could pay for a full cache write.

Refresh costs appear in the footer totals and session stats. While the idle window runs, the footer shows `cache warm 12m`. When it ends, the footer counts down to expiry and, if `terminal.turnDoneAlert` is on, Volt sends the same bell or notification as a finished turn while the terminal is unfocused.

Volt warns when the prompt cache stops growing with the conversation: at least 5 requests in a row had a larger context than the one before but read no more tokens from the cache, and together they sent at least 50,000 tokens uncached. The warning appears once per streak, and the audit log gets one `flatline` record. A compaction, a model or branch change, or reopening the conversation starts over. Models whose provider has reported no cache read since the conversation was opened never warn.

Volt records metadata-only prompt-cache audit logs (request token counts and gaps, refresh outcomes and costs, keepalive stops, flatlines; never prompt or response content) as JSONL batches in `~/.volt/agent/prompt-cache-audit/`, keeping the newest 200 files up to 50 MB. Set `VOLT_PROMPT_CACHE_AUDIT=0` to turn them off.

```json
{
  "promptCache": {
    "retention": "long",
    "keepAlive": true,
    "keepAliveIdleMinutes": 15
  }
}
```

### Compaction

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `compaction.enabled` | boolean | `true` | Enable auto-compaction |
| `compaction.reserveTokens` | number | `16384` | Tokens a compacted context leaves free for the next response. Automatic compaction triggers this far below the context window plus the room the compaction request itself needs (see [When It Triggers](compaction.md#when-it-triggers)) |
| `compaction.keepRecentTokens` | number | `20000` | Recent tokens to keep (not summarized); small context windows keep less so the compacted context lands below the trigger |
| `compaction.modelThresholds` | object | `{}` | Absolute auto-compaction token counts keyed by exact `provider/model-id`. Omitted entries or `0` use the normal context-limit trigger |

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  }
}
```

Under **Agent** in `/settings`, **Compact at** configures the currently selected provider/model. Choose `350k` to compact at 350,000 tokens, or `default` to restore the context-limit trigger. **Auto-compact** must be enabled. The model reference is shown in the description; switch models to configure another one. Changes are saved to global settings (or the active global profile), with trusted project settings taking precedence as usual.

A paired phone can configure these same preferences through native Context actions: **Auto-compaction** and **Compact at**. They save on the connected host globally, or in its active global profile—not in phone storage or just the current session. **Compact at** targets the exact provider/model shown when the control opens. Switching the host model or profile before saving rejects the stale edit; refresh the controls and try again. The host retains the threshold when auto-compaction is off.

Phone controls show effective values but disable edits when trusted project settings, the active trusted project profile, or a runtime override controls that setting. Edit that override on the host instead; saving a shadowed global preference would have no effect. Controls are also unavailable during an agent operation or compaction, or without a selected model. Saves wait for host persistence and report write errors. Phones change these settings with the `set_auto_compaction` and `set_compaction_threshold` intents; see [Intents](rpc.md#intents).

For an arbitrary count, use the phone's token-count control or edit `settings.json`:

```json
{
  "compaction": {
    "enabled": true,
    "modelThresholds": {
      "openai/gpt-6-astra": 350000
    }
  }
}
```

Use the exact provider/model reference from `/model`; `openai` and `openai-codex` are separate entries. Counts must be positive safe integers; invalid entries are ignored. `0` explicitly restores the default, including over an inherited profile setting. These thresholds do not change the model's real context window, response reserve, recent-message budget, or `warnings.contextTokens`.

Compaction runs at the next safe turn boundary when usage reaches the configured count (including estimated trailing tool results), or earlier if the normal context-limit trigger fires. A single response or tool batch can overshoot the count; it is not a hard input cap. Keep thresholds comfortably above the retained context size: an automatic compaction whose result would still reach the threshold fails with the original context kept, and its error names the threshold to raise. See [Compaction](compaction.md) for behavior and tradeoffs. Restart or `/reload` after editing JSON; `/settings` changes apply to subsequent checks immediately.

### Branch Summary

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `branchSummary.reserveTokens` | number | `16384` | Tokens reserved for branch summarization |
| `branchSummary.skipPrompt` | boolean | `false` | Skip "Summarize branch?" prompt on `/tree` navigation (defaults to no summary) |

### Retry

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `retry.enabled` | boolean | `true` | Enable automatic agent-level retry on transient errors, rejected tool calls, whitespace stalls in tool arguments, and empty replies after tool results |
| `retry.maxRetries` | number | `6` | Maximum agent-level retry attempts for failures in a row; a successful response starts the count again |
| `retry.baseDelayMs` | number | `2000` | Base delay for agent-level exponential backoff (2s, 4s, 8s, 16s, 32s, 64s by default) |
| `retry.provider.timeoutMs` | number | SDK default | Provider/SDK request timeout in milliseconds |
| `retry.provider.maxRetries` | number | Not set | Provider-level retries before streaming. No ordinary retries by default; see the Codex exception below |
| `retry.provider.maxRetryDelayMs` | number | `60000` | Max provider-level retry delay; a longer server-requested delay fails immediately (60s) |

With the defaults, agent-level retries wait for up to 126 seconds in total across the six attempts of one series of failures. A successful response ends the series: the next failure starts at the first attempt and the base delay again, however long the run. In interactive mode, press the configured interrupt key (Escape by default) during the retry countdown to stop retrying.

When a response is rejected because its tool-call arguments are not complete, valid JSON (for example, an unclosed string or object), none of its tools run. Volt retries immediately, without backoff, and tells the model why the call was rejected. These retries count toward `retry.maxRetries`. Raw tabs and line breaks inside strings do not cause a rejection on their own: Volt escapes them and runs the call.

If a model stalls on [whitespace in tool arguments](#tool-argument-generation), Volt discards the response without running any of its tools. With retries enabled and an attempt left under `retry.maxRetries`, Volt immediately asks the model to regenerate only the calls still needed, using compact JSON. This counts as one retry. Volt sends that instruction only on the retry, not in saved history. A second whitespace stall ends the turn, even if a tool call succeeded in between.

When a model ends its turn with no content right after a tool result, Volt treats the response as a failed request. It retries immediately, without backoff, and tells the model that its reply was empty. These retries count toward `retry.maxRetries`; if every attempt comes back empty, the turn ends with an error instead of an empty reply.

When a provider requests a retry delay longer than `retry.provider.maxRetryDelayMs` (e.g., Google's "quota will reset after 5h"), the request fails immediately with an informative error instead of waiting silently. Set to `0` to disable the cap.

Ordinary provider-level retries cover rate-limit, overload, server, network, and timeout failures, never quota or billing limits or a response that has started streaming. They wait the server-requested delay, or 1s doubling per attempt. Leave `retry.provider.maxRetries` unset unless you need these retries; agent-level retries already cover transient failures with visible progress.

If Codex rejects a request before streaming because its WebSocket reached the 60-minute connection limit, Volt can resend the full conversation once on a new connection without waiting. Omitting `retry.provider.maxRetries` allows this immediate recovery. Setting it to `0` disables recovery; a positive value counts it as one retry.

```json
{
  "retry": {
    "enabled": true,
    "maxRetries": 6,
    "baseDelayMs": 2000,
    "provider": {
      "timeoutMs": 3600000,
      "maxRetries": 0,
      "maxRetryDelayMs": 60000
    }
  }
}
```

### Tool Argument Generation

Tool argument preparation has independent byte limits and an idle timeout. By default, long tool calls can continue while argument bytes arrive. These limits apply before a tool can execute; they do not change tool execution timeouts or the HTTP idle timeout.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `toolArgumentLimits.maxBytes` | integer | `1048576` (1 MiB) | Maximum UTF-8 JSON bytes for one tool call |
| `toolArgumentLimits.maxTotalBytes` | integer | `8388608` (8 MiB) | Maximum aggregate argument bytes across one provider response |
| `toolArgumentLimits.maxIdleMs` | integer | `300000` (5 minutes) | Maximum time without new argument bytes for each tool call |
| `toolArgumentLimits.maxDurationMs` | integer | Disabled | Optional maximum elapsed preparation time for each tool call, including time with continuing deltas |

Nonempty argument deltas reset that call's idle timeout. For providers that send replacement argument objects or strings, growth in argument bytes resets it. Empty deltas, unchanged replacements, and activity on other calls do not reset it. Arguments must still be a complete, valid JSON object before execution.

Values must be positive safe integers; `maxIdleMs` and `maxDurationMs` must also be at most `2147483647`. Omitted fields use the defaults; omit `maxDurationMs` to leave total preparation time uncapped. If you previously configured `maxDurationMs` to accommodate long documents, remove it to use only the idle timeout. If a limit above is exceeded, Volt cancels the provider stream and executes no tools from that response. These failures do not automatically retry; explicitly continue after reviewing the failure or adjusting the limit.

Volt also stops a call after more than 2,048 consecutive whitespace bytes (spaces, tabs, carriage returns or line feeds) outside strings in raw JSON arguments. This fixed limit catches a model that keeps sending whitespace without finishing the call. Whitespace inside strings, such as indentation in a script, does not count toward it. Only this limit allows [one immediate retry per turn](#retry).

```json
{
  "toolArgumentLimits": {
    "maxBytes": 2097152,
    "maxTotalBytes": 8388608,
    "maxIdleMs": 300000
  }
}
```

Add `"maxDurationMs": 1800000` to opt into a 30-minute total preparation cap per call, in addition to the idle timeout. SDK callers can pass `toolArgumentLimits` to `createAgentSession`; supplied fields override matching settings fields. Direct `stream`/`streamSimple` callers and the `Conversation` kernel's stream options (`ConversationStreamOptions` in `@hansjm10/volt-agent-core`) accept the same object as `toolArgumentLimits`.

### Message Delivery

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `steeringMode` | string | `"one-at-a-time"` | How steering messages are sent: `"all"` or `"one-at-a-time"` |
| `followUpMode` | string | `"one-at-a-time"` | How follow-up messages are sent: `"all"` or `"one-at-a-time"` |
| `transport` | string | `"auto"` | Preferred transport for providers that support multiple transports: `"sse"`, `"websocket"`, `"websocket-cached"`, or `"auto"` |
| `httpIdleTimeoutMs` | number | `300000` | HTTP header/body idle timeout in milliseconds, also used by providers with explicit stream idle timeouts. Set to `0` to disable. |
| `websocketConnectTimeoutMs` | number | `15000` | WebSocket connect/open handshake timeout in milliseconds for providers that support WebSocket transports. Set to `0` to disable. |

### Terminal & Images

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `terminal.showImages` | boolean | `true` | Show images in terminal (if supported) |
| `terminal.imageWidthCells` | number | `60` | Preferred inline image width in terminal cells |
| `terminal.clearOnShrink` | boolean | `false` | Clear empty rows when content shrinks (can cause flicker) |
| `terminal.scrollbackReplayLines` | number | `3000` | In regular mode, the most transcript lines Volt writes to terminal scrollback at once: when it shows a conversation (at startup or `/resume`), and when it rewrites scrollback after a resize, a theme change, display settings that changed when Volt read them again, `/redraw`, or another conversation. Older messages show only in `/transcript` and fullscreen mode, and a line above the written rows says so |
| `terminal.showTerminalProgress` | boolean | `false` | Show Volt's state as OSC 9;4 progress in the tab bar or taskbar of terminals that support it, such as Ghostty, Windows Terminal, WezTerm, and Konsole: indeterminate while a turn or compaction runs or a [goal](usage.md#goals) is active, also between its turns, paused while Volt waits on you (an approval, question, trust prompt, workspace registration, or sign-in), and error after a failed turn until the next turn or compaction starts or Volt shows another conversation. A finished or interrupted turn clears it, and so does every exit. Volt rewrites the state every second because Ghostty drops one it has not heard about for about 15 seconds; each rewrite restarts Windows Terminal's indeterminate animation |
| `terminal.programStatus` | boolean | `true` | Report Volt's state to terminals that support the [Program Status Protocol (OSC 7501)](https://control-codes.page/proposals/osc-7501/), such as kitty, Rex, and herdr-core: `idle`, `working` (a turn or compaction runs, a [goal](usage.md#goals) is active, also between its turns, or any work runs: a review, background job, subagent, approved host action, or extension work), `blocked` while Volt waits on you (`permission` for an approval, confirmation, trust prompt, or workspace registration; `question` for a choice or typed answer; `auth` for a sign-in), `done` or `error` when a turn, a goal, or any of that work ends, and a clear when Volt quits. An interrupted turn, cancelled work, or a goal you stopped reports `idle`; work that fails or is interrupted (its runtime ended without resuming it) reports `error`. Volt sends it without asking the terminal; terminals that do not implement the protocol ignore it |
| `terminal.reportWorkingDirectory` | boolean | `true` | Report the shown conversation's directory to the terminal, so a new tab or split opens there: OSC 7 (a `file://` URL naming this host, read by most terminals, and kept by tmux as the pane's `pane_path`), and on Windows also OSC 9;9 in Windows Terminal and ConEmu. Volt reports it once a conversation shows and again when it moves to one in another directory (`/resume`, a worktree), and reports its own process directory again when it quits or suspends, so the shell's directory applies afterwards. Terminals that do not implement it ignore it |
| `terminal.turnDoneAlert` | string | `"off"` | Alert when Volt finishes a response: `"off"`, `"bell"`, or `"notify"`. A [goal](usage.md#goals) alerts once, when it is complete or incomplete, and not after each of its turns. `"bell"` writes the terminal BEL sequence, which most terminals and tmux handle as an audible/visual alert according to terminal settings. `"notify"` posts a desktop notification on terminals that support one (kitty via OSC 99; WezTerm, Ghostty, foot, and urxvt via OSC 777; iTerm2 and ConEmu via OSC 9) and falls back to the BEL sequence everywhere else (Windows Terminal, Apple Terminal, VS Code, tmux/screen, unknown terminals). On terminals that support focus reporting (DECSET 1004), the alert is suppressed while the terminal window is focused; terminals without focus reporting always alert. With `terminal.programStatus` on, a terminal that supports OSC 7501 may already show that the turn is done, so the alert can repeat it |
| `images.autoResize` | boolean | `true` | Resize images to 2000x2000 max |
| `images.blockImages` | boolean | `false` | Block all images from being sent to LLM |

### Shell

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `shellPath` | string | - | Custom shell path (e.g., for Cygwin on Windows) |
| `shellCommandPrefix` | string | - | Prefix for every bash command (e.g., `"shopt -s expand_aliases"`) |
| `requireBashDescription` | boolean | `true` | Every `bash` call must give a short `description`, which titles its card in the TUI and on paired devices. A call without one is rejected before it runs, with an error that tells the model. Set `false` to let the model leave out the description when the command says what it does. Applies to conversations started, resumed, or reloaded (`/reload`) after the change |
| `npmCommand` | string[] | - | Command argv used for npm package lookup/install operations (e.g., `["mise", "exec", "node@20", "--", "npm"]`) |

```json
{
  "npmCommand": ["mise", "exec", "node@20", "--", "npm"]
}
```

`npmCommand` is used for all npm package-manager operations, including installs, uninstalls, and dependency installs inside git packages. User-scoped npm packages install under `~/.volt/agent/npm/`; project-scoped npm packages install under `.volt/npm/`. Use argv-style entries exactly as the process should be launched. When `npmCommand` is configured, git package dependency installs use plain `install` to avoid npm-specific flags in wrappers or alternate package managers.

### Sessions

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `sessionDir` | string | - | Directory containing the authoritative `sessions.sqlite` store. Accepts absolute or relative paths, plus `~`. |

```json
{ "sessionDir": ".volt/sessions" }
```

When multiple sources specify a session directory, precedence is `--session-dir`, `VOLT_CODING_AGENT_SESSION_DIR`, then `sessionDir` in settings.json. Project `sessionDir` applies only after project trust: startup reads user/global settings only, and in-process `--resume`, `--continue`, `--session`, `--fork`, and `--session-id` use a trusted project's store. An untrusted project's store is neither read nor written. Interactive sessions follow the same rule: their worker decides the project's trust before it creates or looks up a session.

The development launchers use `dev/sessions` under the agent directory unless you pass `--session-dir`. They ignore `VOLT_CODING_AGENT_SESSION_DIR` and `sessionDir`.

### Scratch Directories

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `scratch.root` | string | system temp directory | Absolute directory (or `~/...`) that holds the per-session scratch directories, for example a Dev Drive |
| `scratch.retentionDays` | number | `30` | Days an unused scratch directory is kept before the daemon removes it; `0` keeps them |

```json
{ "scratch": { "root": "D:/volt-scratch", "retentionDays": 14 } }
```

Each session gets a scratch directory, `<root>/volt/<name>/` (`volt-<uid>` on macOS and Linux), where `<name>` is a 16-digit hexadecimal hash of the session ID and, for saved sessions, the store ID. Sessions with the same ID in different stores have separate files. It holds `scratch/` for the model's temporary files and `output/` for tool output too long for its result. A subagent's directory sits inside its parent's. The `bash` tool sets `TMPDIR`, `TMP`, `TEMP`, and `VOLT_SCRATCH_DIR` to `scratch/`, so `mktemp`, Node, Python, and PowerShell create their temporary files there, and the system prompt names the directory. On macOS and Linux, when `scratch/` is longer than 64 bytes (as with the default macOS temp directory, or a long `scratch.root`), `TMPDIR`, `TMP`, and `TEMP` keep the system temp directory, so Unix sockets that programs create there stay within the socket path limit; `VOLT_SCRATCH_DIR` is still set. It also sets `VOLT_SYSTEM_TEMP_DIR` to the system temp directory, so a Volt process a command starts keeps its scratch directories under the same root, and a daemon it starts gets the system temp directory back. Commands you run with `!` are unchanged.

In Plan mode, `write` and `edit` may create and change files only inside the session's own `scratch/`: not its `output/`, a subagent's or parent's directory, or another session's. A target reached through a symbolic link or junction, or a file with another hard link, is refused. Volt checks the target when it authorizes the call and again when the write runs.

Deleting a session deletes its scratch directory; a session that is not saved (`--no-session`) deletes its directory when it closes. The daemon removes directories no open session uses once they have gone unused for `scratch.retentionDays`, at startup and every six hours; it never removes an open session's directory. A resumed session whose directory was removed gets a new empty one.

Both settings are read from global settings only, so every session and the daemon agree on where the directories are.

### Model Cycling

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `enabledModels` | string[] | - | Model patterns for Ctrl+P cycling (same format as `--models` CLI flag) |

```json
{
  "enabledModels": ["claude-*", "gpt-4o", "gemini-2*"]
}
```

### Markdown

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `markdown.codeBlockIndent` | string | `"  "` | Indentation for code blocks |

### LSP Diagnostics

See [LSP Diagnostics](lsp.md) for the full reference, including built-in server defaults.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `lsp.enabled` | boolean | `true` | Run language servers and append diagnostics to `edit`/`write` results; set `false` to disable (`--lsp` force-enables per run) |
| `lsp.servers` | object | built-ins | Server definitions keyed by name, merged over the built-in defaults. Command paths and root discovery are confined to the canonical project workspace |
| `lsp.settleMs` | number | `1500` | How long to wait for published diagnostics after a change |
| `lsp.firstSettleMs` | number | `10000` | Wait window for the first diagnostics from a freshly started server |
| `lsp.inlineDiagnosticsMs` | number | `500` | How long an `edit`/`write` result waits for automatic diagnostics; later findings arrive as a separate message |
| `lsp.idleShutdownMs` | number | `600000` | Shut down servers idle for this long; `0` disables |
| `lsp.traceFile` | string | | Append LSP protocol traffic, server stderr, and launch context to this file; relative paths resolve from the canonical project workspace |
| `lsp.maxDiagnostics` | number | `20` | Maximum diagnostics reported per tool call |
| `lsp.severity` | string | `"error"` | Minimum severity to report: `error`, `warning`, `information`, or `hint` |

### Code Mode

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `codeMode.enabled` | boolean | `false` | Adds `run_code` to the default active tools. `run_code` runs a sandboxed script that calls the conversation's other active tools and returns only what the script prints or returns; see [Code Mode](code-mode.md). `--tools`, `--exclude-tools`, and `remote.denyTools` apply to it like any other tool |

### Remote Access (daemon)

Settings the background daemon reads; see [Background daemon](daemon.md). The daemon reads them from global settings only (never a project's), when it starts: run `volt daemon restart` after changing them. An invalid value keeps the daemon from starting.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `remote.denyTools` | string[] | `[]` | Exact names of tools, extension tools included, to take away from conversations a paired phone opens and from their subagents, whatever the phone's grant allows. A conversation a terminal opened uses that terminal's full tool set, also for phone prompts. Read from the global settings only: a list in a profile or a project is ignored. Run `volt daemon restart` after changing it. Volt's own planning tools (`update_plan`, `submit_plan`, `update_plan_progress`, `request_replan`) and `update_goal` cannot be denied. |
| `remote.lanDiscovery` | boolean | `true` | Advertise a paired computer on private IPv4 networks so phones can find a changed address. Nearby devices can see a Volt service. Set `false` globally and restart the daemon to opt out; saved addresses and relay access are unchanged. |
| `remote.pullRequestDiscovery` | boolean | `true` | Let the daemon use local Git metadata and the code host (the authenticated GitHub CLI, or the Azure DevOps REST API with the credentials [PR review](usage.md#code-review) uses) to discover exact repository + branch + head-OID pull-request associations for trusted sessions. Linked open or draft PRs keep their status refreshed in the background. Set `false` to disable provider calls, including background PR status refresh; existing private Work state remains local. |
| `remote.relay` | string | `"production"` | The Volt relay environment this computer uses: `"production"` for the App Store app, `"testflight"` for a [TestFlight build](iphone.md#pair-a-testflight-build). Read from the global settings only: a value in a profile or a project is ignored. Run `volt daemon restart` after changing it. It counts only in relay mode `production`, and `VOLT_IROH_RELAY_URLS` and relay credentials the computer already has take precedence: an enrolled computer stays where it is, and `/remote` and `volt remote status` say how to move it. |

`remote.denyTools` replaces `remote.allowTools`, which Volt no longer supports. While a `remote.allowTools` is left anywhere in the global settings, with any value and also in a profile that is not active, conversations a phone opens have no tools except Volt's own planning tools. The daemon log, `volt daemon status`, and `/remote` name each leftover. Remove it, list the tools phones must not have in `remote.denyTools`, and run `volt daemon restart`.

How long a conversation no client is attached to stays open once it is idle (30 minutes by default) is a setting of the daemon itself, not of `settings.json`; see [Background daemon](daemon.md#retention-and-background).

### Resources

These settings define where to load extensions, skills, prompts, and themes from.

Paths in `~/.volt/agent/settings.json` resolve relative to `~/.volt/agent`. Paths in `.volt/settings.json` resolve relative to `.volt`. Absolute paths and `~` are supported.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `packages` | array | `[]` | npm/git packages to load resources from |
| `extensionPaths` | string[] | `[]` | Local extension file paths or directories |
| `skills` | string[] | `[]` | Local skill file paths or directories |
| `prompts` | string[] | `[]` | Local prompt template paths or directories |
| `themes` | string[] | `[]` | Local theme file paths or directories |
| `enableSkillCommands` | boolean | `true` | Register skills as `/skill:name` commands |

Arrays support glob patterns and exclusions. Use `!pattern` to exclude. Use `+path` to force-include an exact path and `-path` to force-exclude an exact path.

#### packages

String form loads all resources from a package:

```json
{
  "packages": ["volt-skills", "@org/my-extension"]
}
```

Object form filters which resources to load:

```json
{
  "packages": [
    {
      "source": "volt-skills",
      "skills": ["brave-search", "transcribe"],
      "extensions": []
    }
  ]
}
```

See [packages.md](packages.md) for package management details.

### Extensions

`extensions.<id>.enabled` decides whether the extension whose manifest id is `<id>` runs; it does when no scope says otherwise, and a trusted project's choice overrides the global one. Toggle it with `/extensions`, `/extensions enable <id>`, or `/extensions disable <id>`: open conversations start or stop the extension at once, without `/reload`. Enabling an extension whose permissions you have not acknowledged asks you to; paired clients with `host.manage.v1` may disable extensions, and enable only those whose permissions you acknowledged. See [extensions.md](extensions.md#enabling-and-disabling).

```json
{
  "extensions": {
    "rtk": { "enabled": false }
  }
}
```

`extensions.<id>.settings` holds the settings of the extension whose manifest id is `<id>`, checked against the settings its manifest declares. Global values apply everywhere; a trusted project's values override them. Edit them with `/extensions` (pick an extension, or `/extensions <id>`) or `volt config` (Enter on an extension row that shows "settings"); paired clients with `host.manage.v1` edit them too.

```json
{
  "extensions": {
    "review-loop": { "settings": { "baseBranch": "main", "maxLoops": 5 } }
  }
}
```

A manifest declares a flat object of string, string enum, boolean, and integer settings, and every client edits them with the same form. Values an extension does not declare, or that its schema does not allow, are ignored with a warning, and one extension's values in one scope hold at most 16 KB of JSON. Project values apply, and can be written, only in a trusted project. Settings never hold credentials. See [extensions.md](extensions.md#settings).

`extensions.<id>.remoteSafeCommands` lists commands of the extension whose manifest id is `<id>`, by the name it registered them under (without `/`), that paired remote clients such as the phone app may invoke though the extension did not mark them `remoteSafe`. The handler runs on the host with the extension's full permissions and sees `ctx.invokedBy` as `"remote"`, so audit a command before listing it. Only the global settings (and their profiles) grant this: a project's value is ignored with a warning, and paired clients cannot change it. Switch commands on in `/extensions` (pick a running extension, then "Remote commands"), or edit `settings.json` and `/reload`; connected clients refetch their commands.

```json
{
  "extensions": {
    "goal": { "remoteSafeCommands": ["goal-pause", "goal-status"] }
  }
}
```

## Example

```json
{
  "defaultProvider": "anthropic",
  "defaultModel": "claude-sonnet-4-20250514",
  "defaultThinkingLevel": "medium",
  "theme": "dark",
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  },
  "retry": {
    "enabled": true,
    "maxRetries": 6
  },
  "enabledModels": ["claude-*", "gpt-4o"],
  "warnings": {
    "anthropicExtraUsage": true,
    "contextTokens": 350000
  },
  "packages": ["volt-skills"]
}
```

## Project Overrides

Project settings (`.volt/settings.json`) override global settings. Nested objects are merged:

```json
// ~/.volt/agent/settings.json (global)
{
  "theme": "dark",
  "compaction": { "enabled": true, "reserveTokens": 16384 }
}

// .volt/settings.json (project)
{
  "compaction": { "reserveTokens": 8192 }
}

// Result
{
  "theme": "dark",
  "compaction": { "enabled": true, "reserveTokens": 8192 }
}
```
