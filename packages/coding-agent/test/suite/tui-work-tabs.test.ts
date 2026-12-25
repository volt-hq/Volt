/**
 * Fullscreen's work tabs over a conversation with real subagents (#1755):
 * choosing a tab shows the subagent's live transcript in place of the
 * conversation and a read-only bar in place of the editor, whatever closes it
 * brings both back, and the TUI observes only what the tab shows. The bar's
 * keys act on the tab, and a subagent that ended behind another tab keeps its
 * pill until it was seen (#1756).
 */

import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type JsonObject,
} from "@hansjm10/volt-ai";
import type { PlanningState } from "@hansjm10/volt-protocol";
import { visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationObservation } from "../../src/client/protocol-client.ts";
import type { AgentSession } from "../../src/core/agent-session.ts";
import type { ExtensionFactory } from "../../src/core/extensions/index.ts";
import { reviewWorkInput } from "../../src/core/review-work.ts";
import type { CustomEditor } from "../../src/modes/interactive/components/custom-editor.ts";
import { WorkInspector } from "../../src/modes/interactive/components/work-inspector.ts";
import { delegating, heldChildren, scout } from "./delegated-subagents.ts";
import { ResumingConnector } from "./resuming-connector.ts";
import {
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiHarnessOptions,
	type TuiModeFixture,
	waitForScreen,
} from "./tui-harness.ts";

type ModeAccess = {
	editor: CustomEditor;
	handleCompactCommand(customInstructions?: string): Promise<void>;
};

const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
};
const ESCAPE = "\x1b";
const ENTER = "\r";
const CTRL_C = "\x03";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const ALT_J = "\x1bj";
const ALT_SHIFT_J = "\x1bJ";
const ALT_O = "\x1bo";
const ALT_P = "\x1bp";
const EDITOR = "ASK VOLT";
const BAR = "Viewing subagent (read-only) · Esc back to Main · ";

const harnesses: TuiHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.restoreAllMocks();
});

interface Started {
	readonly harness: TuiHarness;
	readonly connector: ResumingConnector;
	readonly tui: TuiModeFixture;
	readonly editor: CustomEditor;
	readonly access: ModeAccess;
	readonly session: AgentSession;
}

interface StartOptions extends TuiHarnessOptions {
	columns?: number;
	keepsOpen?: boolean;
	/** What happens in the conversation before the TUI starts on it. */
	before?: (conversation: Pick<Started, "harness" | "session">) => Promise<void>;
}

async function start(options: StartOptions = {}): Promise<Started> {
	const { columns, keepsOpen, before, ...harnessOptions } = options;
	const harness = await createTuiHarness({
		globalSettings: SETTINGS,
		subagents: [scout()],
		whenUnattached: "keep",
		...harnessOptions,
	});
	harnesses.push(harness);
	await before?.({ harness, session: harness.startup.session });
	const connector = new ResumingConnector(harness.connector, { keepsOpen: keepsOpen === true });
	const tui = await harness.startMode({ tuiMode: "fullscreen", columns: columns ?? 110, rows: 30, connector });
	const access = tui.mode as unknown as ModeAccess;
	return { harness, connector, tui, access, editor: access.editor, session: harness.startup.session };
}

/**
 * A conversation whose model started a held subagent for each of `tasks`, in one call: in the background, or, with
 * `foreground`, in a turn that waits for them and whose end is `run`.
 */
async function delegate<T extends Pick<Started, "harness" | "session">>(
	started: T,
	tasks: readonly string[],
	{ foreground = false } = {},
) {
	const children = heldChildren(tasks);
	const call: JsonObject = {
		...(tasks.length === 1
			? { agent: "scout", task: tasks[0]! }
			: { tasks: tasks.map((task) => ({ agent: "scout", task })) }),
		description: "Look around",
		background: !foreground,
	};
	started.harness.faux.setResponses(Array.from({ length: 40 }, () => delegating(call, children)));
	const run = started.session.prompt("Delegate it");
	if (!foreground) await run;
	/** Answer the parent's requests with `steps` from now on, and the children's as before. */
	const answerParent = (...steps: FauxResponseFactory[]): void => {
		const pending = [...steps];
		started.harness.faux.setResponses(
			Array.from(
				{ length: 40 },
				(): FauxResponseFactory =>
					async (...request) => {
						const child = await children.answer(...request);
						if (child) return child;
						return pending.shift()?.(...request) ?? fauxAssistantMessage("Main goes on.");
					},
			),
		);
	};
	/** What the conversation recorded of the subagent of `task`. */
	const subagent = (task: string) =>
		started.session.work.list().find((record) => record.kind === "subagent" && record.title.includes(task));
	const job = () => started.session.work.list().find((record) => record.kind === "job");
	return { ...started, children, answerParent, run, subagent, job };
}

async function delegated(tasks: readonly string[], options: StartOptions = {}) {
	return delegate(await start(options), tasks);
}

/** A faux response that waits until released. */
function held(text: string): { step: FauxResponseFactory; started: Promise<void>; release(): void } {
	const started = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	return {
		step: async (_context, options) => {
			started.resolve();
			const aborted = new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve()));
			await Promise.race([released.promise, aborted]);
			return options?.signal?.aborted
				? fauxAssistantMessage("", { stopReason: "aborted" })
				: fauxAssistantMessage(text);
		},
		started: started.promise,
		release: () => released.resolve(),
	};
}

async function waitForScreenWithout(tui: TuiModeFixture, ...texts: string[]): Promise<string> {
	let shown = "";
	await vi.waitFor(
		async () => {
			shown = await renderedScreen(tui);
			for (const text of texts) expect(shown).not.toContain(text);
		},
		{ timeout: 5_000 },
	);
	return shown;
}

/** Press and release a button of the mouse on the start of `text` in the row of tabs. */
async function click(tui: TuiModeFixture, text: string, button: "left" | "middle" = "left"): Promise<void> {
	const rows = (await renderedScreen(tui)).split("\n");
	const y = rows.findIndex((row) => row.startsWith("[ Main ]"));
	const index = rows[y]?.indexOf(text) ?? -1;
	if (index === -1) throw new Error(`No tab ${text} in ${rows[y]}`);
	const x = visibleWidth(rows[y]!.slice(0, index));
	const code = button === "left" ? 0 : 1;
	tui.terminal.sendInput(`\x1b[<${code};${x + 1};${y + 1}M`);
	tui.terminal.sendInput(`\x1b[<${code};${x + 1};${y + 1}m`);
}

/** The pills in the row of tabs, without the time a subagent runs; undefined when there is no row. */
async function pills(tui: TuiModeFixture): Promise<string[] | undefined> {
	const row = (await renderedScreen(tui)).split("\n").find((line) => line.startsWith("[ Main ]"));
	return row
		?.match(/\[ [^\]]+ \]/g)
		?.slice(1)
		.map((pill) => pill.replace(/^\[ [⠀-⣿]+ |( \d+s)? \]$/g, ""));
}

async function waitForPills(tui: TuiModeFixture, expected: readonly string[] | undefined): Promise<void> {
	await vi.waitFor(async () => expect(await pills(tui)).toEqual(expected), { timeout: 5_000 });
}

/** The conversation shows with the editor, which has the keyboard and nothing of a tab around it. */
async function expectMain({ tui, editor }: Pick<Started, "tui" | "editor">): Promise<string> {
	const shown = await waitForScreenWithout(tui, "(read-only)");
	expect(shown).toMatch(/ASK VOLT|STEER|PLAN READY/);
	expect(tui.ui.getFocusedComponent() === editor).toBe(true);
	return shown;
}

/** Type `text` where the keyboard is, and see it in the editor after what it holds. */
async function expectTyping({ tui, editor }: Pick<Started, "tui" | "editor">, text = "typed"): Promise<void> {
	const before = editor.getText();
	tui.terminal.sendInput(text);
	expect(editor.getText()).toBe(`${before}${text}`);
	await waitForScreen(tui, `${before}${text}`);
}

/** What the TUI's client observed beside its conversation, from now on. */
function observations(tui: TuiModeFixture): () => ConversationObservation[] {
	const observe = vi.spyOn(tui.store.client, "observe");
	return () => observe.mock.results.map(({ value }) => value as ConversationObservation);
}

const openOf = (observed: readonly ConversationObservation[]) => observed.filter(({ ended }) => ended === undefined);

/** The rows a list shows: those between the heading and the strip, or on `Main` those above the strip. */
function contentRows(screen: string, heading = false): string[] {
	const rows = screen.split("\n");
	return rows.slice(
		heading ? rows.findIndex((row) => row.includes(" · read-only · ")) + 1 : 0,
		rows.findIndex((row) => row.startsWith("[ Main ]")) - 1,
	);
}

/** The rows of a transcript shorter than its tab: up to the empty rows that fill the tab. */
function transcript(screen: string): string[] {
	const rows = contentRows(screen, true).map((row) => row.trimEnd());
	return rows.join("\n").trim().split("\n\n\n")[0]!.split("\n");
}

const LONG = Array.from({ length: 60 }, (_, index) => `${index + 1}. finding number ${index + 1}`).join("\n");

/** A transcript longer than the screen. */
const seedLong: NonNullable<TuiHarnessOptions["startup"]> = {
	seed: async (writer) => {
		await writer.appendMessage({ role: "user", content: "what did you find", timestamp: Date.now() });
		await writer.appendMessage(fauxAssistantMessage(LONG));
	},
};

function readyPlan(): PlanningState {
	return {
		mode: "build",
		plan: {
			id: "plan-tabs",
			revision: 1,
			phase: "ready",
			title: "Rework the tabs",
			summary: "One step.",
			steps: [{ id: "step-1", text: "Move the strip", status: "pending" }],
		},
	};
}

describe("switching to a work tab", () => {
	it.each(["a click on its pill", "Alt+J"])(
		"shows the subagent's live transcript and the read-only bar with %s",
		async (how) => {
			const task = "inspect the login flow";
			const { tui, children } = await delegated([task]);
			const main = await waitForScreen(
				tui,
				"Subagent: Look around",
				EDITOR,
				"Viewing Main conversation · 1 subagent",
			);
			expect(main).toMatch(/(?:Alt|Option)\+J next tab · (?:Alt|Option)\+Shift\+J work list/);

			if (how === "Alt+J") tui.terminal.sendInput(ALT_J);
			else await click(tui, "Subagent:");
			const tab = await waitForScreen(
				tui,
				`› ${task}`,
				BAR,
				"Look around · ⠊⠱ running · read-only · Following latest",
			);
			expect(tab).toMatch(/Esc back to Main · c cancel · d detail · f pause · (?:Alt|Option)\+J next tab/);
			expect(tab).not.toContain(EDITOR);
			expect(tab).not.toContain("Delegate it");
			expect(tab).not.toContain("Viewing Main conversation");

			children.say(task, "The login flow has two callers.");
			await waitForScreen(tui, "The login flow has two callers.", " ls");
			children.release(task);
			// The tab outlives its work.
			await waitForScreen(tui, `Report of ${task}`, "⢾⡷ completed · read-only", "[ ⢾⡷ Subagent: Look around", BAR);
		},
	);

	it.each(["Escape", "a click on Main"])(
		"restores the conversation, its scroll position and the draft with %s",
		async (how) => {
			const started = await delegated(["inspect the login flow"], { startup: seedLong });
			const { tui, editor } = started;
			editor.setText("half a thought");
			await waitForScreen(tui, "[ Main ]", "finding number 60");
			for (let page = 0; page < 2; page++) tui.terminal.sendInput(PAGE_UP);
			const before = await waitForScreenWithout(tui, "finding number 60");
			expect(contentRows(before).join("\n")).toMatch(/finding number \d+/);

			tui.terminal.sendInput(ALT_J);
			await waitForScreen(tui, BAR);
			if (how === "Escape") tui.terminal.sendInput(ESCAPE);
			else await click(tui, "Main");
			const after = await expectMain(started);
			expect(contentRows(after)).toEqual(contentRows(before));
			expect(editor.getText()).toBe("half a thought");
			await expectTyping(started, " more");
		},
	);

	it("ignores what is typed or pasted in a tab", async () => {
		const task = "inspect the login flow";
		const started = await delegated([task]);
		const { tui, editor, children, subagent, job } = started;
		await waitForScreen(tui, "[ Main ]");
		tui.terminal.sendInput(ALT_J);
		const before = contentRows(await waitForScreen(tui, `${BAR}c cancel`, `› ${task}`), true);
		// A terminal sends what is typed key by key: the first of these asks whether to cancel, the last would confirm.
		const typed = [..."check it", ENTER];
		for (const data of [...typed, "\x1b[200~pasted\x1b[201~", "\x1b[200~cdf\x1b[201~", "\x1b[200~c\x1b[201~"]) {
			tui.terminal.sendInput(data);
		}
		const after = await renderedScreen(tui);
		expect(after).toContain(`${BAR}c cancel`);
		expect(after).toContain("Following latest");
		expect(after).not.toContain("─ Work ");
		expect(contentRows(after, true)).toEqual(before);
		// The subagent goes on.
		children.say(task, "The login flow has two callers.");
		await waitForScreen(tui, "The login flow has two callers.", `${BAR}c cancel`);
		expect(subagent(task)).toMatchObject({ state: "running" });
		expect([subagent(task)?.outcome, job()?.outcome]).toEqual([undefined, undefined]);
		tui.terminal.sendInput(ESCAPE);
		await expectMain(started);
		expect(editor.getText()).toBe("");
	});

	it("moves a tab opened on a job on to its subagent once that exists, below an open inspector", async () => {
		let gate: Promise<void> | undefined;
		const created = Promise.withResolvers<void>();
		const started = await start({ beforeCreate: () => gate });
		gate = created.promise;
		const { tui } = started;
		const task = "inspect the login flow";
		await delegate(started, [task]);
		await waitForScreen(tui, "Job: Look around");
		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, "Viewing job (read-only)", "No output yet.");
		tui.terminal.sendInput(ALT_SHIFT_J);
		await waitForScreen(tui, "─ Work ");

		created.resolve();
		await vi.waitFor(() =>
			expect(started.session.work.list().some((record) => record.kind === "subagent")).toBe(true),
		);
		expect(await waitForScreen(tui, "─ Work ", "Look around")).toMatch(/⠊⠱ running · subagent · /);
		expect(tui.ui.getFocusedComponent()).toBeInstanceOf(WorkInspector);
		tui.terminal.sendInput(ESCAPE);
		await waitForScreen(tui, BAR, `› ${task}`);
	});

	it("keeps the lines in view of a tab scrolled up, through other tabs and new output", async () => {
		const tasks = ["inspect the login flow", "inspect the logout flow"];
		const { tui, children } = await delegated(tasks);
		children.say(tasks[0]!, LONG);
		await waitForScreen(tui, "[ Main ]");
		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, "finding number 60", " ls");
		for (let page = 0; page < 2; page++) tui.terminal.sendInput(PAGE_UP);
		const before = await waitForScreen(tui, "Scroll paused");
		expect(before).not.toContain("finding number 60");

		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, `› ${tasks[1]}`, "Following latest");
		children.say(tasks[0]!, "Something newer.");
		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, "Viewing Main conversation · 2 subagents");
		tui.terminal.sendInput(ALT_J);
		const after = await waitForScreen(tui, "Scroll paused");
		expect(contentRows(after, true)).toEqual(contentRows(before, true));
		children.say(tasks[0]!, "Newest.");
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(contentRows(await renderedScreen(tui), true)).toEqual(contentRows(before, true));
		tui.terminal.sendInput("\x1b[F");
		await waitForScreen(tui, "Something newer.", "Newest.", "Following latest");
	});

	it("observes only the conversation of the tab that shows, however quickly tabs change", async () => {
		const tasks = ["inspect one", "inspect two", "inspect three"];
		const { tui } = await delegated(tasks);
		const observed = observations(tui);
		await waitForScreen(tui, "Viewing Main conversation · 3 subagents");
		// Through every tab and Main, on to the second tab.
		for (let press = 0; press < 6; press++) tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, `› ${tasks[1]}`, BAR);
		await vi.waitFor(() => expect(openOf(observed())).toHaveLength(1));
		const shown = openOf(observed())[0]!;
		expect(JSON.stringify(shown.state.entries)).toContain(tasks[1]);
		tui.terminal.sendInput(ESCAPE);
		await waitForScreen(tui, EDITOR);
		await vi.waitFor(() => expect(openOf(observed())).toEqual([]));
	});

	it("shows Main once the client no longer holds the tab's work", async () => {
		const task = "inspect the login flow";
		const started = await delegated([task]);
		const { tui, children, session } = started;
		await waitForScreen(tui, "[ Main ]");
		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, BAR);
		children.release(task);
		await waitForScreen(tui, "⢾⡷ completed", BAR);
		// The client keeps the newest 64 finished items.
		for (let index = 0; index < 65; index++) {
			const { workId } = await session.work.start(
				"review",
				reviewWorkInput("review.uncommitted", "changes"),
				async () => ({
					outcome: "completed",
					deliver: false,
				}),
			);
			await session.work.settled(workId);
		}
		const main = await expectMain(started);
		expect(main).not.toContain("[ Main ]");
		await expectTyping(started);
	}, 30_000);
});

describe("what a work tab gives way to", () => {
	/** What each request shows, how it is raised while a tab shows, and how it is answered. */
	const requests: Record<
		string,
		{ text: string; answer: string; raise(started: Awaited<ReturnType<typeof delegated>>): Promise<unknown> }
	> = {
		"a question": {
			text: "Which clients should this cover?",
			answer: ENTER,
			raise: async ({ answerParent, session }) => {
				const question = {
					id: "scope",
					header: "Scope",
					question: "Which clients should this cover?",
					options: [
						{ label: "CLI first", description: "Keep the first change focused." },
						{ label: "All clients", description: "Include phone and RPC." },
					],
				};
				answerParent(() =>
					fauxAssistantMessage(fauxToolCall("request_user_input", { questions: [question] }), {
						stopReason: "toolUse",
					}),
				);
				await session.prompt("Ask me something");
			},
		},
		"an approval": {
			text: "Approve the action?",
			answer: ENTER,
			raise: ({ session }) =>
				session.hostActions.run({ action: "test.action", title: "Approve the action?" }, async () => ({
					outcome: "completed",
				})),
		},
		"an extension's dialog": {
			text: "Pick a color",
			answer: ENTER,
			raise: ({ session }) => session.prompt("/pick"),
		},
	};
	const pick: ExtensionFactory = (volt) => {
		volt.registerCommand("pick", {
			handler: async (_args, ctx) => void (await ctx.ui.select("Pick a color", ["red", "blue"])),
		});
	};

	it.each(Object.keys(requests))("shows %s at once, and Main with the editor after it", async (name) => {
		const { text, answer, raise } = requests[name]!;
		const started = await delegated(["inspect the login flow"], { extension: pick });
		const { tui, editor } = started;
		editor.setText("draft ");
		await waitForScreen(tui, "[ Main ]");
		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, BAR);

		const raised = raise(started);
		const dialog = await waitForScreen(tui, text);
		expect(dialog).not.toContain("[ Main ]");
		expect(dialog).not.toContain("(read-only)");
		// Alt+J opens the inspector over a dialog, and closes it.
		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, "─ Work ");
		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, text);
		tui.terminal.sendInput(answer);
		await raised;
		await waitForScreen(tui, "[ Main ]");
		await expectMain(started);
		await expectTyping(started, "goes on");
	});

	it.each([110, 160])("shows a plan that becomes ready, with the editor below it (%i columns)", async (columns) => {
		const started = await delegated(["inspect the login flow"], { columns });
		const { tui, session } = started;
		await waitForScreen(tui, "[ Main ]");
		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, BAR);

		await session.sessionWriter.appendPlanningState(readyPlan());
		const plan = await waitForScreen(tui, "Rework the tabs", "Execute Plan", "PLAN READY");
		expect(plan).not.toContain("(read-only)");
		tui.terminal.sendInput(ESCAPE);
		const main = await waitForScreen(tui, "Delegate it");
		expect(main).toContain("[ Main ]");
		await expectMain(started);
		await expectTyping(started);
	});

	it("closes Plan Details for a tab, and keeps the plan pane of a wide terminal beside it", async () => {
		const started = await delegated(["inspect the login flow"]);
		const { tui, session } = started;
		await session.sessionWriter.appendPlanningState(readyPlan());
		await waitForScreen(tui, "Rework the tabs", "Execute Plan");
		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, BAR);
		expect(await renderedScreen(tui)).not.toContain("Execute Plan");
		tui.terminal.sendInput(ESCAPE);
		expect(await expectMain(started)).toContain("Delegate it");

		tui.terminal.resize(160, 30);
		await waitForScreen(tui, "Rework the tabs", "Execute Plan");
		if (tui.ui.getFocusedComponent() !== started.editor) tui.terminal.sendInput(ESCAPE);
		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, BAR, "Rework the tabs");
		tui.terminal.sendInput(ALT_P);
		const pane = await waitForScreenWithout(tui, "(read-only)");
		expect(pane).toContain("Delegate it");
		expect(pane).toContain("Rework the tabs");
		expect(tui.ui.getFocusedComponent() === started.editor).toBe(false);
		tui.terminal.sendInput(ESCAPE);
		await expectMain(started);
		await expectTyping(started);
	});

	it("opens another conversation on Main, and observes nothing of the one it left", async () => {
		const started = await delegated(["inspect the login flow"], { keepsOpen: true });
		const { harness, tui } = started;
		const observed = observations(tui);
		await waitForScreen(tui, "[ Main ]");
		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, BAR, "› inspect the login flow");
		expect(openOf(observed())).toHaveLength(1);

		// A client leaves running work only where another one stays.
		await harness.host.attach(harness.client("other"), harness.startup);
		const ref = await harness.storeSession("the other one");
		expect(await tui.resume(ref)).toMatchObject({ cancelled: false });
		await waitForScreen(tui, "the other one");
		const shown = await expectMain(started);
		expect(shown).not.toContain("[ Main ]");
		expect(shown).not.toContain("Viewing ");
		expect(openOf(observed())).toEqual([]);
		await expectTyping(started);
	});

	it("opens the inspector with Alt+Shift+J, which returns to the tab, and lists both keys in /hotkeys", async () => {
		const started = await delegated(["inspect the login flow"]);
		const { tui } = started;
		await waitForScreen(tui, "[ Main ]");
		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, BAR);
		tui.terminal.sendInput(ALT_SHIFT_J);
		await waitForScreen(tui, "─ Work ");
		tui.terminal.sendInput(ESCAPE);
		await waitForScreen(tui, BAR, "› inspect the login flow");
		tui.terminal.sendInput(ESCAPE);
		await expectMain(started);

		await tui.submit("/hotkeys");
		const hotkeys = await waitForScreen(tui, "Next work tab in fullscreen");
		expect(hotkeys).toMatch(/(?:Alt|Option)\+J +Next work tab in fullscreen/);
		expect(hotkeys).toMatch(/(?:Alt|Option)\+J\/(?:Alt|Option)\+Shift\+J +Inspect work/);
		// The keys of a tab are further down.
		for (let page = 0; page < 5; page++) tui.terminal.sendInput(PAGE_DOWN);
		const last = await waitForScreen(tui, "Dismiss a finished subagent's tab");
		for (const row of [
			/^ c +In a work tab: cancel its work, after confirmation/m,
			/^ d +In a work tab: show its details in the work inspector/m,
			/^ f +In a work tab: pause or follow the latest text/m,
			/^ × \/ middle click +Dismiss a finished subagent's tab/m,
		]) {
			expect(last).toMatch(row);
		}
	});
});

describe("a subagent that ended", () => {
	const ONE = "inspect one";
	const TWO = "inspect two";
	const THREE = "inspect three";
	const running = (task: string) => `Subagent: scout: ${task}`;
	const done = (task: string) => `Subagent: scout: ${task} · done ×`;

	it("keeps its pill until its tab was shown, and the row goes with the last one", async () => {
		const started = await delegated([ONE, TWO]);
		const { tui, children } = started;
		await waitForPills(tui, [running(ONE), running(TWO)]);
		children.release(ONE);
		await waitForPills(tui, [done(ONE), running(TWO)]);
		expect(await renderedScreen(tui)).toContain(`[ ⢾⡷ ${done(ONE)} ]`);
		expect(await renderedScreen(tui)).toContain("Viewing Main conversation · 2 subagents");

		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, `Report of ${ONE}`, BAR);
		expect(await pills(tui)).toEqual([`Subagent: scout: ${ONE} · done`, running(TWO)]);
		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, `› ${TWO}`);
		expect(await pills(tui)).toEqual([running(TWO)]);

		children.release(TWO);
		await waitForScreen(tui, `Report of ${TWO}`, "completed · read-only", BAR);
		await waitForPills(tui, [`Subagent: scout: ${TWO} · done`]);
		// There is nothing left to cancel, and the key does nothing.
		expect(await renderedScreen(tui)).not.toContain("c cancel");
		for (const key of ["c", ENTER]) tui.terminal.sendInput(key);
		expect(await renderedScreen(tui)).toContain(`${BAR}d detail`);
		tui.terminal.sendInput(ESCAPE);
		await expectMain(started);
		expect(await pills(tui)).toBeUndefined();
	});

	it("is dismissed with a click on its mark or a middle click, without a change of tab", async () => {
		const started = await delegated([ONE, TWO, THREE], { columns: 170 });
		const { tui, children } = started;
		await waitForPills(tui, [running(ONE), running(TWO), running(THREE)]);
		children.release(ONE);
		await waitForPills(tui, [done(ONE), running(TWO), running(THREE)]);
		await click(tui, "×");
		await waitForPills(tui, [running(TWO), running(THREE)]);
		await expectMain(started);

		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, `› ${TWO}`, BAR);
		children.release(THREE);
		await waitForPills(tui, [running(TWO), done(THREE)]);
		await click(tui, running(THREE), "middle");
		await waitForPills(tui, [running(TWO)]);
		await waitForScreen(tui, `› ${TWO}`, BAR);

		tui.terminal.sendInput(ESCAPE);
		await expectMain(started);
		await click(tui, running(TWO), "middle");
		expect(await pills(tui)).toEqual([running(TWO)]);
		await expectMain(started);
		children.release(TWO);
		await waitForPills(tui, [done(TWO)]);
		await click(tui, "×");
		await waitForPills(tui, undefined);
		await expectMain(started);
		await expectTyping(started);
	});

	it("says that it failed until its tab was shown, and leaves at once when it was cancelled", async () => {
		const started = await delegated([ONE, TWO, THREE], { columns: 170 });
		const { tui, children, subagent } = started;
		await waitForPills(tui, [running(ONE), running(TWO), running(THREE)]);
		children.fail(ONE);
		const failed = `${running(ONE)} · failed ×`;
		await waitForPills(tui, [failed, running(TWO), running(THREE)]);
		expect(await renderedScreen(tui)).toContain(`[ ⡱⢎ ${failed} ]`);
		await tui.store.client.intent("cancel_work", { workId: subagent(TWO)!.workId });
		await waitForPills(tui, [failed, running(THREE)]);
		expect(subagent(TWO)?.outcome).toBe("cancelled");

		await click(tui, "Subagent:");
		const tab = await waitForScreen(tui, `› ${ONE}`, "⡱⢎ failed · read-only", "[failure]");
		expect(transcript(tab)).toEqual([`› ${ONE}`, "", `[failure] No answer for ${ONE}`]);
		expect(await pills(tui)).toEqual([`${running(ONE)} · failed`, running(THREE)]);
		tui.terminal.sendInput(ESCAPE);
		await expectMain(started);
		expect(await pills(tui)).toEqual([running(THREE)]);
	});

	it("keeps its pill while the call that waits for it runs, whose card then shows how each one ended", async () => {
		const { tui, children, run, session } = await delegate(await start(), [ONE, TWO], { foreground: true });
		await waitForPills(tui, [running(ONE), running(TWO)]);
		children.release(ONE);
		await waitForPills(tui, [done(ONE), running(TWO)]);
		expect(session.isStreaming).toBe(true);
		children.fail(TWO);
		await run;
		await waitForPills(tui, undefined);
		await waitForScreen(tui, "The work runs in the background.", EDITOR);
		tui.terminal.sendInput(ALT_O);
		await waitForScreen(tui, "⢾⡷ scout · inspect one  done", "⡱⢎ scout · inspect two  failed");
	});

	it("is unread too when it started and ended behind a dialog that covers the tabs", async () => {
		const started = await start();
		const { tui, session } = started;
		const approval = session.hostActions.run({ action: "test.action", title: "Approve the action?" }, async () => ({
			outcome: "completed",
		}));
		await waitForScreen(tui, "Approve the action?");
		const { children, subagent, job } = await delegate(started, [ONE]);
		await vi.waitFor(() => expect(tui.store.state.work.get(subagent(ONE)!.workId)?.state).toBe("running"));
		children.release(ONE);
		await vi.waitFor(() => expect(job()?.outcome).toBe("completed"));
		expect(await waitForScreen(tui, "Approve the action?")).not.toContain("[ Main ]");
		tui.terminal.sendInput(ENTER);
		await approval;
		await waitForPills(tui, ["Subagent: Look around · done ×"]);
	});

	it("shows no pill once the TUI was in another conversation", async () => {
		const started = await delegated([ONE], { whenUnattached: "close" });
		const { harness, tui, children, session } = started;
		await waitForPills(tui, ["Subagent: Look around"]);
		children.release(ONE);
		await waitForPills(tui, ["Subagent: Look around · done ×"]);
		// The turn that hears of its end goes first: a client leaves no running conversation.
		await vi.waitFor(() => {
			expect(session.messages.map((message) => message.role)).toContain("custom");
			expect(session.isStreaming).toBe(false);
		});
		const ref = await harness.storeSession("the other one");
		expect(await tui.resume(ref)).toMatchObject({ cancelled: false });
		await waitForScreen(tui, "the other one");
		expect(await pills(tui)).toBeUndefined();
		const back = session.sessionManager.getSessionRef()!;
		await vi.waitFor(() => expect(harness.host.get(back.sessionId)).toBeUndefined());
		expect(await tui.resume(back)).toMatchObject({ cancelled: false });
		await waitForScreen(tui, "Delegate it");
		expect(await pills(tui)).toBeUndefined();
		await expectMain(started);
	});

	it("shows no pill in a TUI that starts after it ended", async () => {
		const { tui } = await start({
			before: async (conversation) => {
				const { children, subagent, job } = await delegate(conversation, [ONE]);
				await vi.waitFor(() => expect(subagent(ONE)).toBeDefined());
				children.release(ONE);
				await vi.waitFor(() => expect(job()?.outcome).toBe("completed"));
			},
		});
		await waitForScreen(tui, "Delegate it", EDITOR);
		expect(await pills(tui)).toBeUndefined();
	});
});

describe("a subagent's response that failed", () => {
	const TASK = "inspect the login flow";
	const LIMIT = { kind: "rate_limit", retryable: true, message: "Too many requests" } as const;

	/** The tab of a held background subagent whose failed requests are retried after `baseDelayMs`. */
	async function retrying(baseDelayMs: number) {
		const started = await delegated([TASK], {
			globalSettings: { ...SETTINGS, retry: { enabled: true, maxRetries: 3, baseDelayMs } },
		});
		await waitForScreen(started.tui, "[ Main ]");
		started.tui.terminal.sendInput(ALT_J);
		await waitForScreen(started.tui, BAR, `› ${TASK}`);
		// The parent's three requests and the child's one.
		await vi.waitFor(() => expect(started.harness.faux.state.callCount).toBe(4), { timeout: 5_000 });
		return started;
	}

	it("says why below what it said and called before, whose unanswered call failed with it", async () => {
		const { tui, children } = await delegated([TASK]);
		await waitForScreen(tui, "[ Main ]");
		tui.terminal.sendInput(ALT_J);
		children.say(TASK, "Looking around.");
		await waitForScreen(tui, "Looking around.", "⡱⢎ ls");
		children.fail(TASK, {
			content: [fauxText("Halfway there."), fauxToolCall("read", { path: "README.md" })],
			error: { kind: "server", retryable: false, message: "The stream broke off." },
		});
		expect(transcript(await waitForScreen(tui, "⡱⢎ failed · read-only", "[failure]"))).toEqual([
			`› ${TASK}`,
			"",
			"Looking around.",
			"⡱⢎ ls",
			"",
			"Halfway there.",
			"⡱⢎ read  README.md",
			"",
			"[failure] The stream broke off.",
		]);
	});

	it("says why while the subagent waits to retry it", async () => {
		const { harness, tui, children, subagent } = await retrying(30_000);
		children.fail(TASK, { error: LIMIT });
		const waiting = await waitForScreen(tui, "[failure]", "⠊⠱ running · read-only");
		expect(transcript(waiting)).toEqual([`› ${TASK}`, "", "[failure] Too many requests"]);
		expect(subagent(TASK)).toMatchObject({ state: "running" });
		expect(subagent(TASK)?.outcome).toBeUndefined();
		expect(harness.faux.state.callCount).toBe(4);
	});

	it("stays above what the subagent says after a retry that worked", async () => {
		const { tui, children } = await retrying(1);
		children.fail(TASK, { error: LIMIT });
		children.release(TASK);
		expect(transcript(await waitForScreen(tui, "Report of", "⢾⡷ completed · read-only"))).toEqual([
			`› ${TASK}`,
			"",
			"[failure] Too many requests",
			"",
			`Report of ${TASK}`,
		]);
	});
});

describe("the keys of a work tab", () => {
	const TASK = "inspect the login flow";
	const QUESTION = "Cancel this work? Enter confirm · Esc keep";

	/** A conversation with a held subagent for each of `tasks`, whose first tab shows. */
	async function inTab(tasks: readonly string[] = [TASK]) {
		const started = await delegated(tasks);
		await waitForScreen(started.tui, "[ Main ]");
		await vi.waitFor(() => expect(started.subagent(tasks[0]!)).toBeDefined());
		started.tui.terminal.sendInput(ALT_J);
		await waitForScreen(started.tui, `› ${tasks[0]}`, `${BAR}c cancel · d detail · f pause · `);
		return started;
	}

	it("hold the view with f while output comes in, and follow it again with a second f", async () => {
		const { tui, children } = await inTab();
		children.say(TASK, LONG);
		await waitForScreen(tui, "finding number 60", "⡱⢎ ls");
		tui.terminal.sendInput("f");
		const paused = await waitForScreen(tui, "Scroll paused", " · f follow · ");
		expect(paused).toContain("finding number 60");
		children.say(TASK, "Something newer.");
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(contentRows(await renderedScreen(tui), true)).toEqual(contentRows(paused, true));
		tui.terminal.sendInput("f");
		await waitForScreen(tui, "Following latest", "Something newer.", " · f pause · ");
	});

	it("cancel a single background subagent together with its job with c, once that is confirmed", async () => {
		const started = await inTab();
		const { harness, tui, session, subagent, job } = started;
		const calls = harness.faux.state.callCount;
		tui.terminal.sendInput("c");
		expect(await waitForScreen(tui, QUESTION)).not.toContain(BAR);
		tui.terminal.sendInput(ESCAPE);
		await waitForScreen(tui, `› ${TASK}`, `${BAR}c cancel`);
		expect([subagent(TASK)?.outcome, job()?.outcome]).toEqual([undefined, undefined]);

		for (const key of ["c", ENTER]) tui.terminal.sendInput(key);
		const ended = await waitForScreen(tui, "cancelled · read-only", "Subagent: Look around · cancelled ]", BAR);
		expect(ended).not.toContain("c cancel");
		expect([subagent(TASK)?.outcome, job()?.outcome]).toEqual(["cancelled", "cancelled"]);
		expect(transcript(await waitForScreen(tui, "[aborted]")).at(-1)).toBe("[aborted] Operation aborted");
		tui.terminal.sendInput(ESCAPE);
		await expectMain(started);
		expect(await pills(tui)).toBeUndefined();
		// The agent hears nothing of it.
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(session.messages.map((message) => message.role)).not.toContain("custom");
		expect(session.isStreaming).toBe(false);
		expect(harness.faux.state.callCount).toBe(calls);
	});

	it("cancel only the subagent shown of several, and ask anew in another tab", async () => {
		const tasks = ["inspect one", "inspect two"];
		const { tui, subagent, job } = await inTab(tasks);
		tui.terminal.sendInput("c");
		await waitForScreen(tui, QUESTION);
		tui.terminal.sendInput(ALT_J);
		expect(await waitForScreen(tui, `› ${tasks[1]}`, BAR)).not.toContain("Cancel this work?");
		tui.terminal.sendInput(ENTER);
		for (const key of ["c", ENTER]) tui.terminal.sendInput(key);
		await waitForScreen(tui, "cancelled · read-only", BAR);
		expect(tasks.map((task) => subagent(task)?.outcome)).toEqual([undefined, "cancelled"]);
		expect(job()?.outcome).toBeUndefined();
	});

	it("show why a cancel was refused, and stay in the tab", async () => {
		const { tui, subagent } = await inTab();
		vi.spyOn(tui.store.client, "intent").mockRejectedValueOnce(new Error("The host is busy"));
		for (const key of ["c", ENTER]) tui.terminal.sendInput(key);
		await waitForScreen(tui, "The host is busy", `${BAR}c cancel`, `› ${TASK}`);
		expect(subagent(TASK)?.outcome).toBeUndefined();
	});

	it("open the inspector on the tab's work with d, which returns to the tab", async () => {
		const started = await inTab(["inspect one", "inspect two"]);
		const { tui, subagent } = started;
		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, "› inspect two");
		const bar = tui.ui.getFocusedComponent();
		tui.terminal.sendInput("d");
		await waitForScreen(tui, "─ Work ", subagent("inspect two")!.workId, "scout: inspect two");
		tui.terminal.sendInput(ESCAPE);
		await waitForScreen(tui, "3 running");
		tui.terminal.sendInput(ESCAPE);
		await waitForScreen(tui, `${BAR}c cancel`, "› inspect two");
		expect(tui.ui.getFocusedComponent() === bar).toBe(true);
		tui.terminal.sendInput(ESCAPE);
		await expectMain(started);
	});
});

describe("the main conversation while a work tab shows", () => {
	it.each([
		["Escape", ESCAPE],
		["Ctrl+C", CTRL_C],
	])("runs on when %s leaves the tab, and names its keys only on Main", async (_name, key) => {
		const started = await delegated(["inspect the login flow"]);
		const { tui, session, answerParent } = started;
		const reply = held("Main is done.");
		answerParent(reply.step);
		const run = session.prompt("work on main");
		await reply.started;
		await vi.waitFor(() => expect(tui.store.phase?.operation).toBe("turn"));
		await tui.submit("steer me");
		void tui.submit("!sleep 30");
		const hints = ["to interrupt)", "to edit all queued messages", "Running ("];
		const goesOn = ["Working... (", "Steering: steer me"];
		await waitForScreen(tui, ...goesOn, ...hints);

		tui.terminal.sendInput(ALT_J);
		const tab = await waitForScreen(tui, BAR, ...goesOn);
		for (const hint of hints) expect(tab).not.toContain(hint);
		// The label is written again every second.
		await new Promise((resolve) => setTimeout(resolve, 1_100));
		expect(await renderedScreen(tui)).not.toContain("to interrupt");

		tui.terminal.sendInput(key);
		await waitForScreen(tui, ...goesOn, ...hints);
		await expectMain(started);
		expect(session.isStreaming).toBe(true);
		reply.release();
		await run;
		await waitForScreen(tui, "Main is done.");
		const replies = session.messages.filter((message) => message.role === "assistant");
		expect(replies.map((message) => message.stopReason)).not.toContain("aborted");
		// The command still runs: on Main, Escape stops it.
		tui.terminal.sendInput(ESCAPE);
		await waitForScreenWithout(tui, "Running (");
	});

	/** Work that runs until it is cancelled: a summary's request would quote a held subagent's task. */
	const longWork: ExtensionFactory = (volt) => {
		volt.registerWorkKind("job");
		volt.registerCommand("start-work", {
			handler: async (_args, ctx) => {
				await ctx.startWork("job", { title: "Long work" }, async ({ signal }) => {
					await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
					return { outcome: "cancelled" };
				});
			},
		});
	};
	const WORK_BAR = "Viewing work (read-only) · Esc back to Main";

	async function withLongWork(): Promise<Started> {
		const started = await start({ extension: longWork, responses: ["first reply", "second reply"] });
		await started.session.prompt("first question");
		await started.session.prompt("second question");
		await started.tui.submit("/start-work");
		await waitForScreen(started.tui, "Work: Long work", "Viewing Main conversation · 1 work item");
		return started;
	}

	/** The label names its key on Main alone, and `running` holds throughout. */
	async function expectHintOnMainOnly(tui: TuiModeFixture, label: string, running: () => void): Promise<void> {
		await waitForScreen(tui, `${label} (`, "to cancel)");
		tui.terminal.sendInput(ALT_J);
		expect(await waitForScreen(tui, WORK_BAR, label)).not.toContain("to cancel");
		running();
		tui.terminal.sendInput(ESCAPE);
		expect(await waitForScreen(tui, `${label} (`, "to cancel)")).not.toContain(WORK_BAR);
		running();
	}

	it("keeps a compaction's label without its key in a tab, also of one that started there", async () => {
		const { harness, tui, access } = await withLongWork();
		const compacts = () => expect(tui.store.phase?.operation).toBe("compaction");
		const label = "Compacting context...";
		const first = held("The conversation so far, summarized.");
		harness.faux.setResponses([first.step]);
		const compacting = access.handleCompactCommand();
		await first.started;
		await expectHintOnMainOnly(tui, label, compacts);
		first.release();
		await compacting;
		await waitForScreenWithout(tui, label);

		tui.terminal.sendInput(ALT_J);
		await waitForScreen(tui, WORK_BAR);
		const second = held("Summarized again.");
		harness.faux.setResponses([fauxAssistantMessage("third reply"), second.step]);
		await harness.startup.session.prompt("third question");
		const again = access.handleCompactCommand();
		await second.started;
		expect(await waitForScreen(tui, WORK_BAR, label)).not.toContain("to cancel");
		tui.terminal.sendInput(ESCAPE);
		await waitForScreen(tui, `${label} (`, "to cancel)");
		compacts();
		second.release();
		await again;
	});

	it("keeps a branch summary's label without its key in a tab", async () => {
		const { harness, tui } = await withLongWork();
		const summary = held("The branch, summarized.");
		harness.faux.setSimpleResponses([summary.step]);
		void tui.submit("/tree");
		await waitForScreen(tui, "Session Tree", "assistant: second reply");
		for (const key of ["\x1b[A", "\x1b[A", ENTER]) tui.terminal.sendInput(key);
		await waitForScreen(tui, "Summarize branch?");
		for (const key of ["\x1b[B", ENTER]) tui.terminal.sendInput(key);
		await summary.started;
		await expectHintOnMainOnly(tui, "Summarizing branch...", () =>
			expect(tui.store.phase?.operation).toBe("navigation"),
		);
		summary.release();
		await waitForScreen(tui, "Navigated to selected point");
	});
});

describe("a work tab over a lost connection", () => {
	it.each(["goes on", "ended"])(
		"shows what came in meanwhile once the client is back, of work that %s",
		async (how) => {
			const task = "inspect the login flow";
			const { tui, connector, children, session } = await delegated([task], { keepsOpen: true });
			const observed = observations(tui);
			await waitForScreen(tui, "[ Main ]");
			tui.terminal.sendInput(ALT_J);
			await waitForScreen(tui, BAR, `› ${task}`);
			const child = session.work.list().find((record) => record.kind === "subagent")!;

			const reopen = Promise.withResolvers<void>();
			connector.reopen = reopen.promise;
			connector.lose();
			await vi.waitFor(() => expect(openOf(observed())).toEqual([]));
			const news = how === "ended" ? `Report of ${task}` : "Found while nobody listened.";
			if (how === "ended") {
				children.release(task);
				await session.work.settled(child.workId);
			} else {
				children.say(task, news);
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			const waiting = await renderedScreen(tui);
			expect(waiting).toContain(`› ${task}`);
			expect(waiting).not.toContain(news);

			reopen.resolve();
			await waitForScreen(tui, news, `› ${task}`, BAR);
			if (how === "ended") return;
			children.say(task, "And it goes on.");
			await waitForScreen(tui, "And it goes on.");
			expect(openOf(observed())).toHaveLength(1);
		},
	);
});
