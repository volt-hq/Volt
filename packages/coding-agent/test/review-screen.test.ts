/**
 * The Review screen (`components/review-screen.ts`) against a fake host: what it draws, and what it asks the host
 * for, as a review is described, started, followed, and its findings acted on.
 */

import type { IntentOption, RpcCatalogModel, RpcReviewEngine } from "@hansjm10/volt-protocol";
import {
	CURSOR_MARKER,
	inlineButtonAt,
	type MouseWheelEvent,
	type RenderFrame,
	setKeybindings,
	visibleWidth,
} from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { IntentCommand } from "../src/client/intent-command.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { reviewProgressSteps, reviewUsageDetail } from "../src/core/review-presentation.ts";
import { initTheme } from "../src/core/theme/runtime.ts";
import { ReviewScreenComponent } from "../src/modes/interactive/components/review-screen.ts";
import type {
	ReviewResult,
	ReviewRunDescriptor,
	ReviewSettingsSummary,
} from "../src/modes/interactive/components/review-screen-backend.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import {
	FakeReviewBackend,
	NOW,
	reviewCommand,
	reviewFiles,
	reviewFinding,
	reviewItem,
	reviewResult,
	reviewRun,
	reviewUsage,
	reviewView,
} from "./review-screen-fixtures.ts";

const ENTER = "\r";
const ESC = "\x1b";
const TAB = "\t";
const SHIFT_TAB = "\x1b[Z";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";
const SPACE = " ";
const CTRL_K = "\x0b";

const WIDE = 110;
const NARROW = 80;
const ROWS = 40;

const swarm: RpcReviewEngine = {
	id: "ext:swarm-review/swarm",
	name: "swarm",
	extension: "swarm-review",
	label: "Swarm",
	description: "Many reviewers in waves.",
	cost: "Much slower than standard.",
	targets: ["uncommitted", "branch", "branch_uncommitted"],
	remoteSafe: false,
	parameters: {
		type: "object",
		properties: { workers: { type: "integer", title: "Workers", minimum: 1, maximum: 32, default: 30 } },
	},
};
const BRANCHES = ["main", "next", "origin/next", "feat/review-screen"];
const COMMITS: IntentOption[] = [
	{ value: "adbf44d", label: "report review stages", description: "2 hours ago" },
	{ value: "f1d055f", label: "split view", description: "5 hours ago" },
];
const PULL_REQUEST: IntentOption = {
	value: "https://github.com/volt-hq/Volt/pull/2180",
	label: "#2180 — Review screen",
	description: "Current branch",
};

beforeEach(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});

const settle = (): Promise<void> => new Promise((done) => setImmediate(done));

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((onResolve, onReject) => {
		resolve = onResolve;
		reject = onReject;
	});
	return { promise, resolve, reject };
}

function plain(frame: RenderFrame): string[] {
	return frame.lines.map((line) => stripAnsi(line.replaceAll(CURSOR_MARKER, "")));
}

/** Where a bordered frame's footer starts: the last rule across it. */
function footerStart(lines: readonly string[]): number {
	return lines.map((line) => line.startsWith("├")).lastIndexOf(true);
}

/** The panes of each body row of a bordered frame, with runs of spaces as two. */
function panes(lines: readonly string[]): string[][] {
	return lines.slice(1, footerStart(lines)).map((line) =>
		line
			.split("│")
			.slice(1, -1)
			.map((pane) => pane.trim().replace(/ {2,}/g, "  ")),
	);
}

/** The rows of the rail, or of the one pane a narrow frame or a dialog has. */
function rail(lines: readonly string[]): string[] {
	return panes(lines)
		.map((row) => row[0] ?? "")
		.filter((text) => text !== "");
}

/** The rows of the inspector: the second pane of a wide frame. */
function inspector(lines: readonly string[]): string[] {
	return panes(lines)
		.map((row) => row[1] ?? "")
		.filter((text) => text !== "");
}

/** The footer's items, each as its key and its label. */
function footer(lines: readonly string[]): string[] {
	const text = lines.slice(footerStart(lines) + 1, -1).join(" ");
	return [...text.matchAll(/\[ (.+?) \]/g)].map((match) => match[1]!);
}

const title = (lines: readonly string[]): string => /^╭─ (.+?) ─/.exec(lines[0]!)?.[1] ?? "";
const badge = (lines: readonly string[]): string => /─ ([^─┬]+) ─╮$/.exec(lines[0]!)?.[1] ?? "";

/** The command the new-review inspector says starts the same review: its last block, on as many rows as it takes. */
function command(lines: readonly string[]): string | undefined {
	const rows = inspector(lines);
	const heading = rows.indexOf("COMMAND");
	return heading === -1 ? undefined : rows.slice(heading + 1).join(" ");
}

interface MountOptions {
	readonly setup?: (backend: FakeReviewBackend) => void;
	readonly width?: number;
	readonly height?: number;
	readonly reviewId?: string;
}

/** A Review screen on a fake host, with what it told its owner. */
class Harness {
	readonly backend = new FakeReviewBackend();
	readonly statuses: string[] = [];
	readonly opened: Array<{ runId: string; ids: readonly string[] }> = [];
	/** One per opening of the review settings: calling it closes them. */
	readonly settingsOpen: Array<() => void> = [];
	closed = 0;
	renders = 0;
	onRenderRequest?: () => void;
	width: number;
	height: number;
	readonly screen: ReviewScreenComponent;

	constructor(options: MountOptions) {
		this.width = options.width ?? WIDE;
		this.height = options.height ?? ROWS;
		this.backend.summary = { models: { review: "anthropic/claude-opus", verifier: null }, tools: ["bash"] };
		this.backend.offered = {
			base: (prefix) => BRANCHES.filter((branch) => branch.startsWith(prefix)).map((value) => ({ value })),
			ref: (prefix) => COMMITS.filter((commit) => commit.value.startsWith(prefix)),
		};
		options.setup?.(this.backend);
		this.screen = new ReviewScreenComponent({
			backend: this.backend,
			getTerminalRows: () => this.height,
			requestRender: () => {
				this.renders++;
				this.onRenderRequest?.();
			},
			showStatus: (message) => {
				this.statuses.push(message);
			},
			onOpenFindings: (runId, ids) => {
				this.opened.push({ runId, ids });
			},
			onOpenSettings: () =>
				new Promise<void>((done) => {
					this.settingsOpen.push(done);
				}),
			onClose: () => {
				this.closed++;
			},
			now: () => NOW,
			...(options.reviewId === undefined ? {} : { reviewId: options.reviewId }),
		});
	}

	frame(): RenderFrame {
		return this.screen.render(this.width);
	}

	lines(): string[] {
		return plain(this.frame());
	}

	/** Send keys one at a time, as a terminal does: each after a frame, and each given time to be answered. */
	async keys(...keys: string[]): Promise<void> {
		for (const key of keys) {
			this.frame();
			this.screen.handleInput(key);
			await settle();
		}
	}

	async type(text: string): Promise<void> {
		await this.keys(...text);
	}

	/** Press the first button in the frame that is drawn at `label`. */
	async press(label: string): Promise<void> {
		const frame = this.frame();
		const lines = plain(frame);
		for (const [y, line] of lines.entries()) {
			for (let at = line.indexOf(label); at !== -1; at = line.indexOf(label, at + 1)) {
				const button = inlineButtonAt(frame, visibleWidth(line.slice(0, at)), y);
				if (!button) continue;
				button.onPress();
				await settle();
				return;
			}
		}
		throw new Error(`Nothing to press at "${label}":\n${lines.join("\n")}`);
	}
}

const mounted: Harness[] = [];

/** A screen that has not read anything yet. */
function unstarted(options: MountOptions = {}): Harness {
	const harness = new Harness(options);
	mounted.push(harness);
	return harness;
}

/** A screen that has read what it shows and drawn its first frame, as one the TUI mounted has. */
async function mount(options: MountOptions = {}): Promise<Harness> {
	const harness = unstarted(options);
	await harness.screen.start();
	harness.frame();
	await settle();
	return harness;
}

afterEach(() => {
	for (const harness of mounted.splice(0)) harness.screen.dispose();
	vi.useRealTimers();
});

/** A review of a pull request that completed with the fixtures' three findings. */
function finished(backend: FakeReviewBackend, runId = "run-1", overrides: Partial<ReviewRunDescriptor> = {}): void {
	const run = reviewRun(runId, { ...overrides, target: { ...reviewRun(runId).target, description: "PR #2180" } });
	backend.runList = [run, ...backend.runList];
	const { findingsCount: _count, ...described } = run;
	backend.results.set(runId, reviewResult(runId, described));
}

/** A review that has run for 2m 14s and is verifying, with its usage, files and output. */
function running(backend: FakeReviewBackend, workId = "run-2"): void {
	const progress = { text: "Verifying 4 candidate findings", steps: reviewProgressSteps("verification") };
	backend.views = [
		reviewView(reviewItem(workId, { title: "Review branch against origin/main", progress }), {
			startedAt: NOW - 134_000,
			live: {
				kind: "work",
				workId,
				progress,
				detail: reviewUsageDetail({
					revision: 1,
					updatedAt: NOW,
					finalized: false,
					summary: reviewUsage({ pendingRequests: 1 }),
					attempts: [],
				}),
			},
		}),
		...backend.views,
	];
	backend.fileLists.set(workId, reviewFiles(undefined, 14));
	backend.tails.set(workId, {
		text: "discovery pass 1\nverification pass 1\n",
		truncated: false,
		partial: false,
		final: false,
	});
}

/** The host's account of review `workId` having completed with one finding. */
function complete(backend: FakeReviewBackend, workId: string): void {
	const item = reviewItem(workId, {
		outcome: "completed",
		title: "Review branch against origin/main",
		progress: { steps: reviewProgressSteps("finished", { presented: true }) },
	});
	backend.views = [
		reviewView(item, { startedAt: NOW - 134_000, finishedAt: NOW }),
		...backend.views.filter((view) => view.item.workId !== workId),
	];
	backend.runList = [
		reviewRun(workId, { startedAt: NOW - 134_000, endedAt: NOW, findingsCount: 1 }),
		...backend.runList,
	];
	backend.results.set(workId, reviewResult(workId, { findings: [reviewFinding("F1")] }));
}

describe("a new review", () => {
	test("opens on the branch, with the conversation's reviews under the targets", async () => {
		const h = await mount({ setup: (backend) => finished(backend) });
		const lines = h.lines();
		expect(title(lines)).toBe("Review");
		// The built-in review runs on the review model.
		expect(badge(lines)).toBe("Standard · claude-opus");
		expect(rail(lines)).toEqual([
			"NEW REVIEW",
			"› Branch vs base  auto",
			"Branch + uncommitted  auto",
			"Uncommitted changes",
			"Pull request…",
			"Commit…",
			"THIS CONVERSATION (1)",
			expect.stringMatching(/ PR #2180 {2}3 findings$/),
		]);
		expect(inspector(lines)).toEqual([
			"Branch against base",
			"The commits on this branch that the base does not have. Uncommitted",
			"changes are left out.",
			"TARGET",
			"Base  auto-detected",
			"OPTIONS",
			"Focus",
			"Scope",
			"Effort  standard",
			"Include optional findings  [x]",
			"Scope mode  incremental",
			"[ Start review ] [ Close ]",
			"FROM REVIEW SETTINGS",
			"Models: anthropic/claude-opus, verified by the same model",
			"Tools: bash",
			"COMMAND",
			"/review branch",
		]);
		expect(footer(lines)).toEqual(["Enter Start review", "Tab Options", "s Review settings", "Escape Close"]);
	});

	test("shows at once, and gains the options and the branch's pull request as the host answers", async () => {
		const grammar = deferred<void>();
		const pullRequest = deferred<readonly IntentOption[]>();
		const h = unstarted({
			setup: (backend) => {
				const loadCommand = backend.loadCommand.bind(backend);
				backend.loadCommand = async () => {
					await grammar.promise;
					return loadCommand();
				};
				backend.offered.url = () => pullRequest.promise;
			},
		});
		const starting = h.screen.start();
		await settle();

		let lines = h.lines();
		expect(rail(lines)).not.toContainEqual(expect.stringContaining("Current PR"));
		expect(inspector(lines)).toContain("Reading the review options…");
		// Nothing can start before the host said what a review takes.
		expect(footer(lines)).toEqual(["Tab Options", "s Review settings", "Escape Close"]);
		await h.keys(ENTER);
		expect(h.backend.started).toEqual([]);

		grammar.resolve();
		pullRequest.resolve([PULL_REQUEST]);
		await starting;
		await h.press("Branch vs base");
		lines = h.lines();
		expect(rail(lines)).toContain("Current PR  #2180");
		expect(inspector(lines)).toContain("Effort  standard");
		expect(footer(lines)[0]).toBe("Enter Start review");
	});

	test("says why when the host has no review command", async () => {
		const h = await mount({
			setup: (backend) => {
				backend.command = new Error("This host declares no \x1b[31mreview\x1b[0m command.");
			},
		});
		const lines = h.lines();
		expect(inspector(lines)).toContain("This host declares no review command.");
		expect(inspector(lines)).not.toContain("[ Start review ] [ Close ]");
		expect(command(lines)).toBeUndefined();
		await h.keys(ENTER);
		expect(h.backend.started).toEqual([]);
	});

	test("shows the command an option change makes, and keeps a letter for the field it is typed into", async () => {
		const h = await mount();
		await h.press("Uncommitted changes");
		expect(command(h.lines())).toBe("/review uncommitted");

		await h.keys(TAB);
		await h.type("sso");
		let lines = h.lines();
		expect(inspector(lines)).toContain("› Focus  sso");
		expect(command(lines)).toBe("/review uncommitted --focus sso");
		// `s` and `o` are shortcuts of the screen, which the form's text comes before.
		expect(h.settingsOpen).toHaveLength(0);
		expect(footer(lines)).toEqual(["Escape Close"]);

		await h.keys(DOWN, DOWN, RIGHT, DOWN, SPACE, DOWN, RIGHT);
		lines = h.lines();
		expect(inspector(lines)).toEqual(
			expect.arrayContaining(["Effort  high", "Include optional findings  [ ]", "› Scope mode  ‹ full ›"]),
		);
		expect(command(lines)).toBe("/review uncommitted --focus sso --effort high --include-optional=false --full");
	});

	test("offers the host's engines for the target, and the chosen engine's own options", async () => {
		const h = await mount({
			setup: (backend) => {
				backend.engineList = [swarm];
			},
		});
		expect(inspector(h.lines())).toContain("Engine  Standard");

		// The base row, then the form's first field.
		await h.keys(TAB, TAB, RIGHT);
		let lines = h.lines();
		expect(badge(lines)).toBe("Swarm");
		expect(inspector(lines)).toEqual(expect.arrayContaining(["› Engine  ‹ Swarm ›", "Workers  30"]));
		// What the engine is and costs, under the field that chooses it.
		expect(inspector(lines).join(" ")).toContain("Many reviewers in waves. Much slower than standard.");
		expect(command(lines)).toBe("/review branch --engine swarm");

		// A commit is not among the engine's targets: it runs on the built-in review, with no engine to choose.
		await h.press("Commit…");
		lines = h.lines();
		expect(badge(lines)).toBe("Standard · claude-opus");
		expect(inspector(lines).join("\n")).not.toMatch(/Engine|Workers/);

		// The choice stands for the targets it can review.
		await h.press("Uncommitted changes");
		lines = h.lines();
		expect(inspector(lines)).toEqual(expect.arrayContaining(["Engine  Swarm", "Workers  30"]));
		expect(command(lines)).toBe("/review uncommitted --engine swarm");
	});

	test("opens on the engine the reviewEngine setting names, until another is chosen", async () => {
		const h = await mount({
			setup: (backend) => {
				backend.engineList = [swarm];
				backend.summary = { ...backend.summary, engine: "swarm" };
			},
		});
		let lines = h.lines();
		expect(badge(lines)).toBe("Swarm");
		expect(command(lines)).toBe("/review branch --engine swarm");

		await h.keys(TAB, TAB, LEFT);
		lines = h.lines();
		expect(badge(lines)).toBe("Standard · claude-opus");
		expect(command(lines)).toBe("/review branch");
		await h.press("Uncommitted changes");
		expect(inspector(h.lines())).toContain("Engine  Standard");
	});

	test("says so while the reviewEngine setting names an engine the host does not offer", async () => {
		const h = await mount({
			setup: (backend) => {
				backend.engineList = [swarm];
				backend.summary = { ...backend.summary, engine: "gone" };
				finished(backend);
			},
		});
		const shown = (): string => inspector(h.lines()).join(" ");
		const warning =
			'The reviewEngine setting names "gone", which this host does not offer. Reviews start on the standard engine.';
		expect(shown()).toContain(warning);
		expect(inspector(h.lines())).toContain("Engine  Standard");

		// It is about new reviews, whatever they are of, and not about a review that ran.
		await h.press("Uncommitted changes");
		expect(shown()).toContain(warning);
		await h.press("PR #2180");
		expect(shown()).not.toContain("reviewEngine");

		// Choosing an engine answers it.
		await h.press("Uncommitted changes");
		await h.keys(TAB, RIGHT);
		expect(inspector(h.lines())).toContain("› Engine  ‹ Swarm ›");
		expect(shown()).not.toContain("reviewEngine");
	});

	test("reads the host's models only for an engine with an option that names one", async () => {
		const plainEngine = await mount({
			setup: (backend) => {
				backend.engineList = [swarm];
				vi.spyOn(backend, "models");
			},
		});
		expect(plainEngine.backend.models).not.toHaveBeenCalled();

		const h = await mount({
			setup: (backend) => {
				backend.engineList = [
					{
						...swarm,
						parameters: {
							type: "object",
							properties: { model: { type: "string", title: "Worker model", maxLength: 100, format: "model" } },
						},
					},
				];
				backend.modelList = [{ provider: "openai", id: "gpt" }] as RpcCatalogModel[];
				backend.summary = { ...backend.summary, engine: "swarm" };
				vi.spyOn(backend, "models");
			},
		});
		expect(h.backend.models).toHaveBeenCalledTimes(1);
		// The base row, the engine, then down the review's five options to the engine's own.
		await h.keys(TAB, TAB, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, RIGHT);
		const lines = h.lines();
		expect(inspector(lines)).toContain("› Worker model  ‹ openai/gpt ›");
		expect(command(lines)).toBe("/review branch --engine swarm --model openai/gpt");
	});
});

describe("a target's parameter", () => {
	test("is picked from the host's list, which the typed text narrows by asking the host again", async () => {
		const h = await mount();
		await h.keys(TAB);
		expect(inspector(h.lines())).toContain("› Base  auto-detected");
		expect(footer(h.lines())).toEqual(["Enter Change base", "s Review settings", "Escape Close"]);

		await h.keys(ENTER);
		let lines = h.lines();
		expect(title(lines)).toBe("Review › Base branch");
		expect(badge(lines)).toBe("4");
		// The host's order, under the choice of none, which is what stands.
		expect(rail(lines).slice(-5)).toEqual([
			"→ auto-detected  The repository's default branch, as the host finds it.",
			"main",
			"next",
			"origin/next",
			"feat/review-screen",
		]);
		expect(footer(lines)).toEqual(["Enter Select", "Escape Back"]);
		expect(h.backend.completionsAsked).toContainEqual({ field: "base", prefix: "" });

		await h.type("n");
		lines = h.lines();
		expect(h.backend.completionsAsked.at(-1)).toEqual({ field: "base", prefix: "n" });
		expect(badge(lines)).toBe("1");
		expect(rail(lines).slice(-2)).toEqual(["> n", "→ next"]);

		await h.keys(ENTER);
		lines = h.lines();
		expect(title(lines)).toBe("Review");
		// Both reviews of the branch are against the one base.
		expect(rail(lines)).toEqual(expect.arrayContaining(["▸ Branch vs base  next", "Branch + uncommitted  next"]));
		expect(inspector(lines)).toContain("› Base  next");
		expect(command(lines)).toBe("/review branch next");
	});

	test("opens on what is chosen, and is given up by choosing none", async () => {
		const h = await mount();
		await h.keys(TAB, ENTER, DOWN, DOWN, ENTER);
		expect(command(h.lines())).toBe("/review branch next");

		await h.keys(ENTER);
		expect(rail(h.lines())).toContain("→ next");
		await h.keys(UP, UP, ENTER);
		const lines = h.lines();
		expect(inspector(lines)).toContain("› Base  auto-detected");
		expect(command(lines)).toBe("/review branch");
	});

	test("is the typed text when the host lists nothing for it", async () => {
		const h = await mount();
		await h.keys(TAB, ENTER);
		await h.type("v9");
		const lines = h.lines();
		expect(badge(lines)).toBe("0");
		expect(rail(lines)).toContain("No branch starts with that. Enter uses it as typed.");
		await h.keys(ENTER);
		expect(command(h.lines())).toBe("/review branch v9");
	});

	test("stays as it was when the picker is left", async () => {
		const h = await mount();
		await h.keys(TAB, ENTER);
		await h.type("n");
		await h.keys(ESC);
		const lines = h.lines();
		expect(title(lines)).toBe("Review");
		expect(h.closed).toBe(0);
		expect(inspector(lines)).toContain("› Base  auto-detected");
	});

	test("is typed for a pull request, which the host lists none of", async () => {
		const h = await mount();
		await h.press("Pull request…");
		expect(inspector(h.lines())).toContain("Number  the current branch's");
		expect(command(h.lines())).toBe("/review pr");

		await h.keys(TAB, ENTER);
		let lines = h.lines();
		expect(title(lines)).toBe("Review › Pull request");
		expect(badge(lines)).toBe("");
		await h.type("#2180");
		await h.keys(ENTER);
		lines = h.lines();
		expect(rail(lines)).toContain("▸ Pull request…  #2180");
		expect(command(lines)).toBe("/review pr 2180");
		expect(h.backend.completionsAsked.map((asked) => asked.field)).not.toContain("number");

		// Without a number it is the branch's own again.
		await h.keys(ENTER, "\x15", ENTER);
		expect(command(h.lines())).toBe("/review pr");
	});

	test("keeps the list of the text as it stands when an earlier answer lands late", async () => {
		const answers = new Map<string, ReturnType<typeof deferred<readonly IntentOption[]>>>();
		const h = await mount({
			setup: (backend) => {
				backend.offered.base = (prefix) => {
					const answer = deferred<readonly IntentOption[]>();
					answers.set(prefix, answer);
					return answer.promise;
				};
			},
		});
		await h.keys(TAB, ENTER);
		expect(rail(h.lines())).toContain("Reading the branches…");
		answers.get("")!.resolve([{ value: "main" }, { value: "origin/next" }]);
		await settle();
		await h.type("or");
		answers.get("or")!.resolve([]);
		await settle();
		answers.get("o")!.resolve([{ value: "origin/next" }]);
		await settle();

		const lines = h.lines();
		expect(badge(lines)).toBe("0");
		expect(rail(lines).join("\n")).not.toContain("origin/next");
		await h.keys(ENTER);
		expect(command(h.lines())).toBe("/review branch or");
	});
});

describe("starting a review", () => {
	test("from the rail sends the target as shown, and selects the review the host started", async () => {
		const h = await mount();
		await h.press("Uncommitted changes");
		await h.keys(ENTER);

		expect(h.backend.started).toEqual([{ input: { target: "uncommitted" } }]);
		expect(h.statuses).toEqual(["Equivalent command: /review uncommitted"]);
		const lines = h.lines();
		expect(badge(lines)).toBe("running");
		expect(rail(lines)).toContainEqual(expect.stringMatching(/^› \S+ Branch feat\/review-s… running$/));
		expect(rail(lines)).toContain("THIS CONVERSATION (1)");
		expect(footer(lines)).toEqual(["Ctrl+K Cancel review", "o Output", "s Review settings", "Escape Close"]);
		expect(h.closed).toBe(0);
	});

	test("sends the options that changed, and opens the next form with all but the focus and the scope", async () => {
		const h = await mount();
		await h.press("Uncommitted changes");
		await h.keys(TAB);
		await h.type("auth");
		// Confirm in a field starts the review, as the form's own button does.
		await h.keys(DOWN, DOWN, RIGHT, DOWN, SPACE, ENTER);

		expect(h.backend.started).toEqual([
			{ input: { target: "uncommitted", focus: "auth", effort: "high", includeOptional: false } },
		]);
		expect(h.statuses).toEqual([
			"Equivalent command: /review uncommitted --focus auth --effort high --include-optional=false",
		]);
		expect(h.backend.remembered).toEqual({ standard: { effort: "high", includeOptional: false } });

		await h.press("Uncommitted changes");
		const lines = h.lines();
		expect(inspector(lines)).toEqual(
			expect.arrayContaining(["Focus", "Effort  high", "Include optional findings  [ ]"]),
		);
		expect(command(lines)).toBe("/review uncommitted --effort high --include-optional=false");
	});

	test("opens with the options last started on the engine", async () => {
		const h = await mount({
			setup: (backend) => {
				backend.engineList = [swarm];
				backend.remembered = {
					standard: { effort: "low" },
					[swarm.id]: { scopeMode: "full", workers: 12 },
				};
			},
		});
		expect(inspector(h.lines())).toEqual(expect.arrayContaining(["Effort  low", "Scope mode  incremental"]));

		await h.keys(TAB, TAB, RIGHT);
		expect(inspector(h.lines())).toEqual(
			expect.arrayContaining(["Effort  standard", "Scope mode  full", "Workers  12"]),
		);
		await h.keys(ENTER);
		expect(h.backend.started).toEqual([
			{ input: { target: "branch", scopeMode: "full", engine: swarm.id }, engineParams: { workers: 12 } },
		]);
		expect(h.statuses).toEqual(["Equivalent command: /review branch --full --engine swarm --workers 12"]);
		expect(h.backend.remembered[swarm.id]).toEqual({ scopeMode: "full", workers: 12 });
	});

	test("asks for the commit first when a review of one has none", async () => {
		const h = await mount();
		await h.press("Commit…");
		expect(inspector(h.lines())).toContain("Commit  choose a commit");
		await h.keys(ENTER);

		let lines = h.lines();
		expect(h.backend.started).toEqual([]);
		expect(title(lines)).toBe("Review › Commit");
		expect(badge(lines)).toBe("2");
		// A commit has no choice of none.
		expect(rail(lines).slice(-2)).toEqual([
			"→ adbf44d  report review stages · 2 hours ago",
			"f1d055f  split view · 5 hours ago",
		]);

		await h.keys(DOWN, ENTER);
		lines = h.lines();
		expect(h.backend.started).toEqual([]);
		expect(rail(lines)).toContain("› Commit…  f1d055f");
		expect(command(lines)).toBe("/review commit f1d055f");
		await h.keys(ENTER);
		expect(h.backend.started).toEqual([{ input: { target: "commit", ref: "f1d055f" } }]);
	});

	test("pins the review of the branch's pull request to its URL", async () => {
		const h = await mount({
			setup: (backend) => {
				backend.offered.url = () => [PULL_REQUEST];
			},
		});
		await h.press("Current PR");
		const lines = h.lines();
		expect(inspector(lines)).toEqual(expect.arrayContaining(["TARGET", "#2180 — Review screen"]));
		expect(command(lines)).toBe("/review pr");
		await h.keys(ENTER);
		expect(h.backend.started).toEqual([{ input: { target: "pr", url: PULL_REQUEST.value } }]);
	});

	test("shows what the form refuses instead of starting", async () => {
		const h = await mount({
			setup: (backend) => {
				backend.engineList = [swarm];
				backend.summary = { ...backend.summary, engine: "swarm" };
			},
		});
		// The base row, the engine, then down the review's five options to the engine's own.
		await h.keys(TAB, TAB, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN);
		await h.type("9");
		expect(inspector(h.lines())).toContain("› Workers  309");
		await h.press("Branch vs base");
		expect(footer(h.lines())[0]).toBe("Enter Start review");
		await h.keys(ENTER);

		expect(h.backend.started).toEqual([]);
		const lines = h.lines();
		expect(inspector(lines)).toEqual(expect.arrayContaining(["› Workers  309", "Must be at most 32"]));
		expect(footer(lines)).toEqual(["Escape Close"]);
	});

	test("shows the host's refusal, which goes when the selection moves on", async () => {
		const h = await mount({
			setup: (backend) => {
				backend.refusal = "Three reviews are already running in this conversation.";
			},
		});
		await h.press("Uncommitted changes");
		await h.keys(TAB, DOWN, DOWN, RIGHT);
		await h.press("Uncommitted changes");
		await h.keys(ENTER);

		let lines = h.lines();
		expect(inspector(lines)[0]).toBe("Three reviews are already running in this conversation.");
		expect(h.statuses).toEqual([]);
		expect(rail(lines)).toContain("› Uncommitted changes");
		// The form is as it was, to start again; and the next form opens with what it asked for.
		expect(inspector(lines)).toContain("Effort  high");
		expect(h.backend.remembered).toEqual({ standard: { effort: "high" } });

		await h.keys(DOWN);
		lines = h.lines();
		expect(inspector(lines).join("\n")).not.toContain("Three reviews");
	});

	test("says which configured tools the review runs without", async () => {
		const h = await mount({
			setup: (backend) => {
				backend.omittedTools = ["edit"];
			},
		});
		await h.press("Uncommitted changes");
		await h.keys(ENTER);
		let lines = h.lines();
		expect(badge(lines)).toBe("running");
		expect(inspector(lines)[0]).toBe("Not available to reviews, left out: edit");
		// Said once: it goes when the selection moves on, and stays gone.
		await h.keys(UP);
		expect(inspector(h.lines()).join("\n")).not.toContain("left out");
		await h.keys(DOWN);
		lines = h.lines();
		expect(badge(lines)).toBe("running");
		expect(inspector(lines).join("\n")).not.toContain("left out");
	});
});

describe("a running review", () => {
	test("shows its stages, usage and files under how long it has run", async () => {
		const h = await mount({ setup: (backend) => running(backend), reviewId: "run-2" });
		const lines = h.lines();
		expect(badge(lines)).toBe("running · 2m 14s");
		expect(rail(lines)).toEqual(
			expect.arrayContaining([
				"THIS CONVERSATION (1)",
				expect.stringMatching(/^› \S+ Branch against origin… 2m 14s$/),
			]),
		);
		const shown = inspector(lines).map((row) => row.replace(/^[^\p{L}\p{N}…]+ /u, ""));
		expect(shown).toEqual([
			"Branch against origin/main",
			"started 2m 14s ago",
			"PROGRESS",
			"Verifying 4 candidate findings",
			"Snapshot",
			"Discovery",
			"Verification",
			"Report",
			"USAGE",
			"Requests: 22 (1 pending)",
			"Tokens: 321k in · 16k out · 1.3M cached",
			"Model-priced estimate: ≈ $0.76",
			"FILES (14)",
			"A …/src/modes/interactive/components/review-screen.ts",
			"M packages/coding-agent/src/modes/interactive/interactive-mode.ts",
			"D …/src/modes/interactive/components/review-tools-selector.ts",
			"… 11 more",
			"Close this screen and keep working. The review continues and the",
			"footer follows it.",
		]);
		expect(footer(lines)).toEqual(["Ctrl+K Cancel review", "o Output", "s Review settings", "Escape Close"]);
		expect(h.backend.resultsRead).toEqual([]);
	});

	test("shows its output in place of its files, and back", async () => {
		const h = await mount({ setup: (backend) => running(backend), reviewId: "run-2" });
		await h.keys("o");
		let lines = h.lines();
		expect(inspector(lines)).toEqual(expect.arrayContaining(["OUTPUT", "discovery pass 1", "verification pass 1"]));
		expect(inspector(lines).join("\n")).not.toContain("FILES");
		expect(footer(lines)).toContain("o Files");

		await h.keys("o");
		lines = h.lines();
		expect(inspector(lines)).toContain("FILES (14)");
		expect(inspector(lines)).not.toContain("OUTPUT");

		// A review opens on its files each time it is selected.
		await h.keys("o", UP, DOWN);
		lines = h.lines();
		expect(inspector(lines)).toContain("FILES (14)");
		expect(footer(lines)).toContain("o Output");
	});

	test("is cancelled only after a confirmation that opens on keeping it", async () => {
		const h = await mount({ setup: (backend) => running(backend), reviewId: "run-2" });
		await h.keys(CTRL_K);
		const lines = h.lines();
		expect(title(lines)).toBe("Cancel review");
		expect(rail(lines)).toEqual([
			"CANCEL REVIEW",
			"Branch against origin/main",
			"It has run for 2m 14s and has used ≈ $0.76.",
			"A cancelled review keeps no findings.",
			"[ Keep reviewing ] [ Cancel review ]",
		]);
		// The footer's key is the safe choice too, and is not worded as the cancelling the dialog asks about.
		expect(footer(lines)).toEqual(["Escape Keep reviewing"]);

		// Confirm by habit keeps the review.
		await h.keys(ENTER);
		expect(title(h.lines())).toBe("Review");
		expect(h.backend.cancelled).toEqual([]);

		await h.keys(CTRL_K, ESC);
		expect(title(h.lines())).toBe("Review");
		expect(h.backend.cancelled).toEqual([]);
		expect(h.closed).toBe(0);

		await h.keys(CTRL_K, RIGHT, ENTER);
		expect(h.backend.cancelled).toEqual(["run-2"]);
		expect(title(h.lines())).toBe("Review");
	});

	test("says why when the host does not cancel it", async () => {
		const h = await mount({ setup: (backend) => running(backend), reviewId: "run-2" });
		h.backend.refusal = "The review has already ended.";
		await h.keys(CTRL_K, RIGHT, ENTER);
		expect(h.backend.cancelled).toEqual([]);
		expect(inspector(h.lines())[0]).toBe("The review has already ended.");
	});

	test("draws its elapsed time again every second, and only while a review runs", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const h = await mount({ setup: (backend) => running(backend), reviewId: "run-2" });
		let drawn = h.renders;
		vi.advanceTimersByTime(3_000);
		expect(h.renders).toBe(drawn + 3);

		complete(h.backend, "run-2");
		h.backend.changed();
		await settle();
		drawn = h.renders;
		vi.advanceTimersByTime(3_000);
		expect(h.renders).toBe(drawn);

		const idle = await mount();
		drawn = idle.renders;
		vi.advanceTimersByTime(3_000);
		expect(idle.renders).toBe(drawn);
	});

	test("becomes its summary when it completes, and leaves the client in its conversation", async () => {
		const h = await mount({ setup: (backend) => running(backend), reviewId: "run-2" });
		complete(h.backend, "run-2");
		h.backend.changed();
		await settle();

		const lines = h.lines();
		expect(badge(lines)).toBe("complete · 1 finding");
		expect(inspector(lines)).toEqual(
			expect.arrayContaining([
				"Standard engine · effort standard · ended 0s ago · took 2m 14s",
				"RESULT",
				"1 blocking · 0 optional · 0 dismissed",
				"P1 Cancel confirmation defaults to the destructive action",
				"COVERAGE",
				"USAGE",
			]),
		);
		expect(footer(lines)).toEqual([
			"Enter Open findings",
			"r Rerun",
			"o Output",
			"s Review settings",
			"Escape Close",
		]);
		expect(h.backend.resultsRead).toEqual(["run-2"]);
		// The findings are opened by the user, not for them.
		expect(h.opened).toEqual([]);
		expect(h.closed).toBe(0);
	});

	test("shows why it failed, with nothing to open", async () => {
		const h = await mount({
			setup: (backend) => {
				const item = reviewItem("run-3", {
					outcome: "failed",
					error: "The provider refused the request: overloaded.",
					progress: { steps: reviewProgressSteps("discovery", { failed: true }) },
				});
				backend.views = [reviewView(item, { startedAt: NOW - 90_000, finishedAt: NOW - 30_000 })];
			},
			reviewId: "run-3",
		});
		const lines = h.lines();
		expect(badge(lines)).toBe("failed");
		expect(inspector(lines)).toEqual(
			expect.arrayContaining(["ended 30s ago · took 1m", "ERROR", "The provider refused the request: overloaded."]),
		);
		expect(footer(lines)).toEqual(["o Output", "s Review settings", "Escape Close"]);
		await h.keys(ENTER);
		expect(title(h.lines())).toBe("Review");
		expect(h.backend.resultsRead).toEqual([]);
	});
});

describe("a finished review's findings", () => {
	const findings = async (options: MountOptions = {}): Promise<Harness> => {
		const h = await mount({ setup: (backend) => finished(backend), reviewId: "run-1", ...options });
		await h.keys(ENTER);
		return h;
	};

	test("open from its summary and close back to it", async () => {
		const h = await mount({ setup: (backend) => finished(backend), reviewId: "run-1" });
		let lines = h.lines();
		expect(badge(lines)).toBe("complete · 3 findings");
		expect(inspector(lines)).toEqual(
			expect.arrayContaining([
				"Standard engine · effort standard · ended 5m ago · took 5m",
				"2 blocking · 0 optional · 1 dismissed",
				"P2 A stale result overwrites a newer run  accepted",
				"P3 The footer label could be shorter  dismissed",
			]),
		);
		expect(footer(lines)).toEqual(["Enter Open findings", "r Rerun", "s Review settings", "Escape Close"]);
		// The conversation's other work changing reads nothing again.
		h.backend.changed();
		h.backend.changed();
		await settle();

		await h.keys(ENTER);
		lines = h.lines();
		expect(title(lines)).toBe("Review · PR #2180");
		expect(badge(lines)).toBe("2 blocking · 0 optional");
		expect(rail(lines)).toEqual([
			"FINDINGS (3)",
			"› [ ] Cancel confirmation defaults to th… P1",
			"[ ] A stale result overwrites… P2 accepted",
			"[ ] The footer label could b… P3 dismissed",
			"REVIEW",
			"Coverage  3 files",
			"Usage  ≈ $0.76",
		]);
		expect(inspector(lines)).toEqual(
			expect.arrayContaining([
				"P1 · open · correctness · confidence 86% · F1",
				"Cancel confirmation defaults to the destructive action",
				"TRIGGER",
				"Press the cancel key twice on a running review.",
				"IMPACT",
				"VERIFIED",
				"EVIDENCE",
			]),
		);
		expect(footer(lines)).toEqual(["Enter Fix this finding", "Space Select", "d Dismiss", "r Rerun", "Escape Back"]);
		// One read served the summary and the findings.
		expect(h.backend.resultsRead).toEqual(["run-1"]);

		await h.keys(ESC);
		expect(title(h.lines())).toBe("Review");
		expect(h.closed).toBe(0);
	});

	test("are fixed one at a time, or as selected, in the review's order", async () => {
		const h = await findings();
		await h.keys(ENTER);
		expect(h.opened).toEqual([{ runId: "run-1", ids: ["F1"] }]);

		await h.keys(DOWN, SPACE, UP, SPACE);
		let lines = h.lines();
		expect(rail(lines).slice(1, 3)).toEqual([
			"› [x] Cancel confirmation defaults to th… P1",
			"[x] A stale result overwrites… P2 accepted",
		]);
		expect(footer(lines).slice(0, 2)).toEqual(["Enter Fix selected (2)", "Space Unselect"]);
		// The selection is what is fixed, wherever the focus is.
		await h.keys(DOWN, DOWN, ENTER);
		expect(h.opened.at(-1)).toEqual({ runId: "run-1", ids: ["F1", "F2"] });

		await h.keys(UP, SPACE, UP, SPACE);
		lines = h.lines();
		expect(footer(lines)[0]).toBe("Enter Fix this finding");
		expect(h.closed).toBe(0);
	});

	test("are dismissed with a reason and restored, and read again from the host each time", async () => {
		const h = await findings();
		await h.keys(DOWN, "d");
		let lines = h.lines();
		expect(title(lines)).toBe("Review › Dismiss finding");
		expect(badge(lines)).toBe("P2");
		expect(rail(lines)).toEqual([
			"A stale result overwrites a newer run",
			"Why does it need no fix?",
			"→ False positive  The finding is wrong.",
			"Intentional  The code is meant to work this way.",
			"Not actionable  It is true, and there is nothing to change.",
			"Other  Another reason.",
		]);
		expect(footer(lines)).toEqual(["Enter Dismiss", "Escape Back"]);

		// Leaving the picker dismisses nothing.
		await h.keys(ESC);
		expect(h.backend.outcomes).toEqual([]);
		expect(title(h.lines())).toBe("Review · PR #2180");

		await h.keys("d", DOWN, ENTER);
		expect(h.backend.outcomes).toEqual([
			{ runId: "run-1", findingId: "F2", outcome: { status: "dismissed", reason: "intentional" } },
		]);
		expect(h.backend.resultsRead).toEqual(["run-1", "run-1"]);
		lines = h.lines();
		expect(badge(lines)).toBe("1 blocking · 0 optional");
		expect(rail(lines)[2]).toBe("› [ ] A stale result overwrite… P2 dismissed");
		expect(footer(lines)).toContain("d Restore");

		await h.keys("d");
		expect(h.backend.outcomes.at(-1)).toEqual({
			runId: "run-1",
			findingId: "F2",
			outcome: { status: "accepted" },
		});
		expect(h.backend.resultsRead).toHaveLength(3);
		lines = h.lines();
		expect(badge(lines)).toBe("2 blocking · 0 optional");
		expect(footer(lines)).toContain("d Dismiss");
		// The summary behind shows the findings as they now are.
		await h.keys(ESC);
		expect(inspector(h.lines())).toContain("2 blocking · 0 optional · 1 dismissed");
	});

	test("drop from the selection a finding the review no longer lists", async () => {
		const h = await findings();
		await h.keys(SPACE, DOWN, SPACE);
		expect(footer(h.lines())[0]).toBe("Enter Fix selected (2)");

		// The host's result changed under the screen: the read after the next outcome has one of the two.
		const result = h.backend.results.get("run-1")!;
		h.backend.results.set("run-1", {
			...result,
			findings: result.findings!.filter((finding) => finding.id !== "F1"),
		});
		await h.keys(DOWN, "d");
		const lines = h.lines();
		expect(rail(lines)[0]).toBe("FINDINGS (2)");
		expect(footer(lines)[0]).toBe("Enter Fix selected (1)");
		await h.keys(ENTER);
		expect(h.opened).toEqual([{ runId: "run-1", ids: ["F2"] }]);
	});

	test("say why when the host does not record an outcome", async () => {
		const h = await findings();
		h.backend.refusal = "The review belongs to another conversation.";
		await h.keys("d", ENTER);
		const lines = h.lines();
		expect(h.backend.outcomes).toEqual([]);
		expect(inspector(lines)[0]).toBe("The review belongs to another conversation.");
		expect(rail(lines)[1]).toBe("› [ ] Cancel confirmation defaults to th… P1");
	});

	test("show the review's coverage and usage, which are not findings to act on", async () => {
		const h = await findings();
		await h.press("Coverage");
		let lines = h.lines();
		expect(inspector(lines)).toEqual(
			expect.arrayContaining([
				"Coverage",
				"3 of 3 changed files inspected · 4 hunks",
				"NOT CHECKED (1)",
				"COMMANDS RUN (2)",
				"git diff main...HEAD",
				"EXCLUDED (1)",
				"package-lock.json: generated",
			]),
		);
		expect(footer(lines)).toEqual(["r Rerun", "Escape Back"]);
		await h.keys(SPACE, "d", ENTER);
		expect(h.opened).toEqual([]);
		expect(h.backend.outcomes).toEqual([]);
		expect(title(h.lines())).toBe("Review · PR #2180");

		await h.press("Usage");
		lines = h.lines();
		expect(rail(lines)).toContain("› Usage  ≈ $0.76");
		expect(inspector(lines).join("\n")).toMatch(/Requests: 22[\s\S]*Tokens: 321k in · 16k out · 1\.3M cached/);
	});

	test("are fixed at most fifty at a time", async () => {
		const many = Array.from({ length: 51 }, (_, index) => reviewFinding(`F${index + 1}`, { priority: 2 }));
		const h = await findings({
			setup: (backend) => {
				finished(backend);
				backend.results.set("run-1", { ...backend.results.get("run-1")!, findings: many });
			},
		});
		for (let index = 0; index < 51; index++) await h.keys(SPACE, DOWN);
		expect(footer(h.lines())[0]).toBe("Enter Fix selected (51)");
		const refused = "One conversation fixes at most 50 findings: 51 are selected.";
		const shown = (): string => inspector(h.lines()).join(" ");
		await h.keys(ENTER);
		expect(h.opened).toEqual([]);
		expect(inspector(h.lines()).slice(0, 2).join(" ")).toBe(refused);

		// The refusal goes with the selection.
		await h.keys(UP);
		expect(shown()).not.toContain(refused);
		await h.keys(SPACE, ENTER);
		expect(h.opened).toHaveLength(1);
		expect(h.opened[0]!.ids).toHaveLength(50);

		// Nor does it follow the user back to the review.
		await h.keys(SPACE, ENTER);
		expect(shown()).toContain(refused);
		await h.keys(ESC);
		expect(title(h.lines())).toBe("Review");
		expect(shown()).not.toContain(refused);
	});

	test("start the review again, from either view, when the host agrees", async () => {
		const h = await findings();
		h.backend.rerunDeclined = true;
		await h.keys("r");
		expect(h.backend.reruns).toEqual([{ runId: "run-1", mode: "incremental" }]);
		let lines = h.lines();
		expect(title(lines)).toBe("Review · PR #2180");
		expect(inspector(lines)[0]).toBe("The review was not started again.");

		h.backend.rerunDeclined = false;
		await h.keys("r");
		lines = h.lines();
		expect(h.backend.reruns).toHaveLength(2);
		// Back on the list, on the review the host started.
		expect(title(lines)).toBe("Review");
		expect(badge(lines)).toBe("running");
		expect(rail(lines)).toEqual(
			expect.arrayContaining(["THIS CONVERSATION (2)", expect.stringMatching(/^› \S+ Branch feat.* running$/)]),
		);

		await h.press("PR #2180");
		await h.keys("r");
		expect(h.backend.reruns).toHaveLength(3);
		expect(rail(h.lines())).toContain("THIS CONVERSATION (3)");
	});

	test("offer no rerun of a review another engine made, which the host would refuse", async () => {
		const h = await mount({
			setup: (backend) => finished(backend, "run-1", { engine: swarm.id, engineLabel: "Swarm" }),
			reviewId: "run-1",
		});
		expect(footer(h.lines())).toEqual(["Enter Open findings", "s Review settings", "Escape Close"]);
		await h.keys("r");
		expect(h.backend.reruns).toEqual([]);

		await h.keys(ENTER);
		expect(footer(h.lines())).toEqual(["Enter Fix this finding", "Space Select", "d Dismiss", "Escape Back"]);
		await h.keys("r");
		expect(h.backend.reruns).toEqual([]);
	});

	test("say why when the result cannot be read, and read it again when the review is selected again", async () => {
		const h = await mount({
			setup: (backend) => {
				finished(backend);
				backend.results.clear();
			},
			reviewId: "run-1",
		});
		expect(inspector(h.lines())[0]).toBe("Unknown durable review run: run-1");
		await h.keys(ENTER);
		expect(title(h.lines())).toBe("Review");
		expect(h.backend.resultsRead).toEqual(["run-1", "run-1"]);

		finished(h.backend);
		h.backend.runList = h.backend.runList.slice(0, 1);
		await h.keys(UP, DOWN);
		expect(h.backend.resultsRead).toHaveLength(3);
		expect(inspector(h.lines())).toContain("2 blocking · 0 optional · 1 dismissed");
	});
});

describe("the review settings", () => {
	test("open from the screen, which shows them as they are once they close", async () => {
		const h = await mount();
		await h.keys("s");
		expect(h.settingsOpen).toHaveLength(1);

		h.backend.summary = {
			models: { review: "openai/gpt", verifier: "anthropic/claude-opus" },
			tools: [],
			setup: "npm ci",
		};
		h.settingsOpen[0]!();
		await settle();
		const lines = h.lines();
		expect(badge(lines)).toBe("Standard · gpt");
		expect(inspector(lines)).toEqual(
			expect.arrayContaining(["Models: openai/gpt, verified by anthropic/claude-opus", "Setup: npm ci"]),
		);
		expect(h.closed).toBe(0);
	});

	test("open from a running and a finished review too", async () => {
		const h = await mount({
			setup: (backend) => {
				running(backend);
				finished(backend);
			},
			reviewId: "run-2",
		});
		await h.press("Review settings");
		await h.keys(DOWN, "s");
		expect(h.settingsOpen).toHaveLength(2);
	});
});

describe("the layout", () => {
	const wheel = (direction: -1 | 1, x: number, y: number): MouseWheelEvent => ({
		direction,
		x,
		y,
		screenX: x,
		screenY: y,
	});

	test("below 100 columns shows the rail alone, and a target or a review on its own with a way back", async () => {
		const h = await mount({
			setup: (backend) => {
				finished(backend);
			},
			width: NARROW,
			height: 24,
		});
		let lines = h.lines();
		expect(lines[0]).not.toContain("┬");
		expect(rail(lines)).toEqual(
			expect.arrayContaining(["› Branch vs base  auto", expect.stringMatching(/ PR #2180 {2}3 findings$/)]),
		);
		expect(lines.join("\n")).not.toContain("OPTIONS");
		// Confirm opens what is selected: a review starts from the form there.
		expect(footer(lines)).toEqual(["Enter Open", "s Review settings", "Escape Close"]);

		await h.keys(ENTER);
		lines = h.lines();
		expect(h.backend.started).toEqual([]);
		expect(title(lines)).toBe("Review › Branch vs base");
		expect(badge(lines)).toBe("← Back");
		expect(rail(lines)).toEqual(expect.arrayContaining(["› Base  auto-detected", "OPTIONS", "Effort  standard"]));
		expect(footer(lines)).toEqual(["Enter Change base", "s Review settings", "Escape Back"]);

		await h.keys(ESC);
		expect(title(h.lines())).toBe("Review");
		expect(h.closed).toBe(0);

		// A press opens a row as confirm does.
		await h.press("Uncommitted changes");
		expect(title(h.lines())).toBe("Review › Uncommitted changes");
		await h.press("Start review");
		expect(h.backend.started).toEqual([{ input: { target: "uncommitted" } }]);
		lines = h.lines();
		expect(title(lines)).toBe("Review");
		expect(footer(lines)).toEqual([
			"Enter Open",
			"Ctrl+K Cancel review",
			"o Output",
			"s Review settings",
			"Escape Close",
		]);

		// A finished review opens on its summary, and its findings from there.
		await h.keys(DOWN);
		expect(footer(h.lines())).toEqual(["Enter Open", "r Rerun", "s Review settings", "Escape Close"]);
		await h.keys(ENTER);
		lines = h.lines();
		expect(title(lines)).toBe("Review › PR #2180");
		expect(rail(lines)).toContain("2 blocking · 0 optional · 1 dismissed");
		expect(footer(lines)).toEqual(["Enter Open findings", "r Rerun", "s Review settings", "Escape Back"]);
		await h.keys(ENTER);
		lines = h.lines();
		expect(title(lines)).toBe("Review · PR #2180");
		// Alone, the rail has room for a finding's whole title.
		expect(rail(lines)[1]).toBe("› [ ] Cancel confirmation defaults to the destructive action  P1");
		expect(footer(lines)).toEqual(["Enter Open", "Space Select", "d Dismiss", "r Rerun", "Escape Back"]);
		await h.keys(ENTER);
		expect(h.opened).toEqual([]);
		expect(footer(h.lines())[0]).toBe("Enter Fix this finding");
		await h.keys(ENTER);
		expect(h.opened).toEqual([{ runId: "run-1", ids: ["F1"] }]);

		await h.keys(ESC, ESC, ESC);
		expect(title(h.lines())).toBe("Review");
		expect(h.closed).toBe(0);
		await h.keys(ESC);
		expect(h.closed).toBe(1);
	});

	test("never draws past the terminal, whatever its size and whatever is open", async () => {
		const h = await mount({
			setup: (backend) => {
				backend.engineList = [swarm];
				backend.offered.url = () => [PULL_REQUEST];
				running(backend);
				finished(backend);
			},
		});
		const fits = (state: string): void => {
			for (const width of [1, 12, 20, 39, 40, 60, 80, 99, 100, 110, 160]) {
				for (const height of [1, 4, 8, 13, 14, 20, 30, 50]) {
					h.width = width;
					h.height = height;
					const frame = h.frame();
					const where = `${state} at ${width}x${height}`;
					expect(frame.lines.length, where).toBeLessThanOrEqual(height);
					for (const line of frame.lines) expect(visibleWidth(line), where).toBeLessThanOrEqual(width);
				}
			}
			h.width = WIDE;
			h.height = ROWS;
		};
		fits("a new review");
		await h.keys(TAB, ENTER);
		fits("the base picker");
		await h.keys(ESC);
		await h.press("Branch against origin");
		fits("a running review");
		await h.keys(CTRL_K);
		fits("the cancel confirmation");
		await h.keys(ESC);
		await h.press("PR #2180");
		fits("a finished review");
		await h.keys(ENTER);
		fits("the findings");
		await h.keys("d");
		fits("the dismiss picker");
	});

	test("is borderless in a terminal too small for a frame", async () => {
		const h = await mount({ width: 30, height: 12 });
		const lines = h.lines();
		expect(lines.join("\n")).not.toMatch(/[╭│╰]/);
		expect(lines.join("\n")).toContain("› Branch vs base");
	});

	test("takes a press as the key it stands for, and the wheel in the pane it is over", async () => {
		const h = await mount({ height: 16 });
		await h.press("Commit…");
		expect(rail(h.lines())).toContain("› Commit…");
		await h.press("choose a commit");
		expect(title(h.lines())).toBe("Review › Commit");
		await h.press("Escape Back");
		expect(title(h.lines())).toBe("Review");

		await h.press("Review settings");
		expect(h.settingsOpen).toHaveLength(1);
		await h.press("Uncommitted changes");
		await h.press("Enter Start review");
		expect(h.backend.started).toEqual([{ input: { target: "uncommitted" } }]);

		// The inspector is taller than the terminal: the wheel over it scrolls it, and over the rail moves the selection.
		await h.press("Branch vs base");
		expect(inspector(h.lines())[0]).toBe("Branch against base");
		expect(h.screen.handleWheel(wheel(1, 60, 5))).toBe(true);
		expect(inspector(h.lines())[0]).not.toBe("Branch against base");
		expect(rail(h.lines())).toContain("› Branch vs base  auto");
		expect(h.screen.handleWheel(wheel(1, 5, 5))).toBe(true);
		expect(rail(h.lines())).toContain("› Branch + uncommitted  auto");

		await h.press("Escape Close");
		expect(h.closed).toBe(1);
	});
});

describe("an answer that lands late", () => {
	test("does not replace a newer read of the same result", async () => {
		const reads: Array<ReturnType<typeof deferred<ReviewResult>>> = [];
		const h = await mount({
			setup: (backend) => {
				finished(backend);
				backend.result = (runId) => {
					backend.resultsRead.push(runId);
					const read = deferred<ReviewResult>();
					reads.push(read);
					return read.promise;
				};
			},
			reviewId: "run-1",
		});
		// The summary's read is under way when the findings are asked for, which reads again.
		expect(reads).toHaveLength(1);
		await h.keys(ENTER);
		expect(reads).toHaveLength(2);
		expect(inspector(h.lines())[0]).toMatch(/Reading the findings…$/);

		const older = h.backend.results.get("run-1")!;
		reads[1]!.resolve({ ...older, findings: [reviewFinding("F9", { title: "The newer read" })] });
		await settle();
		expect(rail(h.lines()).slice(0, 2)).toEqual(["FINDINGS (1)", "› [ ] The newer read  P1"]);

		reads[0]!.resolve(older);
		await settle();
		expect(rail(h.lines()).slice(0, 2)).toEqual(["FINDINGS (1)", "› [ ] The newer read  P1"]);
	});

	test("does not open the findings of a review the selection has left", async () => {
		const read = deferred<ReviewResult>();
		const h = await mount({
			setup: (backend) => {
				finished(backend);
				const result = backend.results.get("run-1")!;
				backend.result = () => read.promise.then(() => result);
			},
			reviewId: "run-1",
		});
		await h.keys(ENTER, UP);
		read.resolve(reviewResult("run-1"));
		await settle();
		const lines = h.lines();
		expect(title(lines)).toBe("Review");
		expect(rail(lines)).toContain("› Commit…");
	});

	test("changes nothing once the screen is closed", async () => {
		const runs = deferred<readonly ReviewRunDescriptor[]>();
		const grammar = deferred<void>();
		const h = unstarted({
			setup: (backend) => {
				running(backend);
				backend.runs = () => runs.promise;
				const loadCommand = backend.loadCommand.bind(backend);
				backend.loadCommand = async () => {
					await grammar.promise;
					return loadCommand();
				};
			},
		});
		const starting = h.screen.start();
		await settle();
		expect(h.backend.subscribers).toBe(1);

		h.screen.dispose();
		expect(h.backend.subscribers).toBe(0);
		const drawn = h.renders;
		runs.resolve([reviewRun("run-1")]);
		grammar.resolve();
		await starting;
		h.backend.changed();
		h.screen.handleInput(ENTER);
		h.screen.handleInput(ESC);
		await settle();

		expect(h.renders).toBe(drawn);
		expect(h.backend.started).toEqual([]);
		expect(h.backend.resultsRead).toEqual([]);
		expect(h.closed).toBe(0);
		// A second start of a closed screen follows nothing.
		await h.screen.start();
		expect(h.backend.subscribers).toBe(0);
	});

	test("starts one review however often the start is asked for while the host answers", async () => {
		const taken = deferred<void>();
		const h = await mount({
			setup: (backend) => {
				const start = backend.start.bind(backend);
				backend.start = async (input) => {
					await taken.promise;
					return start(input);
				};
			},
		});
		await h.press("Uncommitted changes");
		await h.keys(ENTER, ENTER, ENTER);
		expect(inspector(h.lines())[0]).toMatch(/Starting the review…$/);
		taken.resolve();
		await settle();
		expect(h.backend.started).toHaveLength(1);
		expect(h.statuses).toHaveLength(1);
	});
});

describe("Shift+Tab", () => {
	test("goes back through the form to the rail", async () => {
		const h = await mount();
		await h.keys(TAB, TAB);
		expect(inspector(h.lines())).toContain("› Focus");
		await h.keys(SHIFT_TAB);
		expect(inspector(h.lines())).toContain("› Base  auto-detected");
		await h.keys(SHIFT_TAB);
		expect(rail(h.lines())).toContain("› Branch vs base  auto");
		expect(footer(h.lines())[0]).toBe("Enter Start review");
	});
});

describe("audit regression fixes", () => {
	test("clicking Enter Select in Base branch picker chooses the highlighted item instead of clearing it", async () => {
		const h = await mount();
		await h.keys(TAB, ENTER);
		expect(title(h.lines())).toBe("Review › Base branch");
		await h.keys(DOWN); // Highlight "main"
		await h.press("Enter Select");
		expect(title(h.lines())).toBe("Review");
		expect(rail(h.lines())).toContain("▸ Branch vs base  main");
	});

	test("reopening the Pull request picker pre-fills the existing number and does not clear it on Enter", async () => {
		const h = await mount();
		await h.press("Pull request…");
		await h.keys(TAB, ENTER);
		await h.keys("4", "2", ENTER);
		expect(rail(h.lines())).toContain("▸ Pull request…  #42");

		// Reopen picker: existing #42 is pre-filled and preserved on Enter
		await h.keys(ENTER);
		expect(h.lines().join("\n")).toContain("Current: #42");
		await h.keys(ENTER);
		expect(rail(h.lines())).toContain("▸ Pull request…  #42");
	});

	test("typing in Base branch picker while completions are in flight does not select from the stale list", async () => {
		const nextLookup = deferred<Array<{ value: string }>>();
		const h = await mount({
			setup: (backend) => {
				const orig = backend.completions.bind(backend);
				backend.completions = async (field, prefix) => {
					if (field === "base" && prefix === "rel") return nextLookup.promise;
					return orig(field, prefix);
				};
			},
		});
		await h.keys(TAB, ENTER);
		await h.keys("r", "e", "l", ENTER);
		// Picker stays open while the lookup for "rel" is still in flight
		expect(title(h.lines())).toBe("Review › Base branch");
		nextLookup.resolve([]);
		await settle();
		await h.keys(ENTER);
		expect(title(h.lines())).toBe("Review");
		expect(rail(h.lines())).toContain("▸ Branch vs base  rel");
	});

	test("rerun returning undefined triggers a render showing the warning notice", async () => {
		const rerunResult = deferred<string | undefined>();
		const h = await mount({
			setup: (backend) => {
				finished(backend);
				backend.rerun = () => rerunResult.promise;
			},
			reviewId: "run-1",
		});
		let lastRendered: string[] = [];
		h.onRenderRequest = () => {
			lastRendered = h.lines();
		};

		await h.keys("r");
		rerunResult.resolve(undefined);
		await settle();
		expect(inspector(lastRendered)[0]).toContain("The review was not started again.");
	});

	test("out-of-order loadRuns, loadSettings, and loadOptions responses cannot overwrite newer reads", async () => {
		const firstRuns = deferred<ReviewRunDescriptor[]>();
		const secondRuns = deferred<ReviewRunDescriptor[]>();
		const firstSettings = deferred<ReviewSettingsSummary>();
		const secondSettings = deferred<ReviewSettingsSummary>();
		const firstCommand = deferred<IntentCommand>();
		const secondCommand = deferred<IntentCommand>();
		let runCalls = 0;
		let settingsCalls = 0;
		let commandCalls = 0;
		const h = unstarted({
			setup: (backend) => {
				backend.runs = () => (++runCalls === 1 ? firstRuns.promise : secondRuns.promise);
				backend.settings = () => (++settingsCalls === 1 ? firstSettings.promise : secondSettings.promise);
				backend.loadCommand = () => (++commandCalls === 1 ? firstCommand.promise : secondCommand.promise);
			},
		});
		const starting = h.screen.start();
		await settle();
		h.screen.onReconnected();
		secondRuns.resolve([reviewRun("run-new", { findingsCount: 7 })]);
		secondSettings.resolve({ models: { review: "openai/gpt-5", verifier: null }, tools: ["bash"] });
		secondCommand.resolve(reviewCommand());
		await settle();
		firstRuns.resolve([reviewRun("run-stale", { findingsCount: 2 })]);
		firstSettings.resolve({ models: { review: "anthropic/stale-model", verifier: null }, tools: [] });
		firstCommand.reject(new Error("stale disconnect error"));
		await starting;
		await settle();
		expect(rail(h.lines()).join("\n")).toContain("7 findings");
		expect(rail(h.lines()).join("\n")).not.toContain("2 findings");
		expect(h.lines()[0]).toContain("gpt-5");
		expect(h.lines()[0]).not.toContain("stale-model");
		expect(inspector(h.lines()).join("\n")).not.toContain("stale disconnect error");
	});

	test("onReconnected retries failed result reads, clears stale error notices on success, and ignores unselected read errors", async () => {
		const readA = deferred<ReviewResult>();
		let failRun1 = true;
		const h = await mount({
			setup: (backend) => {
				backend.runList = [reviewRun("run-1", { findingsCount: 1 }), reviewRun("run-2", { findingsCount: 1 })];
				backend.results.set("run-1", reviewResult("run-1"));
				backend.results.set("run-2", reviewResult("run-2"));
				backend.result = async (runId) => {
					if (runId === "run-1") {
						if (failRun1) throw new Error("disconnected");
						return backend.results.get("run-1")!;
					}
					return readA.promise;
				};
			},
			reviewId: "run-1",
		});
		expect(inspector(h.lines())[0]).toContain("disconnected");

		// Reconnect retries failed run-1 and clears its stale error notice
		failRun1 = false;
		h.screen.onReconnected();
		await settle();
		expect(inspector(h.lines()).join("\n")).not.toContain("disconnected");
		expect(inspector(h.lines()).join("\n")).toContain("RESULT");

		// Move to run-2 (starts readA), then move back to run-1 before readA rejects: run-1 must not show run-2's error
		await h.keys(DOWN);
		await h.keys(UP);
		readA.reject(new Error("background failure"));
		await settle();
		expect(inspector(h.lines()).join("\n")).not.toContain("background failure");
	});

	test("onWorkChanged requests loadRuns once for a terminal review without a durable run", async () => {
		let runsCalls = 0;
		const h = await mount({
			setup: (backend) => {
				backend.runs = async () => {
					runsCalls++;
					return backend.runList;
				};
			},
		});
		const baseline = runsCalls;
		h.backend.views = [reviewView(reviewItem("run-ext", { outcome: "completed" }))];
		h.backend.changed();
		await settle();
		expect(runsCalls).toBe(baseline + 1);
		// Subsequent work notifications do not loop loadRuns when the run is still absent
		h.backend.views = [reviewView(reviewItem("run-ext", { outcome: "completed", title: "Review branch again" }))];
		h.backend.changed();
		await settle();
		expect(runsCalls).toBe(baseline + 1);
	});
});
