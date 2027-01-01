#!/usr/bin/env node
// Offline /review visual fixture. No AgentSession, credentials, host, or daemon is created, and no review runs.
// node scripts/review-ui-fixture.mjs new|options|picker|running|confirm|finished|findings [dark|light] [--print <cols>x<rows>]
// With --print it writes one frame as plain text and exits. Otherwise it runs the screen until Escape closes it.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const STATES = ["new", "options", "picker", "running", "confirm", "finished", "findings"];
const args = process.argv.slice(2);
const printAt = args.indexOf("--print");
const printSize = printAt === -1 ? undefined : /^(\d+)x(\d+)$/.exec(args[printAt + 1] ?? "");
if (printAt !== -1 && !printSize) throw new Error("--print takes a size, as in --print 80x30");
const [state = "new", themeName = "dark"] = printAt === -1 ? args : args.toSpliced(printAt, 2);
if (!STATES.includes(state)) throw new Error(`Unknown fixture: ${state}. One of ${STATES.join(", ")}.`);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const agent = (path) => resolve(root, "packages/coding-agent", path);
const jiti = createJiti(import.meta.url, { tsconfigPaths: resolve(root, "tsconfig.json") });
const { CURSOR_MARKER, ProcessTerminal, setKeybindings, Text, TuiAltScreen, VStack } = await jiti.import("@hansjm10/volt-tui");
const { initTheme } = await jiti.import(agent("src/core/theme/runtime.ts"));
const { KeybindingsManager } = await jiti.import(agent("src/core/keybindings.ts"));
const { reviewProgressSteps, reviewUsageDetail } = await jiti.import(agent("src/core/review-presentation.ts"));
const { ReviewScreenComponent } = await jiti.import(agent("src/modes/interactive/components/review-screen.ts"));
const { stripAnsi } = await jiti.import(agent("src/utils/ansi.ts"));
// The host the screen's tests drive it against.
const fx = await jiti.import(agent("test/review-screen-fixtures.ts"));

initTheme(themeName, true);
setKeybindings(new KeybindingsManager());

const components = "packages/coding-agent/src/modes/interactive/components";
const changed = (path, status, additions, deletions) => ({ path, status, additions, deletions });
const files = fx.reviewFiles(
	[
		changed(`${components}/review-screen.ts`, "added", 1480, 0),
		changed(`${components}/review-screen-views.ts`, "added", 820, 0),
		changed(`${components}/split-view.ts`, "added", 610, 0),
		changed("packages/coding-agent/src/modes/interactive/interactive-mode.ts", "modified", 140, 395),
		changed(`${components}/settings-selector.ts`, "modified", 190, 70),
		changed(`${components}/review-tools-selector.ts`, "deleted", 0, 131),
		changed("packages/coding-agent/src/core/review.ts", "modified", 44, 12),
	],
	14,
);
const location = (path, startLine, endLine, side = "head") => ({ path, side, startLine, endLine });

const backend = new fx.FakeReviewBackend();
backend.summary = {
	models: { review: "anthropic/claude-opus-5-6", verifier: "openai/gpt-6.2-sol" },
	tools: ["bash"],
	setup: "npm ci",
};
const branches = ["origin/main", "main", "origin/release/0.10", "feat/1334-review-permission", "fix/1363-probe"];
const commits = [
	{ value: "bfb7a7a2d", label: "add the review settings to /settings", description: "2 hours ago" },
	{ value: "dd96e97e3", label: "open /review on the Review screen", description: "5 hours ago" },
	{ value: "956e3c412", label: "add the Review screen component", description: "yesterday" },
];
backend.offered = {
	base: (prefix) => branches.filter((branch) => branch.startsWith(prefix)).map((value) => ({ value })),
	ref: (prefix) => commits.filter((commit) => commit.value.startsWith(prefix)),
	url: () => [{ value: "https://github.com/volt-hq/Volt/pull/2180", label: "#2180", description: "Current branch" }],
};
backend.engineList = [
	{
		id: "ext:swarm-review/swarm",
		name: "swarm",
		extension: "swarm-review",
		label: "Swarm",
		description: "Many reviewers in waves, their claims clustered by root cause.",
		cost: "Dozens of model sessions: much slower and costlier than the standard review.",
		targets: ["uncommitted", "branch", "branch_uncommitted", "commit", "pr"],
		remoteSafe: true,
		parameters: {
			type: "object",
			properties: { workers: { type: "integer", title: "Workers", minimum: 1, maximum: 32, default: 8 } },
		},
	},
];

// A finished review of the pull request, with three findings.
const target = { ...fx.reviewRun("pr-2180").target, description: "PR #2180", files };
const inspected = [
	...files.items.map((file) => file.path),
	...["review-screen", "review-screen-views", "split-view", "settings-selector", "dialog-chrome"].map(
		(name) => `packages/coding-agent/test/${name}.test.ts`,
	),
	"packages/coding-agent/docs/usage.md",
	"packages/tui/src/components/form.ts",
];
const usage = fx.reviewUsage({
	requests: 31,
	turns: 29,
	tokens: { input: 460_000, output: 23_000, cacheRead: 2_100_000, cacheWrite: 0 },
	estimatedCost: { input: 0.72, output: 0.31, cacheRead: 0.09, cacheWrite: 0, total: 1.12 },
});
const finished = fx.reviewRun("pr-2180", { target, usage, startedAt: fx.NOW - 900_000, endedAt: fx.NOW - 629_000 });
backend.runList = [finished];
backend.results.set(
	"pr-2180",
	fx.reviewResult("pr-2180", {
		target,
		usage,
		startedAt: finished.startedAt,
		endedAt: finished.endedAt,
		coverage: { ...fx.reviewResult("pr-2180").coverage, filesInspected: inspected },
		findings: [
			fx.reviewFinding("F1", {
				body: 'The confirmation opens with "Cancel review" selected, so a second press of the cancel key, or Enter by habit, discards a running review. Every destructive confirmation in /remote opens on the safe choice.',
				impact: "Minutes of model time are thrown away without a deliberate choice.",
				evidenceLocations: [
					location(`${components}/review-screen.ts`, 212, 240),
					location(`${components}/remote-control-screens.ts`, 195, 230, "base"),
				],
			}),
			fx.reviewFinding("F2", {
				priority: 2,
				status: "accepted",
				confidence: 0.74,
				title: "Base picker keeps a stale filter after the list reloads",
				body: "A completion that arrives after the text changed replaces the list for the newer text.",
				trigger: "Type a prefix, then delete it before the host answers.",
				impact: "The picker lists branches that do not match what is typed.",
				changeLocation: location(`${components}/review-screen.ts`, 836, 902),
			}),
			fx.reviewFinding("F3", {
				priority: 3,
				confidence: 0.6,
				title: "Usage estimate prints six decimals",
				body: "The estimate is formatted with the number's own precision.",
				trigger: "Finish a review whose estimate is not a round number.",
				impact: "The usage line is harder to read than it needs to be.",
				changeLocation: location("packages/coding-agent/src/core/review-presentation.ts", 88, 96),
			}),
		],
	}),
);

// A review of the branch that is verifying what it found.
if (["running", "confirm"].includes(state)) {
	const progress = { text: "Verifying 5 candidate findings", steps: reviewProgressSteps("verification") };
	const item = fx.reviewItem("branch", { title: "Review branch against origin/main", progress });
	const detail = reviewUsageDetail({
		revision: 1,
		updatedAt: fx.NOW,
		finalized: false,
		summary: fx.reviewUsage({ pendingRequests: 1 }),
		attempts: [],
	});
	backend.views = [
		fx.reviewView(item, { startedAt: fx.NOW - 134_000, live: { kind: "work", workId: "branch", progress, detail } }),
	];
	backend.fileLists.set("branch", files);
	backend.tails.set("branch", {
		text: "snapshot: 14 files captured\ndiscovery pass 1: 5 candidates\nverification pass 1: checking F1\n",
		truncated: false,
		partial: false,
		final: false,
	});
	// A cancelled review ends, as the host's does.
	backend.cancel = async (workId) => {
		backend.views = backend.views.map((view) =>
			view.item.workId === workId
				? fx.reviewView({ ...view.item, outcome: "cancelled", progress: undefined }, { ...view, finishedAt: now() })
				: view,
		);
		backend.changed();
	};
}

const startedAt = Date.now();
const now = () => (printSize ? fx.NOW : fx.NOW + Date.now() - startedAt);
const tui = printSize ? undefined : new TuiAltScreen(new ProcessTerminal());
const status = new Text(`Offline fixture: ${state}`, 1, 0);
const say = (message) => {
	status.setText(message);
	tui?.requestRender();
};
const close = () => {
	tui?.stop({ preserveScreen: true });
	process.exit(0);
};
const [cols, rows] = printSize ? [Number(printSize[1]), Number(printSize[2])] : [0, 0];
const reviewId = { running: "branch", confirm: "branch", finished: "pr-2180", findings: "pr-2180" }[state];
const screen = new ReviewScreenComponent({
	backend,
	// The status line under the screen takes a row.
	getTerminalRows: () => (tui ? tui.terminal.rows - 1 : rows),
	requestRender: () => tui?.requestRender(),
	showStatus: say,
	onOpenFindings: (runId, findingIds) => say(`Would open a conversation on ${runId} for ${findingIds.join(", ")}`),
	onOpenSettings: async () => say("Would open /settings on Review"),
	onClose: close,
	now,
	...(reviewId ? { reviewId } : {}),
});
await screen.start();

// The keys that lead to the state, as a user presses them. A frame is drawn before each, since keys act on what
// shows, and what a frame asks the host for is given time to arrive.
const [TAB, ENTER, DOWN, RIGHT, CTRL_K] = ["\t", "\r", "\x1b[B", "\x1b[C", "\x0b"];
const width = () => (tui ? tui.terminal.columns : cols);
const settle = () => new Promise((done) => setTimeout(done, 20));
const draw = async () => {
	await settle();
	const frame = screen.render(width());
	await settle();
	return frame;
};
// Too narrow for both panes, the list shows alone and Enter opens its row.
const split = stripAnsi((await draw()).lines[0] ?? "").includes("┬");
const open = split ? [] : [ENTER];
const keys = {
	options: [split ? TAB : ENTER, DOWN, RIGHT],
	picker: [split ? TAB : ENTER, ENTER],
	running: open,
	confirm: [...open, CTRL_K],
	finished: open,
	findings: [...open, ENTER],
}[state];
for (const key of keys ?? []) {
	screen.handleInput(key);
	await draw();
}

if (printSize) {
	const frame = screen.render(cols);
	console.log(frame.lines.map((line) => stripAnsi(line.replaceAll(CURSOR_MARKER, "")).trimEnd()).join("\n"));
	screen.dispose();
	process.exit(0);
}
tui.setLayoutRoot(
	new VStack([
		{ component: screen, grow: 1, shrink: 1, minSize: 0 },
		{ component: status, basis: "auto" },
	]),
);
tui.setFocus(screen);
tui.start();
process.on("SIGTERM", close);
