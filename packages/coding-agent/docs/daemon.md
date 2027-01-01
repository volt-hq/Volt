# Background daemon (voltd)

`voltd` is the background daemon that runs interactive Volt's conversations and
Volt's remote-access plane. Every conversation you open in interactive `volt`
runs in a **conversation worker**, a process the daemon starts and supervises;
the TUI is a client of that conversation, and so is any paired phone attached
to it. Closing a terminal does not stop the conversation, and any number of
terminals and paired phones can attach to it at once.

The daemon itself runs no conversation. It owns the workers, the stable Iroh
endpoint identity, phone pairing and revocation, workspace registration, push
notification dispatch, and managed worktrees. Paired phones stay paired across
restarts because the Iroh secret key lives in the daemon's state file.

`volt -p`, `--mode json`, `--mode rpc`, and SDK embeddings run their
conversation in their own process and do not use workers.

## Quick start

```bash
volt                       # starts the daemon when none runs, then opens a conversation in a worker
volt daemon status         # inspect the daemon, workspaces, paired clients, and workers
volt remote pair           # pair a phone (QR / ticket)
```

Interactive Volt always uses the daemon: it starts one when none runs, and
exits with the reason and the daemon's log path if the daemon cannot start. A
daemon that `volt` or `volt daemon start` started exits once nothing has
needed it for five minutes (see [Idle exit](#idle-exit)). To keep one running
from login, run `volt daemon install-service`.

## Running a development checkout alongside Volt

Installed `volt` and the repository launchers can run at the same time. Use
`volt daemon status` for the installed daemon and `./volt-test.ps1 daemon status`
(PowerShell) or `./volt-test.sh daemon status` (Bash) for development. The
scripts share one development daemon across checkouts. To switch checkouts or
reload resident code after edits, run `./volt-test.ps1 daemon restart` or
`./volt-test.sh daemon restart` from the checkout you want. This restarts the
shared development daemon without stopping installed Volt's conversations.
Both daemons follow the same [idle exit](#idle-exit)
rules independently.

Both copies use the same settings, models and provider logins in the agent
directory (`~/.volt/agent` or `VOLT_CODING_AGENT_DIR`). Settings changes,
logins and logouts affect both. The scripts keep their own phone pairings,
workspace registrations and logs in `dev/daemon/`, managed checkouts in
`dev/worktrees/`, and conversation history in `dev/sessions/` under that
directory. No existing data moves. To select a different session store with
a launcher, pass `--session-dir <path>` explicitly. The launchers ignore
`VOLT_CODING_AGENT_SESSION_DIR` and global or project `sessionDir` settings.

## CLI

```
volt daemon start                 Start the background daemon (no-op if already running).
volt daemon stop                  Graceful shutdown: each worker finishes its turn (60 s cap) and exits.
volt daemon status [--json]       Status; exit 0 only when phone transport is ready and relay access has no fault, or the build has no phone transport.
volt daemon restart               Stop then start; persistent state survives.
volt daemon regenerate-state      Back up invalid state and regenerate it after confirmation.
volt daemon keep-awake [on|off]   Keep the computer awake while the daemon runs; no argument prints the state.
volt daemon logs [-f] [-n N]      Tail the daemon log.
volt daemon install-service       Register a login service (launchd/systemd).
volt daemon uninstall-service     Remove the login service.
volt daemon run --foreground      Run in this process (internal; used by start and the login service).

volt remote pair [--workspace <name>]   Create a pairing ticket, wait for the phone.
volt remote status [--json]             Same status view; exit 0 only when phone transport is ready and relay access has no fault.
volt remote clients                     List paired clients.
volt remote credential revoke           Reset this daemon's managed relay credentials.
volt remote revoke <node-id>            Revoke a client and close its connections.
volt remote approve-repair <node-id>    Allow a revoked node ID to re-pair.
volt remote workspace add [path] [--name <name>]
volt remote workspace remove <name>
volt remote workspace list
volt remote worktree add [--workspace <name>] [--name <id>] [--branch <ref>] [--base <ref>]
volt remote worktree list [--workspace <name>] [--json]
volt remote worktree remove <id> [--workspace <name>] [--force]
volt remote worktree prune [--workspace <name>]
volt remote worktree diff <id> [--workspace <name>]
```

`volt daemon status` lists each worker with its pid, state (`starting`,
`live`, or `retiring`), whether a TUI or a phone opened it, its workspace and
sessions, its attached clients, and its log.

Without `--name`, `volt remote workspace add` uses the folder's name, with a
numeric suffix such as `api-2` when another workspace has that name. A folder
that is already registered keeps the name it has. A managed worktree or a folder
in it is refused, with or without `--name`: use its parent workspace.

With `--name`, a name that belongs to another folder is refused; choose another
name, or remove the workspace that has it first. If that folder is gone, for
example because you moved the repository, `--name` moves the name to the new
folder and keeps its worktree records. Without `--name`, the name of a folder
that is gone still counts as taken, so give a moved repository its name with
`--name`.

Without `--workspace`, `volt remote pair` uses the registered workspace that
contains the current folder. If there is none, it registers the folder first and
chooses the name as `volt remote workspace add` does without `--name`. The name
of a folder that is gone counts as taken here too, so give a moved repository its
name back with `volt remote workspace add --name` before you pair. In a managed
worktree that no registered workspace contains, `pair` is refused: pass the
parent workspace with `--workspace`.

`volt remote host` is gone; running it prints a pointer to `volt daemon
start`. Phone transport requires a Node.js npm install or source checkout with
the exact required `@hansjm10/volt-iroh` wrapper and its optional selected
native binding. Installs made with `--omit=optional`, Darwin x64 (no binding),
and standalone Node SEA builds (Iroh is not bundled) still run the daemon and
its conversation workers for local terminals; their status reports phone
transport `unavailable` (`native_binding_missing`) and pairing is refused.
A standalone binary starts the daemon and its workers by re-running itself.
On Windows the daemon listens on a named pipe instead of a socket. Only your
account and SYSTEM can open it: the daemon sets that with Windows PowerShell
each time it starts. If that fails, the pipe keeps the access Windows gave it,
which can refuse your normal terminals when an Administrator terminal started
the daemon, and `voltd.log` says why.

On Windows, a daemon started from an Administrator terminal runs commands as
Administrator for every terminal and phone connected to it, even when you ask
from a normal terminal, and Volt does not show it. Any program that runs as you can read the
daemon's token and connect, so it can get Administrator rights without Windows
asking. To end that, close Volt in your Administrator terminals, run `volt
daemon stop`, and start Volt from a normal terminal.

On Windows the daemon also outlives the terminal that started it when the
terminal's host ends every process of a terminal it closes. For that, Volt
starts the daemon through Windows PowerShell and WMI. If one of them is
missing, blocked (for example by the Microsoft Defender rule for managed
computers that blocks processes created through WMI) or too slow, the daemon
starts as part of the terminal instead and may end when that terminal is
closed; `voltd.log` then has a warning that says why. A daemon you run yourself
with `volt daemon run --foreground` always ends with its terminal.

`volt daemon install-service` writes a launchd LaunchAgent (macOS) or a
systemd user unit (Linux) that starts the daemon at login. The service does
not auto-restart after a graceful `volt daemon stop`; on Linux, run
`loginctl enable-linger` if the daemon should also run without an active
login session.

The daemon keeps volt's native modules open, so `volt update` must stop it
before replacing the installation. It asks first, and after the update it
starts the daemon again from the updated installation. If the login service was
running the daemon, `volt update` reinstalls the service from the updated
installation and starts the daemon through it, so the daemon keeps the service
environment. Without an interactive terminal, it does not update and prints the
commands to run instead: `volt daemon stop`, `volt update --self`, then `volt
daemon start`, or `volt daemon install-service` when the login service runs the
daemon.

The login service records the path of the installation it runs. When the
service is installed but not running the daemon, `volt update` points it at
the updated installation without starting the daemon, because an update can
move that path (pnpm global installs, renamed packages). On macOS this also
unloads the service until the next login; run `volt daemon install-service` to
start it sooner. If the service cannot be updated, `volt update` says so and
exits with an error; run `volt daemon install-service` to fix it.

## Conversation workers

Each conversation runs in a worker: a `volt daemon worker` process started
from the daemon's own installation, detached from any terminal, in the
conversation's workspace directory. A worker opens the conversation's log,
holds its lock (see [Sessions](sessions.md#one-volt-process-per-session)),
loads its extensions, and serves every client attached to it. The TUI and
phones reach it over streams the daemon relays. At most one worker hosts a
session at a time, so a `volt -p`, `--mode json`, `--mode rpc`, or SDK run
that opens a session a worker hosts fails with `conversation_locked`; open it
in interactive Volt instead (`volt -r`, or `volt --session <id>`), which
attaches to the worker.

### Opening a conversation

Interactive Volt opens a conversation at startup (including `-c`, `-r`,
`--session`, `--fork`, and `--no-session`; a JSONL file given to `--session`
or `--fork` is imported first) and for `/clear`, `/resume`, `/fork`, `/clone`,
`/import`, and `/worktree`. It sends the daemon the conversation, its working
directory, its environment, and the options from its command line. The daemon
resolves the conversation's workspace: the managed worktree containing the
working directory (which belongs to its parent workspace), else the innermost
registered workspace containing it, else the directory itself, which it
registers as a new workspace. Then it:

- attaches the TUI to the worker already hosting the conversation, if one is
  live;
- otherwise opens the conversation in a live worker it can share (see
  [Shared workers](#shared-workers));
- otherwise starts a worker for it, with the TUI's environment and options.

The TUI shows its window and accepts typing while the daemon and the worker
start; prompts you send before the conversation is ready wait in the TUI and
are sent once it is. When the conversation was already open in a worker, the
TUI's model and thinking level apply to it as if you had chosen them after
attaching.

`--plan` requests Plan mode only for the conversation you open at startup.
If it's already open, the usual mode-switch restrictions apply. For example,
if a background job is running in Build mode, the terminal attaches without
changing the mode. Switching conversations or reconnecting does not reapply
`--plan`.

Options a worker fixes when it starts (extensions, tools, the system prompt,
resource paths, `--approve`/`--no-approve`, and the like) stay as that worker
has them, and the TUI shows a warning naming the options it did not apply.

**Renamed or moved folders.** When a conversation's folder no longer exists,
`-r` and `/resume` ask whether to continue it in your current folder. If a
worker still has the conversation open somewhere else, but no terminal or phone
shows it and nothing runs in it, the daemon closes it first, and it opens in
the folder you confirm. If it is in use, the TUI joins it where it runs and
shows a warning naming that folder. `/resume` joins a conversation that is open
in another folder that exists without asking. This does not move a conversation
started in a removed [managed worktree](#git-worktrees).

**Sensitive directories.** The daemon never registers these as a workspace
without asking: a filesystem root, your home directory or a directory
containing it, and a directory that contains or is inside Volt's agent
directory (`~/.volt/agent`). A paired device with access to all workspaces
could otherwise read everything under it. When a conversation opens in one
that no workspace holds, the TUI asks:

> Register *directory* as a Volt workspace? Paired devices with access to all
> workspaces could read files there

- **No, register it for this computer only** (listed first) registers a
  local-only workspace. Paired devices cannot see, list, open, or pair into it
  unless their grant names it; an all-workspace grant does not.
  `volt daemon status` marks it `(local only)`.
- **Yes, register it for paired devices too** registers it like any other
  workspace.

Either answer registers the directory, so Volt does not ask again there.
Dismissing the question opens nothing. Registering a local-only workspace
explicitly, with `volt remote workspace add` or **Register current
directory** in `/remote`, shares it.

### Shared workers

A worker hosts up to six top-level conversations of one workspace. When you
open a conversation no worker hosts, the daemon puts it in a live worker of
the same workspace that has room and was started with the same settings:

- A TUI's conversation shares only with conversations opened by a TUI with an
  identical environment and identical options that a worker fixes when it
  starts. In practice the conversations of one terminal (its startup
  conversation, `/clear`, `/resume`, `/fork`) share a worker, while separate
  terminals, whose environments differ, get workers of their own.
- A phone's conversation shares only with conversations phones opened with
  the same tool policy, project trust, and profile.
- A TUI's and a phone's conversations never share a worker, and a
  `--no-session` conversation always gets a worker of its own.

Each top-level conversation keeps its own subagents, review conversations,
and the conversations its extensions open with it, in the same worker. A
worker that hosts nothing exits. A crash interrupts every conversation the
worker hosts (up to six); their clients reconnect, as described in
[Crashes, restarts, and stopping](#crashes-restarts-and-stopping).

### Retention and background

A conversation is **attached** while a client's stream of it is open or its
worker is still opening it, and **detached** otherwise; phones see this as
the session's `runtimeState`. A detached conversation stays open in its
worker for 30 minutes by default, so attaching again finds it warm. The timer
runs only while the conversation is idle: no turn or other operation holds
it, no [goal](usage.md#goals) is active in it, also between the goal's turns,
no work runs (a background job, a subagent, a review, an approved host
action, or extension work), and no operation, such as a review discussion
start, holds it open. When the timer fires, the worker closes the conversation
(its extensions receive `session_shutdown`), unless it turned active in the
meantime. If the conversation has not closed after 90 seconds, for example
because an extension's `session_shutdown` handler hangs, the daemon stops its
worker. Other conversations in that worker get up to 60 seconds to finish a
running turn, and their clients reconnect. The conversation can then be opened
again. Work suspended since a restart and host actions still waiting for
approval keep nothing alive: they stay in the log and the conversation closes
as any idle one does; a suspended subagent resumes once a client asks after the
conversation opens again, and a pending approval ends with the conversation.

The retention time is `detachedRuntimeTtlMs` (milliseconds) under `settings`
in the daemon's `state.json`, read when the daemon starts. Edit it while the
daemon is stopped; the daemon rewrites the file while it runs.

Quitting the TUI detaches it; the conversation keeps running in its worker.
If a turn is running when you quit, the TUI asks: **Stop turn and quit** (the
default) stops the turn first, and **Leave running in background** quits and
lets the turn finish in the worker. With an active goal it asks the same about
the goal, also between the goal's turns. Other running work, such as a
background job, keeps running without a question. `volt -c` or `volt -r` later
attaches to the conversation again, including to a turn that is still running.

While a goal is active, its worker keeps the computer awake, and lets go when
the goal ends or stops or its conversation closes. `volt daemon keep-awake`
neither shows nor changes this: it is your own setting, for as long as the
daemon runs.

A `--no-session` conversation exists only in its worker's memory: only the
TUI that opened it can attach to it, it is not listed, and once that TUI's
last connection to it ended, it closes when it has been idle for 10 seconds. A
goal left running there goes on until it ends. Once its terminal is gone,
nobody can see or stop such a goal from Volt. `volt daemon status` lists its
worker with the pid. On macOS and Linux, `kill <pid>` ends that conversation
only: a turn that runs may finish first, for up to 60 seconds, and other
conversations go on. What the goal reports is lost with the conversation. For
a goal that is to run unattended, start Volt without `--no-session`.

### Several terminals and phones

Every client attaches to the same conversation: there is no read-only mode
and no handoff. Phones reach every conversation of a workspace, wherever in it
a terminal or phone started it: at its root, in any of its subdirectories, or
in a checkout of one of its managed worktrees (see [Session
storage](#session-storage)). Prompts from any client follow the usual rules while a turn
streams (steer or follow up) and appear in every client. A dialog, such as an
extension's confirmation, goes to every attached client that can answer it,
and the first answer wins.

When a client starts a new session, resumes, forks, clones, or imports, only
that client moves; other clients of the conversation stay on it. The client
receives its intent's answer, its stream ends with `ended{moved}` naming the
new session, and it reconnects there, which opens the new session in a worker
like any other open. The conversation it left stays open in its worker for its
other clients, or detached under the retention rules above (see
[Sessions](sessions.md#work-and-switching-sessions) for when a client may
leave a conversation whose work is running). A phone's move is
also recorded as its last session. Executing a plan in a new session queues
the plan's execution in the new session, where it starts once the client
reconnects. A session change an extension starts (`ctx.newSession()`,
`ctx.fork()`, `ctx.switchSession()`) opens the new session in the same worker,
and the extension's `withSession` callback runs there for phones and
terminals alike.

Abort is non-destructive: stopping a turn never closes streams or
conversations.

A phone attached to a conversation a TUI opened uses the tools of that
conversation's worker, which are the TUI's local tool set; `remote.denyTools`
applies only to conversations a phone opened. A phone attaching to a
conversation another phone opened with tools beyond its own grant is refused
with `conversation_in_use`. See [Security](security.md).

### Project trust

A conversation's worker decides its project trust as non-interactive Volt
does: user/global and `-e` extensions' `project_trust` handlers first, then
the saved decision in `trust.json`, then `defaultProjectTrust`, then the
built-in trust prompt. The prompt, and any dialog a `project_trust` handler
shows, appears in the TUI that opened the conversation; the TUI then reads its
own display settings with the trust the worker decided. `--approve` and
`--no-approve` decide trust for the startup conversation's project without
asking.

A conversation in a daemon-managed worktree takes its project trust from the
repository in its workspace, as the daemon records the worktree. A managed
checkout the daemon has no record of is trusted only while nothing in it needs
trust: nothing is asked or saved for it, and `--approve` does not apply. The
package, config, store, and MCP commands (`volt install`, `volt remove`,
`volt update`, `volt list`, `volt config`, `volt store`, `volt mcp`) run in a
managed worktree follow the same rules, and in a pull request review checkout
they read and write the project config of the workspace's repository.

A decision for this session only applies to that project in the same
worker, for the same TUI's later conversations, never to another terminal's.
It is asked again after the worker exits or crashes, or when the
conversation opens in another worker. Dismissing the prompt leaves that
conversation untrusted and saves nothing; the conversation keeps that trust
while its worker hosts it. Quitting before you answer opens nothing.

### Settings and credentials

Each worker watches the global and project `settings.json`, `auth.json`, and
`models.json`. A change written by any process, such as `/settings` or
`/login` in another terminal, reaches the conversations of every live worker:
their settings reload (extensions see `settings_changed`) and their
credentials and model lists refresh. The daemon reads `remote.denyTools`,
`remote.lanDiscovery`, `remote.pullRequestDiscovery` and `remote.relay` from
the global settings when it starts.

### Crashes, restarts, and stopping

- **A worker crashes or is killed.** The daemon closes its clients' streams.
  The TUI keeps the transcript on screen, shows "Reconnecting", and opens the
  conversation again with backoff (at most 5 seconds apart), which starts a
  new worker from the stored session and resumes the transcript where the TUI
  left it. A turn in flight is lost; an active [goal](usage.md#goals) goes on
  with a new turn. A `--no-session` conversation cannot be recovered: the TUI
  reports that it was kept only in its worker's memory.
- **`volt daemon stop`, `volt daemon restart`, or `volt update`.** The daemon
  admits nothing new, tells its TUIs it is shutting down, and stops each
  worker: a running turn may finish for up to 60 seconds, then the worker
  closes its conversations and exits. It does not wait for an active goal,
  which goes on when its conversation is opened again. Open TUIs show "Host
  restarting" and reconnect when the daemon is back. If no daemon is back after
  10 seconds, a TUI starts one itself. To keep the daemon stopped, quit your
  TUIs first.
- **The daemon crashes or is killed.** Its workers accept no more input, let a
  running turn finish for up to 60 seconds, and exit; a worker never outlives
  its daemon. A new daemon serves nothing until the previous daemon's workers
  have exited: it waits up to 75 seconds for them, and if they are still
  running it exits without starting (exit code 7) and its log names the worker
  logs to check. Meanwhile a TUI reconnecting to it shows that it is waiting
  for the previous daemon's conversations to stop.
- **Background work when a worker stops.** Subagents, background jobs, reviews,
  and extension work get the same 60 seconds as a running turn, whether you
  stop, restart, or update the daemon, end the worker with `kill <pid>` on
  macOS or Linux, or the daemon is lost. Subagents still running then are
  suspended: open the conversation again and resume them from
  [`/work`](usage.md#work). When one that the agent had started finishes, the
  agent learns of it with your next message and can then read its result; no
  turn starts by itself. Other work ends `interrupted`, and so does a
  subagent an extension started as part of its own work. When a conversation
  loses its authority, for example because you removed its workspace with
  `volt remote workspace remove`, the same happens at once.
- A replacement worker waits up to 75 seconds for the previous holder of a
  conversation's lock to exit before the open fails with
  `conversation_locked`.

### Processes a conversation started

What a worker's conversations start (commands of the bash tool and other
tools, language and MCP servers, processes an extension spawns) ends with the
worker. The daemon does the cleanup itself, and counts only what it observed:

- **The worker stops** (it was asked to, its conversation failed to open, or
  closing its conversations took too long). Once its conversations have
  closed, so that extensions can stop their own processes in
  `session_shutdown`, it asks the daemon to end its descendants and waits up
  to 11 seconds for the answer. The daemon ends every process still descended
  from the worker: SIGTERM, then SIGKILL to those still running 200 ms later.
  Windows has no SIGTERM for other processes, so there they are terminated at
  once. The worker then ends anything it still finds, and exits.
- **The daemon kills a worker whose stop timed out.** On macOS and Linux it
  pauses the worker (SIGSTOP), ends its descendants the same way, then kills
  it. On Windows it terminates the worker, then its descendants.
- **Any other exit.** This includes an extension calling `process.exit`, a
  crash, a kill from outside, running out of memory, losing the daemon, and
  any case where the daemon could not read the process list. The daemon ends
  what it can still find. On macOS and Linux that is the worker's process
  group. On Windows it is the processes still descended from the worker.
  After a crash or a lost daemon, the worker first ends its descendants
  itself.

A process whose parent exited before the worker is no longer the worker's.
After the first two kinds of exit it keeps running, on every platform.
Examples are a server started in the background with `server &` or `nohup …
&` through the bash tool, and `volt daemon restart` run from a conversation.

After any other exit, the platforms differ:

- On macOS and Linux, killing the worker's process group also ends such
  processes if they are still in the group. It misses descendants in groups
  of their own, such as the bash tool's running commands.
- On Windows every remaining descendant ends, and those processes do not.

An extension that needs a process to outlive its conversation must start it
from a launcher that exits first. On macOS and Linux, start that launcher
`detached` so the process also leaves the worker's process group.

On macOS and Linux the process list comes from `/proc` (Linux) or `ps`
(macOS).

A daemon that exits between pausing a worker whose stop timed out and killing
it, for example on a second signal, first kills the worker and what it can
still find of its descendants. Only a daemon that is itself killed with
SIGKILL, or crashes, in that moment leaves the worker paused. The worker then
still holds the worker gate, so every later daemon start waits 75 seconds and
exits with code 7. `ps` shows the paused worker in state `T` (its log names
its pid); kill it with `kill -KILL <pid>`.

### Idle exit

A daemon started by `volt` or `volt daemon start` exits after five minutes in
which it has no workers, no connected local clients (an open TUI or `/remote`
keeps a connection), and no paired devices. A daemon the login service runs
never exits for being idle. Interactive Volt starts the daemon again when you
next run it.

### Version skew

A TUI only attaches to a daemon running the same Volt version, because
workers always run the daemon's installation. If the daemon runs another
version:

- When the TUI starts and the daemon is idle (no workers, no phone
  connections) and was started from a terminal, the TUI restarts it from its
  own installation and continues.
- When the login service runs an idle daemon, the TUI refuses and asks you to
  run `volt daemon install-service` from the TUI's installation.
- Otherwise (it has workers or connected phones, or the TUI reconnects to it
  later), the TUI refuses with the version of each side and `volt daemon
  restart` guidance; restarting stops any running conversations.
- A daemon that speaks another control protocol is never restarted
  automatically: the TUI asks you to run `volt daemon restart`.

`volt update` restarts the daemon from the updated installation. Version checks
apply separately to installed Volt and the [development daemon](#running-a-development-checkout-alongside-volt).
Two checkouts can have the same version but different code; Volt does not
automatically restart the development daemon when you change checkouts.

### Worker logs

Each worker's standard output and error go to
`~/.volt/agent/daemon/workers/<workerId>.log` (mode `0600`, in a `0700`
directory); `volt daemon status` and `/remote` show which worker hosts which
conversation, and `volt daemon status` prints each worker's log path. The
daemon keeps the logs of running workers and the 49 most recent others. A
worker logs the names of its environment variables, never their values.

### Extension inventories

A paired device can ask what a new conversation in a workspace, or in one of
its worktree checkouts, would load before it opens one: its extensions and
the review engines they register (the `extension_inventory` query on a
`workspaceDiscovery: extensions` stream; see the
[wire contract](iroh-remote-protocol.md)). The app uses it to offer review
engines before it creates a review conversation.

The daemon itself runs no extension code. It evaluates an inventory in a
short-lived `volt daemon extension-inventory` process, started like a worker
from the daemon's installation, in the root the conversation would run in,
with the daemon's environment (less its credentials). That process reads the
settings with the trust and profile a phone conversation there would have,
loads the extensions as such a conversation would, which runs their factories,
and answers. It shows no prompt, runs no migration, and does not install
a configured package that is missing: the answer leaves it out until the
package is installed. Its output goes to
`~/.volt/agent/daemon/workers/inventory-<id>.log`, kept like the workers'
logs.

An inventory is a prediction. The daemon keeps each answer for a minute and
gives it again meanwhile, so an answer can be up to a minute old; starting a
review still checks the engine against the conversation it starts in. It lists
the review engines extensions register as their factories run: an engine an
extension registers later, such as in `session_start`, is offered only once a
conversation is open. At most two evaluations run at once. An evaluation stops
itself after 15 seconds, and the daemon kills one still running after 20
seconds. Processes its extensions start follow the same rule as a worker's
([Processes a conversation started](#processes-a-conversation-started)).
Once the process answers, or when the daemon stops it, the daemon ends every
process still descended from it and the process itself, as for a worker whose
stop timed out. An evaluation that ends by itself (timed out, failed, or an
extension called `process.exit`) is handled like a worker's other exits: it
ends its descendants itself where it can, then the daemon ends what it can
still find.

## Daemon environment

A conversation a TUI opened runs with that TUI's environment, except the
daemon's own relay credentials (`VOLT_IROH_RELAY_AUTH_TOKEN` and
`VOLT_PUSH_RELAY_AUTH_TOKEN`), and every conversation its worker hosts shares
it. A worker's environment is fixed for its lifetime.

A conversation a phone opened runs with the daemon's environment, so its bash
commands, language servers, MCP servers, tool installers, and Git resolve
through it. This includes a TUI's session that a phone resumes after its
worker exited. Whether the login service or a terminal started the daemon, it
builds that environment the same way at startup:

1. It takes the environment a new terminal session starts from, before any
   shell profile runs:
   - Started by the login service (`volt daemon install-service`): the
     environment launchd or the systemd user manager gave the daemon. This
     includes their `PATH`, values set with `launchctl setenv` or
     `systemctl --user set-environment`, `environment.d` files, and variables
     the desktop session imports, such as `DISPLAY` and `WAYLAND_DISPLAY`.
   - Started from a terminal on Linux: the systemd user manager's environment
     (what `systemctl --user show-environment` prints), read with `busctl`.
   - Otherwise, for example started from a terminal on macOS or without a
     systemd user session: the system default `PATH` plus `HOME`, `USER`,
     `LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `LC_*`, `XDG_*`, `SSH_AUTH_SOCK`,
     `DBUS_SESSION_BUS_ADDRESS`, `DISPLAY`, `WAYLAND_DISPLAY`, and
     `XAUTHORITY` from the process that started it.
2. It runs your login shell (from the user database, falling back to `SHELL`)
   from that environment, as an interactive login shell (`-i -l -c`) without a
   terminal.
3. It adopts the environment the shell produces, so `PATH` and the variables
   your shell profile exports match a new terminal. `VOLT_*` variables from
   the process that started the daemon are kept.

Supported login shells are bash, zsh, fish, sh, dash, and ksh. While
resolving, the shell runs with `VOLT_RESOLVING_ENVIRONMENT=1`. If your profile
starts interactive programs or prompts, for example auto-attaching tmux, skip
that work when the variable is set:

```sh
if [ -z "$VOLT_RESOLVING_ENVIRONMENT" ]; then
  # interactive-only setup
fi
```

If the shell is unsupported, exits without printing an environment, or takes
longer than 10 seconds, the daemon keeps the environment it was started with
and logs a warning. Windows always keeps the inherited environment, which for
a daemon interactive Volt started is that terminal's. To skip resolution,
start the daemon with `VOLT_DAEMON_INHERIT_ENV=1`, for example
`VOLT_DAEMON_INHERIT_ENV=1 volt daemon restart`.

Consequences:

- Variables exported only in the terminal that started the daemon, including
  API keys, do not reach conversations phones open. Export them from your
  shell profile (or on Linux, an `environment.d` file) instead.
- The environment is resolved once per daemon start. After changing `PATH` or
  your shell profile, run `volt daemon restart`.
- `volt daemon restart` starts the daemon from your terminal, not through the
  login service. On macOS, values set with `launchctl setenv` therefore reach
  the daemon only when the login service starts it. To restart through the
  service, run `volt daemon stop`, then
  `launchctl kickstart -k gui/$(id -u)/com.github.hansjm10.voltd` on macOS or
  `systemctl --user restart voltd.service` on Linux.
- Per-directory environments are not applied: direnv, activated virtualenvs,
  and hook-based version managers such as `mise activate`. Version managers
  that work through shims on `PATH` (asdf, mise shims) still pick the version
  for the session's working directory.

`volt daemon status` shows the result, for example
`environment: login shell /bin/zsh (service environment, 412ms)` or
`environment: inherited (timed out after 10000ms)`. The parenthesized base is
`service environment`, `systemd user environment`, or `minimal environment`,
matching the three cases above. `volt daemon logs` records the resolved `PATH`
and the names, not values, of variables the daemon started with that the
resolved environment no longer has. On failure it records the shell's exit
status and the end of its error output.

## Manage remote access from the TUI

Open `/remote` to inspect connections, pair a phone, and revoke device access.
It shows the daemon, phone transport and relay access, attached phones and
paired devices, the worker hosting the current conversation with its attached
clients, the registered workspaces, and every worker. Opening or refreshing it
does not register a workspace or change any conversation.

Choose **Register current directory** to register the exact current directory,
even when its parent is already registered. Repeating the action, including via
a symlink to the same directory, reuses the existing registration. New names
receive a numeric suffix when needed to avoid existing workspace names. A
managed worktree or its subdirectory cannot be registered separately: use its
parent workspace instead.

Registration updates the workspace list but does not move the current
conversation or modify the parent workspace.

For managed relays, **Relay access** reports enrollment, token expiry, inactive
Volt Pro subscriptions, revoked credentials, and pending credential resets
separately from the local daemon endpoint. An endpoint marked ready does not
mean relay access is active.

Relay access only adds reachability from anywhere through the Volt-operated
relay, and the daemon connects to that relay only while it has relay access.
Paired phones connect directly, for example on the same network, in every
relay access state, and pairing does not need Volt Pro: a phone that does not
approve relay access while it pairs is paired for direct connections only. A
paired phone can turn on relay access later from the app without pairing again;
the computer then shows **Setup in progress** until the phone approves it. The
phone needs its own Volt Pro subscription only when this computer has no active
one. Turning it on again from the same phone replaces that phone's relay
credential.

A pairing ticket includes relay access when it can. When it cannot, because the
credential service is unreachable, the relay credential was revoked, a
credential reset is pending, or another pairing or phone is still waiting to
approve relay access, **Pair a phone** and `volt remote pair` still issue a
ticket and say why relay access is not included. That phone pairs for direct
connections only and can turn on relay access later.

If relay access shows **Revoked by the credential service**, the service no
longer accepts this computer's relay credential (for example, its grant was
revoked or unused for too long). Volt stops retrying; direct connections keep
working. Choose **Reset credentials and pair again…** (or run `volt remote
credential revoke`), then pair a phone with an active Volt Pro subscription.

Use **Pair a phone** for another phone; it does not need its own subscription.
If Volt Pro is inactive for this computer, relay connections pause and phones
still connect directly. To resume relay connections, open Volt on a phone with an
active Volt Pro subscription: renewing on a paired phone, or opening a paired phone
whose Volt Pro belongs to a different App Store account, relinks that
subscription to this computer. The daemon checks again automatically and
reconnects existing phones without restarting or pairing again.
Automatic checks run every 15 seconds while relay access is paused, regardless
of how long the subscription has been inactive. **Relay access**
shows when the next check runs. After renewing, choose **Check relay access now**
to check immediately. If the renewal is not recognized yet, Volt keeps checking;
if Apple's renewal notification is missed, confirmation can take up to about an
hour. **Refresh status** reloads the display, not the subscription itself.

To enroll using a different subscribed phone, choose **Reset credentials and
pair again…**. Review the confirmation (Cancel is selected by default). Reset
revokes the computer's entire managed relay grant, including its phones' relay
credentials, and cancels outstanding pairing codes that include relay access. It preserves the computer
identity, workspaces, worktrees, conversations, and existing device permissions.
**It does not revoke direct device access**; revoke old phones separately under
**Paired devices**.

After reset, choose the new phone's access level and workspace, then scan the
fresh pairing QR and verify its details. No daemon restart is needed, unless
[`remote.relay`](settings.md#remote-access-daemon) moves the computer to another
relay environment: then run `volt daemon restart` before you pair. If the
broker is unavailable, the reset remains pending: retry it when online. Until it
succeeds, new pairing codes pair phones for direct connections only. On the CLI,
the equivalent is `volt remote credential revoke`, followed by `volt remote pair`
after revocation succeeds; the CLI revoke command runs without an interactive
confirmation.

## File layout

Daemon files live under `~/.volt/agent/daemon/` by default, or
`~/.volt/agent/dev/daemon/` for the development launchers (mode `0700`):

| File | Purpose |
|------|---------|
| `voltd.sock` | Control socket (JSONL protocol; mode `0600`); a named pipe on Windows |
| `voltd.pid` | Advisory pidfile; liveness truth is always a socket probe |
| `voltd.log` | Daemon log (`volt daemon logs`) |
| `state.json` | Iroh secret key, paired clients, workspaces, settings (`0600`) |
| `changes.json` | Private, bounded session-to-change and pull-request associations (`0600`) |
| `audit.jsonl` | Append-only audit log (pairing, revocation, workers, relays, lifecycle) |
| `workers/` | One log per conversation worker (see [Worker logs](#worker-logs)) |

## Session storage

Conversation history uses the same authoritative SQLite storage as local Volt:
the default store, `~/.volt/agent/sessions/sessions.sqlite`, holds the sessions
of every working directory, each recorded with the real path of the directory it
was started in (see [Sessions](sessions.md#session-storage)). A session belongs
to the workspace where that directory runs, by the rule a TUI's conversation is
placed with: the innermost managed worktree containing it (its parent
workspace), else the innermost registered workspace containing it. So a
workspace's phones list and open the sessions started anywhere under its root or
in its worktrees' checkouts, except under a subdirectory registered as a
workspace of its own (a local-only one too), and never a session of a sibling
directory whose path only starts with the workspace's. A directory registered
under several workspace names belongs to each of them, except in a checkout of
a managed worktree, which belongs to that worktree's own workspace. A session of
a worktree whose record was removed, and a session of an explicitly configured session
directory, belong to no workspace for phones. A phone's new conversation cannot
take the ID of a stored session its workspace does not own
(`invalid_conversation_target`). Session lists and resumes use the store's
indexes. The daemon addresses conversations by stable workspace/session IDs and
never sends the database path, session directory, or host-side
`SessionReference` over the remote wire.

A worker that starts for a conversation opens it from SQLite; nothing moves
between workers in memory.

## Configured remote agents

Hosts advertising `agent_options.v1` expose a read-only workspace-discovery
stream with purpose `agent_options`. `get_agent_options` requires
`model.select.v1`, is bound to the stream-authorized workspace, and returns the
current authenticated model catalog plus a complete default model, thinking,
Fast, and Build/Plan configuration. Discovery creates no session or worker,
changes no selection, provisions no worktree, and does not mutate host
defaults.

Clients own configured-agent setup. They keep one caller-generated session ID
for the retry intent, optionally provision a named worktree through
`create_worktree`, then open a normal conversation with `target:"new"`, that
session ID, and the chosen placement. The first attach creates the exact
session identity; identical retries resume it, including after daemon restart,
and concurrent attempts wait for the same conversation to open. Reusing the ID
with a different workspace, worktree, or working directory fails closed.

After attach, clients apply model, thinking level, Fast mode, and Build/Plan
mode as session-only intents, in that order, before sending the initial prompt.
A configuration failure leaves one empty resumable session and sends no prompt.
A successfully provisioned worktree is intentionally retained if a later step
fails; the client offers retry or explicit removal instead of expecting the
daemon to roll unrelated resources back. Prompt retries reuse the prompt's
intent ID, which is its durable client message ID, so neither configured attach
nor prompt delivery needs a launch receipt or transaction store.

## App-started pull-request reviews

Select the repository and PR before creating a review conversation. The app
resolves the PR without starting an agent, then asks the daemon to prepare its
exact reviewed commit. This requires `conversation.observe.v1` for discovery
and both `conversation.control.v1` and `worktrees.manage.v1` for preparation.
The `coding` and `full` presets grant worktree management; `review` and `chat`
do not.

The daemon reuses only a clean, idle, registered worktree with the correct
repository, PR branch and commit (or matching host-owned PR metadata). Idle
means that no conversation works in the worktree, including one that started
elsewhere and moved in with the `worktree` tool, and that no command or
background job of such a conversation still runs there. Otherwise it creates a
dedicated worktree and local branch at the verified PR head, including fork
PRs. It never switches, resets or stashes the parent checkout, installs
dependencies, or runs checkout hooks or filters.

Conversations in a review checkout work on the PR's files but load project
settings, extensions, skills, prompts, MCP servers, and context files
(`AGENTS.md`) from the same repository in the workspace, with its trust, never
from the PR head. A pull request's own `.volt`, `.mcp.json`, or
`.agents/skills` changes therefore never run on the host, from the app or from
a terminal, print, JSON, or RPC conversation in that checkout.

The app keeps one session ID for each launch intent. Preparation durably binds
that ID to its checkout; identical retries retain the placement across daemon
restarts. Only after preparation succeeds does the app attach and configure
that session, then start the review. Changed identities or moved heads fail
explicitly: select and prepare a new review instead of retargeting an existing
one. Successful checkouts remain after cancellation or later configuration
failure, available for retry or explicit worktree removal.

Once preparation is done, the worktree a review was started from is no longer
held for that review: later lookups use the workspace's repository and the
remote recorded for the review. Cleanup may take that worktree once nothing
uses it. This includes a worktree the review itself ran in, once the review has
opened and its conversation is closed; resuming the review then restores the
checkout. Removal is where the two differ: removing a worktree a review was
only started from does not affect the review, while removing the worktree a
review runs in ends that review's checkout.

General, findings handoffs and finding discussions inherit the same checkout.
Ordinary discussion/fix prompts may edit it; resume never undoes those edits.
Starting another bound PR review requires a clean checkout at the original PR
head. The original repository selection remains authoritative even though the
new local branch has a generated name. Local/unprepared and non-PR reviews
retain their existing behavior. See the [wire contract](iroh-remote-protocol.md#prepared-pull-request-reviews).

## Change and pull-request association

Each worker reports fresh path-free Git branch state for the conversations it
hosts over its own daemon connection; the daemon accepts it only from the
worker hosting that conversation, under the workspace's current registration.
A new session or fork a client starts from a conversation inherits that
conversation's association when it is a stored session the workspace owns (see
[Session storage](#session-storage)), as every conversation started in the
workspace or its worktrees is. Phone input and
`sessions` queries cannot choose an association or start provider discovery.

For trusted workspaces, the daemon uses configured Git remotes plus the code
host to match the exact head repository, branch, and object ID: the local
authenticated `gh` CLI for GitHub, and the Azure DevOps REST API for Azure
DevOps, with the credentials [PR review](usage.md#code-review) uses. Azure
DevOps pull requests from forks are not matched. Provider failure remains
distinct from “no pull request,” ambiguous matches are not guessed, and
configured/default base branches such as `main` are not
grouped across sessions. A positive PR match is sticky: later checkouts,
refresh failures, branch reuse, or a newer PR do not silently move the session
to another change. Set `remote.pullRequestDiscovery: false` to disable provider
calls.

Once a PR is linked, the daemon keeps its status current in the background,
whether or not the session is still on the PR branch or open in a worker,
and across daemon restarts. It refreshes every linked open or draft PR, with one
batched `gh api graphql` query per GitHub host and one read per Azure DevOps
pull request: about every minute while any client stream is open or was open
in the last few minutes, and about every 15 minutes otherwise. It also refreshes right away on daemon start, when a session
leaves a PR branch, and when a session's conversation closes. A PR stops being
refreshed once it is merged or closed. A closed PR that is later reopened is
picked up again only when a session returns to its branch. Reads never wait on
the code host; they return the stored status. The `/review` target selector of a
conversation still on its linked PR's branch offers that PR from this stored
association, without a code-host lookup.

Associations are stored separately in private `changes.json`. The file uses
opaque local IDs and a salted hash of the common Git directory, and stores each
linked PR's repository host and path (`owner/name` on GitHub,
`organization/project/repository` on Azure DevOps) so its status can
be refreshed after the branch is gone. Checkout paths, repository identities, credentials,
raw provider output, and provider diagnostics are not projected to phones. A
`sessions` entry's `changeContext` contains only the opaque change ID,
repository display name, effective branch, resolution state, and bounded PR
summary described in [Iroh Remote Protocol](iroh-remote-protocol.md#workspace-streams).

## Git worktrees

Concurrent sessions in one workspace share one checkout by default — two
agents will step on each other's files and branches. The daemon can instead
run a session inside a **daemon-managed git worktree**: an isolated checkout
on its own branch under `~/.volt/agent/worktrees/` (0700). Create worktrees
with `volt remote worktree add`, from the TUI's `/worktree` command, or from a
paired phone (`manage_worktrees` stream, gated on the `worktrees.v1` feature);
then open a conversation with `target:"new"`, a caller-generated `sessionId`,
and a `worktreeId`.

Key behaviors:

- **Resume returns to the original checkout.** Conversations started in a
  managed worktree belong to its parent workspace. You can change branches in
  that checkout. If Volt automatically reclaims it, resuming restores it at
  the recorded commit (see Cleanup policies below).
- **Removal ends the checkout.** After `volt remote worktree remove` (with or
  without `--force`), a new worktree with the same name or branch gets a
  different folder. Phones no longer list the old conversations. Volt won't
  resume them in the new checkout or offer to run them in your current folder.
  **Back up any session store inside the checkout before using `--force`**:
  forced removal can delete the store along with the checkout.
- **Recovering history requires the original session store.** If you still
  have the store and the conversation can be forked, change to the checkout
  you want as the fork's home and run
  `volt --fork <session-id> --session-dir '<original session directory>'`.
  Include the quoted original directory even for the default store: the new
  project might use another one. The fork leaves the original log untouched
  and doesn't run its queued input. A recorded move can make a different
  worktree active. Check the footer before editing. If needed, ask the agent
  to use `worktree exit` to return to the fork's home. Source-linked review
  discussions can't be forked, and `--fork` treats names ending in `.jsonl`
  as files, not session IDs.
- **Policy inheritance.** A worktree conversation uses exactly the parent
  workspace's trust decision and tool policy — never wider. Trust is never
  prompted for or persisted on worktree paths. A pull-request review checkout
  loads its project resources from the workspace's repository instead of the
  checkout (see [App-started pull-request reviews](#app-started-pull-request-reviews)).
- **Branch layout.** Each worktree gets its own branch (default
  `volt/<id>`) off the recorded base ref (default: the checkout's current
  branch). `volt remote worktree list` shows dirtiness and ahead/behind counts
  against the base; `volt remote worktree diff <id>` shows the branch diff.
  Merging back is always a user action — the daemon never mutates the main
  checkout.
- **Removal safety.** `worktree remove` refuses dirty worktrees, and worktrees
  with a conversation open in a worker, without `--force`; force closes those
  conversations first. When a worktree is busy, the refusal names the review,
  conversation or subagent that holds it. A conversation stored in another
  session directory is reported without its title. A review or conversation
  stays open until it has been idle with no client for the retention time (30
  minutes by default; see
  [Retention and background](#retention-and-background)). Ignored
  dependency and build output that matches `regenerableIgnored` (see Cleanup
  policies) does not make a worktree dirty. `worktree prune` reconciles records against the
  filesystem and quarantines unrecognized directories by renaming (never
  deleting) them. Removal without `--force` moves the checkout to
  `~/.volt/agent/worktrees/recovery/` first; `--force` deletes it, including
  uncommitted changes. The recovery copy keeps tracked files but not the
  regenerable output. Up to 32 checkouts stay there: once the
  folder is full, the oldest ones that were clean when removed are deleted to
  make room, and `worktree prune --purge-recovery` deletes a workspace's clean
  ones at once. A checkout that changed during removal stays until you delete
  it; while such checkouts fill all 32 places, removal without `--force`
  fails.
- **Fresh checkouts are fresh.** Worktrees share git objects but not
  untracked files: `node_modules`, virtualenvs, and build caches must be
  reinstalled per worktree, and again after a reclaimed checkout is restored.

Cleanup policies live in `state.json` under `settings.worktreeCleanup`:

```json
{ "worktreeCleanup": { "retention": { "enabled": true, "ttlMs": 3600000 }, "pruneOnStart": true } }
```

- `retention` (on by default, one hour): reclaim inactive, disposable checkouts
  after their conversation closes. Deadlines survive daemon restarts, and skipped
  checkouts are retried. A clean checkout is eligible whether or not its branch
  is merged: reclamation keeps the branch and its exact commit. Before refusing
  a new checkout at the 16-checkout limit, Volt also attempts reclamation
  regardless of the retention timer setting, oldest inactive checkout first.
- The 16-checkout limit counts checkouts on disk. Records whose checkout was
  deleted outside Volt do not count; `pruneOnStart` and
  `volt remote worktree prune` drop them. An archived record counts only while
  it is being restored (resume reserves its place before the checkout exists)
  or while interrupted reclamation left its checkout at the original path or a
  quarantine path.
- Automatic reclamation preserves branches, exact commits, session bindings,
  transcripts, and review receipts. Resume recreates the same checkout at the
  recorded commit; a moved branch or changed repository fails explicitly rather
  than redirecting the session or resetting user work. The restored checkout
  holds the tracked files only, so dependencies and build output must be set up
  again (for example `npm install`). Archived records remain listed with
  `available:false` until restored and, outside those restoring and
  interrupted states, do not consume checkout capacity.
- Resuming a session checks archive recovery state even when the checkout
  directory already exists. Every Volt process with a session open in a managed
  checkout (a worker, or a print, JSON, or RPC run) holds a lock on that
  checkout until the session closes; startup failures release it. When the
  checkout was archived, the daemon restores it first: interactive Volt asks
  before it opens the conversation, a worker asks over its own daemon
  connection, and other processes use a local control connection. The local
  `worktree_restore` request restores and acquires connection-owned protection
  before reporting success. Closing the connection releases it, including when
  restoration finishes after disconnect.
- Conversations open in a worker, pending review launches, conversation
  preparations, locked checkouts, dirty/untracked files, ignored files other
  than regenerable output, submodules, a session working directory that holds
  no tracked files (restoring the checkout would not recreate it), and
  ambiguous ownership block reclamation. The directory check includes bound
  `--session-dir` conversations and the directory the creator selected with
  `worktree enter` on its current branch, including links in that path.
  Volt defers reclamation when it cannot verify a binding's or creator's
  store or session generation. Deleting a default-store TUI session or a
  creator from its recorded store does not by itself block reclamation.
  Adopted checkouts and older agent records without disposable provenance
  are retained. Automatic cleanup never forces deletion or deletes branches.
  Each result is one audit log entry, `worktree_retention_removed` or
  `worktree_retention_skipped`. A skip's reason is in `details.reason`.
  `volt remote worktree list` shows each kept checkout's last skip reason
  since the daemon started, with an explanation; `--json` gives its code as
  `cleanupSkipped`. The reason stays until cleanup next tries that checkout.
  `busy` appears only with `--json`.
- `pruneOnStart` (default `true`): reconcile worktree records and checkouts
  during daemon startup, retaining archived records and their session bindings.
- `regenerableIgnored`: gitignore-style patterns for ignored content that can
  be regenerated, so it neither blocks reclamation nor makes `worktree remove`
  refuse. Patterns match case-sensitively. A matching directory covers its
  contents only if it holds no tracked files. For example, `build/.env` next
  to tracked build scripts still blocks cleanup, but a separately matched
  `build/node_modules/` can be removed. Nested Git checkouts and
  `sessions.sqlite` databases anywhere in the checkout block cleanup.
  Setting it replaces the default list: `node_modules/`, `dist/`,
  `build/`, `coverage/`, `.vitest/`, `.turbo/`, `.next/`, `.nuxt/`,
  `.svelte-kit/`, `.astro/`, `.parcel-cache/`, `*.tsbuildinfo`, `target/`,
  `__pycache__/`, `.pytest_cache/`, `.mypy_cache/`, `.ruff_cache/`, `.build/`,
  `DerivedData/`, `/.volt/npm/`, `/.volt/git/`, `**/.husky/_/`, and
  `.DS_Store`. An empty list protects every ignored file, and so does an
  invalid one (not a list, more than 100 patterns, or a blank, non-string,
  multiline, negated, or over-256-character pattern). A `!` exception such
  as `!dist/keep.txt` protects **all** ignored files because Git can report
  the entire directory as one entry. The same protection applies to unsupported
  patterns: bracket expressions, repeated `/`, spaces before `/`, whitespace
  other than spaces, and backslash escapes except a leading `\!` or `\#`.
  A list using `?` never authorizes removal of a non-ASCII path. Never list
  secrets such as `.env` or local configuration you cannot recreate.

If every checkout is protected, `worktree_limit_reached` means checkout capacity,
not a GitHub-access problem. Finish active sessions, inspect
`volt remote worktree list --workspace <name>`, preserve or merge outstanding work,
and explicitly remove only checkouts you no longer need before retrying. Do not
use `--force` as routine capacity recovery.

Downgrade caveat: older daemons drop the `worktrees` state collection on
their next write. Checkouts survive on disk as orphans; re-upgrading and
running `volt remote worktree prune` quarantines them.

### The agent's `worktree` tool

The agent can move the conversation it runs in into a worktree of the same
repository, and back, without starting a new session. `worktree enter` takes
`path` (an existing worktree, such as one made with `git worktree add`) or
creates a new managed worktree (`name`, `branch`, `baseRef`; this needs the
daemon, so it is available in conversations the daemon hosts). `worktree exit`
moves the conversation back to where it started. Plan mode does not offer the
tool. Conversations a paired device opens have it under the default remote
tool grant (the `coding` and `full` presets) unless `remote.denyTools` names
it. A `worktree` call must be the only tool call in its message: one made
alongside other calls is refused, because those calls still run where the
conversation works.

What moves to the worktree, within the same turn:

- relative paths of the built-in tools (`read`, `edit`, `write`, `grep`,
  `find`, `ls`) and the directory `bash` commands and `!` commands run in;
- the Git context, so the footer shows the worktree's branch and changes;
- the directory the footer and terminal title name (the footer adds
  `(worktree of <starting directory>)`), and the directory reported to the
  terminal when `terminal.reportWorkingDirectory` is on, so a new tab or split
  opens in the worktree;
- the work directory paired devices that ask for it are told (the `work_directory`
  live value, with the managed worktree's id), so the app names the worktree the
  conversation works in;
- the language servers' project root;
- the default directory of subagents the conversation starts;
- what `/review` reviews (uncommitted changes, a branch, or a commit; a pull
  request review stays with the starting directory, where its checkout is
  bound), on every review engine, and the conversation that opens the
  review's findings, which starts in the same worktree.

What stays with the directory the conversation started in: project trust,
settings and permissions, extensions, skills, prompt templates, MCP servers,
context files (`AGENTS.md`), the system prompt, and session storage. A
worktree's own `.volt/` files and `AGENTS.md` are not loaded, so the agent
cannot widen its own permissions by editing them. Subagents run in the
worktree with the starting directory's project too.

While the conversation works in a worktree, Volt holds a shared lock on it, so
`worktree remove` and automatic reclamation wait. Background `bash` jobs and
`!` commands started there keep holding it after the conversation leaves,
until they finish, and so does a review started there. A subagent working there
holds it too, and can keep holding it once it finished: its conversation may stay
open for clients to view, until `worktree exit` closes it or the conversation that
started it closes. An `edit` or `write` that lands in the starting checkout instead
of the worktree says so in its result.

Entering a worktree another conversation uses, such as an open pull request
review, is allowed, and the result tells the agent that both share one checkout.
A subagent still open there counts as another conversation.

The daemon records which conversation created each managed worktree.
`worktree exit` removes the managed worktrees this conversation created: the
one it leaves, and any it moved away from earlier (entering another worktree
removes nothing). Each goes only when it has no changes (regenerable ignored
output such as `node_modules` does not count), nothing the
conversation started there is still running, and the agent did not pass
`keep: true`. A worktree with changes or running commands, one another
conversation (a fork of this one included) or the user created, and one Volt
does not manage are always kept; the result says which and why. Removal keeps
the branch.

Before it removes a worktree, `worktree exit` closes the conversation's finished
subagents there, including those its subagents started. Their logs stay, and
clients can still open them from the conversation. While one of them is running,
or a client is viewing one, none closes and the worktree stays; a later
`worktree exit` removes it. `worktree exit` waits up to 10 seconds for the
subagents in a worktree to close. If one has not finished by then, for example
because an extension's `session_shutdown` handler hangs, the worktree stays and
the result says so; a later `worktree exit` removes it once the subagent has
closed. If something else holds the worktree, such as a review open there, the
worktree stays too, and the result names the holder. A review or conversation
stays open until it has been idle with no client for the
[retention time](#retention-and-background).

A worktree the conversation created and never removed is not kept forever:
once the conversation is idle, `retention` (see Cleanup policies above)
reclaims it like any disposable checkout, when it is clean. The branch and its
commits stay, and resuming the conversation restores the checkout.

The move is recorded in the session, so resuming it, or navigating the session
tree, works in the worktree the branch recorded. The daemon restores the
checkout of a worktree the conversation created if retention reclaimed it
meanwhile. If the worktree is gone otherwise, the conversation works where it
started again and a notice says so to the agent and every client.

Extensions still see the starting directory as `ctx.cwd`.

## Optional: theme token push (experimental)

With `VOLT_HOST_THEME_TOKENS=1` in the daemon's environment (or
`settings.themeTokenPush` in `state.json`), the daemon shares its resolved
theme colors with phones in the `host_status` query's `theme` (hex color values
only — nothing path-like ever crosses the wire) and announces a theme change
with `changed{host}`. Off by default; clients that ignore the field are fully
supported.

## Troubleshooting

- `volt daemon start` and `restart` wait up to 60 seconds after spawning for
  local control readiness, returning sooner when ready or when the child exits.
  This is separate from phone transport readiness. If the wait expires with the
  child still alive, the command exits nonzero but leaves it running and reports
  its PID with “readiness unconfirmed.” Check `volt daemon status` and the reported
  log before retrying; slow source loading, or a new daemon waiting for a
  previous daemon's workers (up to 75 seconds), can delay the control endpoint.
- `volt daemon status --json` reports `remoteTransport.state` as `starting`,
  `ready`, `degraded`, or `unavailable`, plus a safe reason code/message and the
  wrapper version when discoverable. For managed relays, `relayCredential.state`
  reports relay access and `relayCredential.nextRefreshAt` the next automatic
  check. Both daemon and remote status exit nonzero unless phone transport is
  `ready` and managed relay access is not `expired`, `revoked`, or
  `revocation_pending`. An inactive Volt Pro subscription
  (`subscription_inactive`) pauses only relay connections, so it does not fail
  status, nor does relay access that is not set up (`unpaired`). The exception is that `volt daemon status` exits 0 when the build
  has no phone transport (`native_binding_missing`); local daemon
  workspace/client maintenance remains available while it is not ready.
- The TUI refuses to start because the daemon runs another Volt version → see
  [Version skew](#version-skew). The CLI (`volt daemon status`, `volt remote`)
  cannot use a daemon that speaks another control protocol either; run `volt
  daemon restart` after upgrading Volt.
- The daemon exits at start with code 7 → workers of a previous daemon are
  still running. Their pids are on the first line of each log in
  `~/.volt/agent/daemon/workers/`; wait for them to finish or stop them, then
  start the daemon again.
- A conversation misbehaves → read its worker's log (`volt daemon status`
  prints the path), or `volt daemon logs` for the daemon's side.
- `native_binding_missing` → reinstall without `--omit=optional` on a supported
  platform. Darwin x64 is intentionally local CLI/TUI only, and a standalone
  binary never bundles the binding: install Volt from npm to pair a phone.
- `endpoint_start_failed` → inspect `volt daemon logs`, fix the reported host
  issue, then restart the daemon.
- `host_storage_full` → free computer disk/quota capacity, then retry. Rejected
  handshakes do not create an in-memory authorization, and the phone keeps its
  saved pairing, selected agent, and transcript. The status stays until a
  pairing is next saved or the daemon restarts; a paired phone can reconnect
  meanwhile.
- `volt daemon status` reports that the daemon is not running → run `volt daemon
  start` and check `volt daemon logs`.
- Stale socket after a crash: `volt daemon start` probes the socket, unlinks
  it when dead, and rebinds.
- A second daemon for the same runtime and agent directory exits immediately.
  The installed and development daemons use separate endpoints.
- Phone shows an "in use" error (`conversation_in_use`): another phone opened
  the conversation, and its worker runs with tools outside this phone's
  persisted grant, so this phone cannot safely attach. Re-pair with a
  compatible grant, or let that conversation close. A
  `duplicate_conversation_connection` error instead means the same phone raced
  two connections and retries on its own.
- `conversation_locked` → another Volt process (for example `volt -p` or an SDK
  embedding) has the session open. Quit it there; interactive Volt and phones
  can attach to a session a worker hosts at any time.
- Full audit trail: `~/.volt/agent/daemon/audit.jsonl` records pairing,
  revocation, workers starting and exiting, relays, and daemon lifecycle for
  post-hoc review.

## Manual walk-away checklist

See [scripts/manual-walkaway.md](../scripts/manual-walkaway.md) for the full
end-to-end verification script (a TUI and a phone on one conversation,
quitting to the background and attaching again, a worker crash, and daemon
restart behavior).
