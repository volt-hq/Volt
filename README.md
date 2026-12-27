# <img src="site/public/volt-mark.svg" alt="" width="20"> Volt

**Volt is an open-source AI coding agent for your terminal.** The CLI reads your code, edits files, and runs commands on your computer. You choose the model.

You can start a code review at your desk and pick up the same conversation [on your iPhone](#continue-from-your-iphone). The companion app isn’t on the App Store yet.

[**Watch the demo (27s)**](https://volt-cli.dev/media/volt-terminal-to-iphone.mp4) · [Quickstart](https://volt-cli.dev/docs/quickstart/) · [Documentation](https://volt-cli.dev/docs/) · [Releases](https://github.com/volt-hq/Volt/releases) · [Roadmap](https://github.com/orgs/volt-hq/projects/1) · [Website](https://volt-cli.dev/)

## Install and start

With **Node.js 22.19 or newer**, run this in a project you trust:

```bash
npm install -g --ignore-scripts @hansjm10/volt-coding-agent
volt
```

Run `/login` to connect a [subscription](https://volt-cli.dev/docs/subscriptions/) or [API key](https://volt-cli.dev/docs/providers/#api-keys), then `/model` to pick a model. Volt supports ChatGPT Plus and Pro, GitHub Copilot, and Claude Pro and Max. Anthropic bills Claude subscription requests through Volt as extra usage.

<p align="center"><a href="https://volt-cli.dev/media/volt-terminal-to-iphone.mp4" title="Watch the terminal-to-iPhone demo (27 seconds, MP4)"><img src="packages/coding-agent/docs/images/interactive-mode.png" alt="Volt runs node check.js, fixes how slug.js handles accented letters, and reruns the tests. All three pass." width="720"></a></p>
<p align="center"><em>Volt 0.9.2 fixing a failing test in a sample project. A scripted demo provider drives the session.</em></p>

## What Volt includes

- **Plan a change.** Use [Plan mode](packages/coding-agent/README.md#plan-mode) to research the code and approve a plan before Volt edits files.
- **Review a diff.** Run [`/review`](https://volt-cli.dev/docs/usage/#code-review) on local changes, a branch, a commit, or a pull request. Volt checks each finding independently.
- **Try another approach.** Use [`/tree`](https://volt-cli.dev/docs/sessions/#branching-with-tree) to go back to an earlier message and branch without losing the original conversation.
- **Work in parallel.** Give [subagents](https://volt-cli.dev/docs/usage/#subagents-mvp) separate tasks and use `/work` to inspect them and [background jobs](https://volt-cli.dev/docs/usage/#background-jobs).

Volt also supports [language servers (LSP)](https://volt-cli.dev/docs/lsp/), [MCP servers](https://volt-cli.dev/docs/mcp/), [TypeScript extensions](https://volt-cli.dev/docs/extensions/), and [skills](https://volt-cli.dev/docs/skills/). To embed Volt in another application, see the [SDK](https://volt-cli.dev/docs/sdk/) and [RPC](https://volt-cli.dev/docs/rpc/) guides.

## Continue from your iPhone

Interactive sessions run in a background daemon on your computer. A paired iPhone can join the session that’s open in your terminal. Tools run on your computer, where your provider credentials are stored. The phone receives the conversation over an encrypted connection, and model requests go to your chosen provider.

<p align="center">
<img src="packages/coding-agent/docs/images/shared-session-phone.png" alt="Volt on an iPhone shows three passing slug tests and a follow-up about accented letters in the Accented slugs session." width="169">
<img src="packages/coding-agent/docs/images/shared-session-terminal.png" alt="The Volt terminal shows the same test results and the question sent from the phone. The footer reads [phone 1]." width="580">
</p>
<p align="center"><em>The tests ran on the computer. The follow-up came from the iPhone. The phone count in the terminal footer shows the phone is connected.</em></p>

With the companion app installed, open `/remote` in Volt, register the project, and scan the pairing QR code. Keep your computer awake and online. [Continue a coding session on your iPhone](https://volt-cli.dev/docs/iphone/) covers pairing, reconnecting, and troubleshooting.

Phone access requires the npm install above with optional dependencies enabled. [Standalone executables](packages/coding-agent/BINARY-CAPABILITIES.md) and Intel Macs support local sessions only. Direct and self-hosted connections are separate from Volt Pro’s managed relay and notifications. See the [privacy policy](https://volt-cli.dev/privacy/) and [terms](https://volt-cli.dev/terms/).

## Safety

Volt runs with the permissions of the account that launches it. Project trust, tool allowlists, Plan mode, and remote grants control specific capabilities; they are **not an operating-system sandbox**. Local tools and trusted extensions can modify files, run processes, and access credentials available to that account.

Pair only devices you control. A phone driving a conversation opened in the terminal uses that conversation's local tool set. Use a container or VM when you need filesystem, process, or network isolation.

See [Security](packages/coding-agent/docs/security.md) and [Containerization](packages/coding-agent/docs/containerization.md). Report vulnerabilities privately using [SECURITY.md](SECURITY.md).

## Repository layout

This repository contains the open-source CLI, host daemon, shared libraries, website, and service code. The native iOS companion app is maintained separately; its source is not included here.

| Package | Description |
|---------|-------------|
| **[@hansjm10/volt-coding-agent](packages/coding-agent)** | Coding agent CLI, host daemon, SDK, and RPC integration |
| **[@hansjm10/volt-agent-core](packages/agent)** | Agent runtime with tool calling and state management |
| **[@hansjm10/volt-protocol](packages/protocol)** | Conversation log, wire frame, and `UiNode` schemas, and the protocol contract artifact |
| **[@hansjm10/volt-ai](packages/ai)** | Unified multi-provider LLM API |
| **[@hansjm10/volt-tui](packages/tui)** | Terminal UI library with differential rendering |

## Development

```bash
npm install -g npm@11.17.0 --ignore-scripts
npm install --ignore-scripts  # Install dependencies without lifecycle scripts
npm run check                 # Lint, format, and type check
./volt-test.sh                # Run Volt from source
```

Run only affected tests for local changes; docs-only updates need relevant link, example, and metadata checks. See [CONTRIBUTING.md](CONTRIBUTING.md) for focused test commands and [AGENTS.md](AGENTS.md) for project-specific rules.

On Windows, use `./volt-test.ps1` or `volt-test.bat`. See [Development](packages/coding-agent/docs/development.md) for setup details.

## Supply chain

We treat npm dependency changes as reviewed code changes.

- Direct external dependencies are pinned to exact versions. Internal workspace packages remain version-ranged.
- Development, CI, and release dependency resolution use exact npm 11.17.0 (`packageManager` plus erroring `devEngines`).
- `.npmrc` sets `save-exact=true` and `min-release-age=2`. Only Volt's self-packaged `@hansjm10/volt-iroh*` and `@hansjm10/volt-image*` families bypass that age quarantine; third-party releases do not.
- `package-lock.json` is the dependency ground truth. Pre-commit blocks accidental lockfile commits unless `VOLT_ALLOW_LOCKFILE_CHANGE=1` is set.
- `npm run check` verifies pinned direct deps, native TypeScript import compatibility, and the generated coding-agent shrinkwrap.
- The published CLI package includes `packages/coding-agent/npm-shrinkwrap.json`, generated from the root lockfile, to pin transitive deps for npm users. The exact `@hansjm10/volt-iroh` wrapper is required; its selected native platform binding remains optional. Installing with `--omit=optional` leaves phone transport unavailable.
- Local release installs, documented npm installs, and `volt update --self` use `--ignore-scripts` where supported.

## Origins and license

Volt is maintained and distributed by [Jordan Hans](https://github.com/hansjm10). It is derived from [Mario Zechner's Pi project](https://github.com/earendil-works/pi) under the MIT License. [Why I Forked Pi to Build Volt](https://volt-cli.dev/blog/why-i-forked-pi-to-build-volt/) explains the project's origins and terminal-to-phone direction.

Volt preserves the copyright and license notices for Pi and other incorporated open-source software. See [LICENSE](LICENSE) and [THIRD-PARTY-NOTICES.md](packages/coding-agent/THIRD-PARTY-NOTICES.md).

Volt's Git history restarts at the beginning of its architecture rewrite. The full earlier history, including the Pi history Volt was built from, remains available at the [`legacy/main`](https://github.com/volt-hq/Volt/tree/legacy/main) tag.
