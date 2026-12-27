/** One work tab over a work source of the test's: its rows, its heading, what it observes, and the bar below it. */

import type { ClientWorkItem } from "@hansjm10/volt-protocol";
import { getKeybindings, Markdown, setKeybindings, TuiAltScreen, visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { initTheme } from "../src/core/theme/runtime.ts";
import type {
	WorkConversation,
	WorkItemView,
	WorkOpenResult,
	WorkOutputTail,
} from "../src/modes/interactive/components/work-inspector.ts";
import {
	WorkTabBar,
	type WorkTabBarOptions,
	type WorkTabSource,
	WorkTabView,
} from "../src/modes/interactive/components/work-tab-view.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const HOME = "\x1b[H";
const END = "\x1b[F";

const previousBindings = getKeybindings();
const disposals: Array<() => void> = [];

beforeEach(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});
afterEach(() => {
	for (const dispose of disposals.splice(0).reverse()) dispose();
	setKeybindings(previousBindings);
	vi.restoreAllMocks();
});

function work(overrides: Partial<ClientWorkItem> = {}, view: Partial<WorkItemView> = {}): WorkItemView {
	const item: ClientWorkItem = {
		workId: "work-1",
		kind: "subagent",
		title: "scout: inspect auth",
		cancellable: true,
		delivery: "none",
		resume: true,
		state: "running",
		startedOrdinal: 1,
		updatedOrdinal: 1,
		...overrides,
	};
	return { item, suspended: false, actions: { cancel: true, resume: false, open: item.kind === "subagent" }, ...view };
}

/** A conversation whose messages the test changes. */
class FakeConversation implements WorkConversation {
	readonly title = "scout: inspect auth";
	live = true;
	held: readonly unknown[];
	readonly dispose = vi.fn(() => {
		this.live = false;
	});
	private readonly listeners = new Set<() => void>();

	constructor(messages: readonly unknown[]) {
		this.held = messages;
	}

	messages(): readonly unknown[] {
		return this.held;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	show(messages: readonly unknown[]): void {
		this.held = messages;
		for (const listener of this.listeners) listener();
	}
}

/** One work item, its output, and the conversations its openings give, in order. */
class FakeSource implements WorkTabSource {
	view: WorkItemView;
	tail: WorkOutputTail | undefined;
	readonly opened: PromiseWithResolvers<WorkOpenResult>[] = [];
	private readonly listeners = new Set<() => void>();

	constructor(view: WorkItemView) {
		this.view = view;
	}

	items(): readonly WorkItemView[] {
		return [this.view];
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	open(): Promise<WorkOpenResult> {
		const opening = Promise.withResolvers<WorkOpenResult>();
		this.opened.push(opening);
		return opening.promise;
	}

	newestOutputTail(): WorkOutputTail | undefined {
		return this.tail;
	}

	change(change: { view?: WorkItemView; tail?: WorkOutputTail }): void {
		Object.assign(this, change);
		for (const listener of [...this.listeners]) listener();
	}

	/** Answer the newest opening with `conversation`. */
	async answer(conversation: WorkConversation): Promise<void> {
		this.opened.at(-1)?.resolve({ kind: "view", conversation });
		await Promise.resolve();
	}
}

function createView(source: FakeSource) {
	const requestRender = vi.fn<() => void>();
	const view = new WorkTabView({
		source,
		workId: "work-1",
		pill: () => source.view,
		scrollbar: "hidden",
		requestRender,
	});
	disposals.push(() => view.dispose());
	return { view, requestRender };
}

/** The tab filling a fullscreen terminal, whose keys scroll its list. */
async function mount(source: FakeSource, { columns = 60, rows = 12 } = {}) {
	const { view, requestRender } = createView(source);
	const terminal = new VirtualTerminal(columns, rows);
	const tui = new TuiAltScreen(terminal);
	requestRender.mockImplementation(() => tui.requestRender());
	tui.setLayoutRoot(view);
	tui.start();
	disposals.push(() => tui.stop());
	const screen = async (): Promise<string[]> => {
		tui.renderNow();
		await terminal.waitForRender();
		return terminal.getViewport().map((line) => line.trimEnd());
	};
	return { view, terminal, screen };
}

const user = (text: string) => ({ role: "user", content: text });
const says = (text: string, ...calls: string[]) => ({
	role: "assistant",
	content: [
		{ type: "text", text },
		...calls.map((id) => ({ type: "toolCall", id, name: "read", arguments: { path: `${id}.ts` } })),
	],
});
const result = (toolCallId: string, isError = false) => ({ role: "toolResult", toolCallId, isError, content: [] });

describe("a subagent's tab", () => {
	it("draws each message once, and of a changed conversation only the message that changed, with 800 turns", async () => {
		const turns = Array.from({ length: 800 }, (_, turn) => [
			user(`question ${turn}`),
			says(`answer ${turn}`, `call-${turn}`),
			result(`call-${turn}`),
		]).flat();
		const source = new FakeSource(work());
		const { view } = createView(source);
		const conversation = new FakeConversation([...turns, says("The first")]);
		view.show();
		await source.answer(conversation);
		const layout = (): string => {
			const { frame, lineOffset } = view.list.layoutViewport(100, 30, () => undefined);
			return stripAnsi(frame.lines.slice(lineOffset, lineOffset + 30).join("\n"));
		};
		expect(layout()).toContain("The first");
		view.list.measureHeight(100);
		const streamed = view.list.rowAt(view.list.rowCount - 1)?.key;

		const draws = vi.spyOn(Markdown.prototype, "render");
		for (let frame = 0; frame < 5; frame++) layout();
		expect(draws).toHaveBeenCalledTimes(0);

		conversation.show([...turns, says("The first words")]);
		expect(layout()).toContain("The first words");
		expect(draws).toHaveBeenCalledTimes(1);
		layout();
		expect(draws).toHaveBeenCalledTimes(1);

		// Its entry committed, and another message follows.
		conversation.show([...turns, says("The first words."), user("go on")]);
		expect(layout()).toContain("› go on");
		expect(draws).toHaveBeenCalledTimes(2);
		expect(view.list.rowPosition(streamed!)).toBe(view.list.rowCount - 2);
		view.list.measureHeight(100);
		expect(draws).toHaveBeenCalledTimes(2);
	});

	it("draws a call again when its result arrives, and marks where the user's prompts start", async () => {
		const source = new FakeSource(work());
		const { view, screen } = await mount(source);
		const messages = [user("look at it"), says("Reading.", "a", "b")];
		const conversation = new FakeConversation(messages);
		view.show();
		await source.answer(conversation);
		expect((await screen()).join("\n")).toMatch(/⠊⠱ read {2}a\.ts\n⠊⠱ read {2}b\.ts/);
		conversation.show([...messages, result("b", true), result("a")]);
		expect((await screen()).join("\n")).toMatch(/⢾⡷ read {2}a\.ts\n⡱⢎ read {2}b\.ts/);
		expect([0, 1].map((position) => view.list.rowAt(position)?.prompt)).toEqual([true, false]);
		expect(view.list.rowCount).toBe(2);
	});

	it("says that it opens, why it could not, and that nothing was said yet", async () => {
		const source = new FakeSource(work());
		const { view, screen } = await mount(source);
		view.show();
		expect((await screen()).join("\n")).toContain("Opening the conversation…");
		source.opened[0]!.reject(new Error("The conversation of subagent sa_1 was not kept"));
		await vi.waitFor(async () =>
			expect((await screen()).join("\n")).toContain("The conversation of subagent sa_1 was not kept"),
		);
		view.reconnected();
		await source.answer(new FakeConversation([]));
		const shown = (await screen()).join("\n");
		expect(shown).toContain("No messages yet.");
		expect(shown).not.toContain("was not kept");
	});

	it("observes only while it shows: a left tab, and one left before it opened, release their conversation", async () => {
		const source = new FakeSource(work());
		const { view, requestRender } = createView(source);
		const first = new FakeConversation([user("one")]);
		view.show();
		await source.answer(first);
		view.hide();
		expect(first.dispose).toHaveBeenCalledOnce();

		view.show();
		view.hide();
		const late = new FakeConversation([user("one")]);
		requestRender.mockClear();
		await source.answer(late);
		expect(late.dispose).toHaveBeenCalledOnce();
		source.change({});
		view.reconnected();
		expect(requestRender).not.toHaveBeenCalled();
		expect(source.opened).toHaveLength(2);
	});

	it("shows the rows it had, where they were scrolled to, until it is open again", async () => {
		const source = new FakeSource(work());
		const { view, terminal, screen } = await mount(source);
		const messages = Array.from({ length: 30 }, (_, index) => user(`message ${index}`));
		view.show();
		await source.answer(new FakeConversation(messages));
		await screen();
		terminal.sendInput(PAGE_UP);
		terminal.sendInput(PAGE_UP);
		const before = await screen();
		expect(before[0]).toContain("Scroll paused");
		expect(before.join("\n")).not.toContain("message 29");
		view.hide();
		view.show();
		expect(await screen()).toEqual(before);
		await source.answer(new FakeConversation([...messages.map((message) => ({ ...message })), user("newer")]));
		expect(await screen()).toEqual(before);
		terminal.sendInput(END);
		const after = await screen();
		expect(after.at(-1)).toBe("› newer");
		expect(after[0]).toContain("Following latest");
	});

	it("opens its conversation again once the client reconnected, and once suspended work runs again", async () => {
		const source = new FakeSource(work());
		const { view } = createView(source);
		const lost = new FakeConversation([user("one")]);
		view.show();
		await source.answer(lost);
		// Live state sent afresh over a connection that was never lost.
		view.reconnected();
		expect(source.opened).toHaveLength(1);
		lost.live = false;
		view.reconnected();
		expect(source.opened).toHaveLength(2);
		// After the restart the work waits: its log shows.
		source.change({ view: work({}, { suspended: true }) });
		const log = new FakeConversation([user("one")]);
		log.live = false;
		await source.answer(log);
		expect(lost.dispose).toHaveBeenCalledOnce();
		source.change({ view: work({ updatedOrdinal: 2 }, { suspended: true }) });
		expect(source.opened).toHaveLength(2);
		source.change({ view: work({ updatedOrdinal: 3 }) });
		expect(source.opened).toHaveLength(3);
		// Work that ends while it waits runs no more.
		source.change({ view: work({}, { suspended: true }) });
		source.change({ view: work({ outcome: "cancelled" }) });
		expect(source.opened).toHaveLength(3);
	});

	it.each([
		["its live value", work()],
		["its record", work({ updatedOrdinal: 2 }, { suspended: true })],
	])("opens resumed work again once it is live and recorded as running, when %s comes first", async (_, first) => {
		const source = new FakeSource(work({}, { suspended: true }));
		const { view, screen } = await mount(source);
		const closedLog = () => {
			const log = new FakeConversation([user("one")]);
			log.live = false;
			return log;
		};
		view.show();
		await source.answer(closedLog());
		// Its conversation is not open yet: whatever opens it now still reads the closed log.
		source.change({ view: first });
		await source.answer(closedLog());
		const openings = source.opened.length;

		source.change({ view: work({ updatedOrdinal: 2 }) });
		expect(source.opened).toHaveLength(openings + 1);
		const running = new FakeConversation([user("one")]);
		await source.answer(running);
		running.show([user("one"), says("Going on.")]);
		expect((await screen()).join("\n")).toContain("Going on.");
		// While it is live, later records open nothing.
		source.change({ view: work({ updatedOrdinal: 3 }) });
		expect(source.opened).toHaveLength(openings + 1);
	});
});

describe("a job's tab", () => {
	const job = (overrides: Partial<ClientWorkItem> = {}, view: Partial<WorkItemView> = {}) =>
		work({ kind: "job", title: "npm test", ...overrides }, view);
	/** The newest 12,000 characters of a job that printed `count` lines, as `work_output` gives them. */
	const newest = (count: number) =>
		Array.from({ length: count }, (_, index) => `line ${index + 1} ${"x".repeat(30)}`)
			.join("\n")
			.slice(-12_000);

	const tail = (text: string, flags: Partial<WorkOutputTail> = {}): WorkOutputTail => ({
		text,
		truncated: false,
		partial: false,
		final: false,
		...flags,
	});

	it.each([
		{ truncated: true, partial: false, notice: " · older output dropped" },
		{ truncated: false, partial: true, notice: " · newest part" },
		{ truncated: true, partial: true, notice: " · older output dropped" },
		{ truncated: false, partial: false, notice: "" },
	])(
		"cuts the title before the first frame's notice (truncated: $truncated, partial: $partial)",
		({ truncated, partial, notice }) => {
			const source = new FakeSource(job({ title: "x".repeat(100) }));
			source.tail = tail("output marker", { truncated, partial });
			const { view } = createView(source);
			view.show();
			const lines = view.render(80).lines.map(stripAnsi);
			const suffix = `… · ⠊⠱ running · read-only · Following latest${notice}`;
			expect(lines[0]).toBe("x".repeat(80 - visibleWidth(suffix)) + suffix);
			expect(lines.slice(1)).toContain("output marker");
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		},
	);

	/** Check the heading and row synchronously, before another scheduled redraw can fix a stale heading. */
	function expectResumed(view: WorkTabView, line: number, notice: string) {
		const lines = view.render(80).lines.map(stripAnsi);
		expect(lines[0]).toBe(`npm test · ⠊⠱ running · read-only · Following latest${notice}`);
		expect(lines.at(-1)).toContain(`line ${line} `);
	}

	it("follows the newest output, and keeps the lines in view while it is scrolled up", async () => {
		const source = new FakeSource(job());
		const { view, terminal, screen } = await mount(source, { columns: 80 });
		source.tail = tail(newest(1_000), { partial: true });
		view.show();
		expect(source.opened).toHaveLength(0);
		expect((await screen()).at(-1)).toMatch(/^line 1000 /);
		source.change({ tail: tail(newest(1_001), { partial: true }) });
		expect((await screen()).at(-1)).toMatch(/^line 1001 /);

		terminal.sendInput(PAGE_UP);
		const paused = await screen();
		expect(paused[0]).toContain("Scroll paused · newest part");
		expect(paused.at(-1)).not.toMatch(/^line 1001 /);
		source.change({ tail: tail(newest(1_001), { truncated: true }) });
		expect(await screen()).toEqual(paused);
		// The window moved past every line that was in it.
		source.change({ tail: tail(newest(3_000), { truncated: true, partial: true }) });
		expect(newest(3_000)).not.toContain("line 1001 ");
		expect(await screen()).toEqual(paused);
		view.hide();
		view.show();
		expect(await screen()).toEqual(paused);
		terminal.sendInput(END);
		expectResumed(view, 3_000, " · older output dropped");
		const latest = await screen();
		expect(latest.at(-1)).toMatch(/^line 3000 /);
		expect(latest[0]).toContain("Following latest");
	});

	it("updates flags without new text, holds them at Home and resumes when Page Down reaches the bottom", async () => {
		const source = new FakeSource(job());
		const { view, terminal, screen } = await mount(source, { columns: 80 });
		source.tail = tail(newest(15));
		view.show();
		const initial = await screen();
		source.change({ tail: tail(newest(15), { truncated: true }) });
		const changed = await screen();
		expect(changed[0]).toContain("Following latest · older output dropped");
		expect(changed.slice(1)).toEqual(initial.slice(1));
		terminal.sendInput(HOME);
		const paused = await screen();
		expect(paused[0]).toContain("Scroll paused · older output dropped");
		expect(paused[2]).toMatch(/^line 1 /);
		source.change({ tail: tail(newest(40), { partial: true }) });
		expect(await screen()).toEqual(paused);
		terminal.sendInput(PAGE_DOWN);
		expectResumed(view, 40, " · newest part");
		expect((await screen()).at(-1)).toMatch(/^line 40 /);
	});

	it("holds the lines in view while following is off, and shows the newest once it is on again", async () => {
		const source = new FakeSource(job());
		const { view, screen } = await mount(source, { columns: 80 });
		source.tail = tail(newest(1_000), { partial: true });
		view.show();
		const following = await screen();
		view.toggleFollow();
		const paused = await screen();
		expect(paused[0]).toContain("Scroll paused · newest part");
		expect(paused.slice(1)).toEqual(following.slice(1));
		source.change({ tail: tail(newest(1_001), { truncated: true }) });
		expect(await screen()).toEqual(paused);
		view.toggleFollow();
		expectResumed(view, 1_001, " · older output dropped");
		const latest = await screen();
		expect(latest[0]).toContain("Following latest");
		expect(latest.at(-1)).toMatch(/^line 1001 /);
	});

	it("holds content shorter than the screen too, also once it grows past it", async () => {
		const source = new FakeSource(job());
		const { view, screen } = await mount(source, { columns: 80 });
		source.tail = tail(newest(3), { truncated: true });
		view.show();
		await screen();
		view.toggleFollow();
		const paused = await screen();
		expect(paused[0]).toContain("Scroll paused · older output dropped");
		expect(paused.join("\n")).toContain("line 3 ");
		source.change({ tail: tail(newest(40)) });
		expect(await screen()).toEqual(paused);
		view.toggleFollow();
		expectResumed(view, 40, "");
		expect((await screen()).at(-1)).toMatch(/^line 40 /);
	});

	it.each([
		{ output: tail(" \n\t", { partial: true }), notice: " · newest part" },
		{ output: tail("\n\n", { truncated: true }), notice: " · older output dropped" },
		{ output: tail(" \n\t"), notice: "" },
	])("only reports no output for a complete blank tail (notice: '$notice')", ({ output, notice }) => {
		const source = new FakeSource(job({ progress: { text: "Writing results" } }));
		source.tail = output;
		const { view } = createView(source);
		view.show();
		const running = view.render(80).lines.map(stripAnsi);
		expect(running[0]).toContain(`Following latest${notice}`);
		expect(running.slice(1).filter(Boolean)).toEqual(
			notice ? ["Writing results"] : ["No output yet.", "Writing results"],
		);

		source.change({ view: job({ outcome: "completed" }), tail: { ...output, final: true } });
		const ended = view.render(80).lines.map(stripAnsi);
		expect(ended[0]).toContain(`Following latest${notice}`);
		expect(ended.slice(1).filter(Boolean)).toEqual(notice ? [] : ["No output was produced."]);
	});

	it("says that there is no output, with the progress the work reports", async () => {
		const source = new FakeSource(job({ kind: "review", progress: { text: "Verifying 3 findings" } }));
		const { view, screen } = await mount(source);
		view.show();
		expect((await screen()).slice(1, 4)).toEqual(["", "No output yet.", "Verifying 3 findings"]);
		source.change({ view: job({ outcome: "completed" }) });
		const ended = (await screen()).join("\n");
		expect(ended).toContain("No output was produced.");
		expect(ended).not.toContain("Verifying");
	});

	it("names the work and its state in the heading, and cuts the title first", async () => {
		const source = new FakeSource(job({ title: "npm run a long check\nof everything" }));
		const { view } = createView(source);
		const heading = (width: number) => stripAnsi(view.render(width).lines[0]!);
		expect(heading(100)).toBe("npm run a long check of everything · ⠊⠱ running · read-only · Following latest");
		expect(heading(60)).toBe("npm run a long … · ⠊⠱ running · read-only · Following latest");
		for (let width = 1; width <= 100; width++) expect(visibleWidth(heading(width))).toBeLessThanOrEqual(width);
	});
});

describe("the bar below a tab", () => {
	const ESCAPE = "\x1b";
	const ENTER = "\r";
	const QUESTION = "Cancel this work? Enter confirm · Esc keep";

	/** A bar over a subagent whose cancel cancels `job-1`; the test changes `state`. */
	function createBar(options: { view?: WorkItemView; following?: boolean; cancelId?: string } = {}) {
		const state = { view: work(), following: true, cancelId: "job-1" as string | undefined, ...options };
		const calls = {
			onClose: vi.fn<WorkTabBarOptions["onClose"]>(),
			onCancel: vi.fn<WorkTabBarOptions["onCancel"]>(),
			onDetail: vi.fn<WorkTabBarOptions["onDetail"]>(),
			onToggleFollow: vi.fn<WorkTabBarOptions["onToggleFollow"]>(),
		};
		const bar = new WorkTabBar({
			pill: () => state.view,
			following: () => state.following,
			cancelId: () => state.cancelId,
			...calls,
		});
		const text = (width = 120) => stripAnsi(bar.render(width).lines.join("\n"));
		const press = (...keys: string[]) => {
			for (const key of keys) bar.handleInput(key);
		};
		/** How often the bar called for something, by its option's name. */
		const called = () =>
			Object.fromEntries(
				Object.entries(calls).flatMap(([name, call]) => (call.mock.calls.length ? [[name, call.mock.calls]] : [])),
			);
		return { bar, state, ...calls, text, press, called };
	}

	it.each([
		["subagent", "subagent"],
		["job", "job"],
		["review", "review"],
		["host_action", "action"],
		["ext:swarm-review/run", "work"],
	] as const)("names %s work, the way back, and the keys of the tab", (kind, noun) => {
		const { text, state } = createBar({ view: work({ kind }) });
		const keys = "Esc back to Main · c cancel · d detail · f pause";
		expect(text()).toMatch(new RegExp(`^Viewing ${noun} \\(read-only\\) · ${keys} · (?:Alt|Option)\\+J next tab$`));
		state.following = false;
		expect(text()).toContain(" · f follow · ");
	});

	it("drops hints from the right on a narrow terminal, and never the way back", () => {
		const { text, state } = createBar({ following: false });
		const full = text();
		for (let width = 16; width <= 120; width++) {
			const shown = text(width);
			expect(visibleWidth(shown), `${width} columns`).toBeLessThanOrEqual(width);
			expect(shown, `${width} columns`).toContain("Esc back to Main");
			// What is left out is at the end, or what the tab shows.
			expect(full, `${width} columns`).toContain(shown);
		}
		expect(text(80)).toBe("Viewing subagent (read-only) · Esc back to Main · c cancel · d detail · f follow");
		expect(text(79)).toBe("Viewing subagent (read-only) · Esc back to Main · c cancel · d detail");
		expect(text(46)).toBe("Esc back to Main");
		for (let width = 1; width < 16; width++) expect(visibleWidth(text(width))).toBeLessThanOrEqual(width);
		state.cancelId = undefined;
		expect(text(80)).toBe("Viewing subagent (read-only) · Esc back to Main · d detail · f follow");
	});

	it("names the first key bound, and none where none is", () => {
		const { text, press, called } = createBar();
		setKeybindings(
			new KeybindingsManager({
				"tui.select.cancel": ["f7", "escape"],
				"app.work.tab.next": [],
				"app.work.tab.cancel": ["ctrl+x", "c"],
				"app.work.tab.detail": [],
				"app.work.tab.follow": "shift+f",
			}),
		);
		expect(text()).toBe("Viewing subagent (read-only) · F7 back to Main · Ctrl+X cancel · Shift+F pause");
		press("d", "f");
		expect(called()).toEqual({});
		press("\x18");
		expect(text()).toBe("Cancel this work? Enter confirm · F7 keep");
	});

	it("goes back on the cancel keys, and ignores what is typed or pasted", () => {
		const { press, called, text } = createBar();
		const before = text();
		press(
			"x",
			"C",
			"D",
			"F",
			ENTER,
			"\x1b[A",
			"\x1b[200~pasted\x1b[201~",
			"\x1b[200~cdf\x1b[201~",
			"\x1b[200~c\x1b[201~",
		);
		expect(called()).toEqual({});
		expect(text()).toBe(before);
		press(ESCAPE, "\x03");
		expect(called()).toEqual({ onClose: [[], []] });
	});

	it("acts on its keys, once for a key held down", () => {
		const { press, called, text } = createBar();
		press("f", "\x1b[102;1:2u", "d", "\x1b[100;1:2u");
		expect(called()).toEqual({ onToggleFollow: [[]], onDetail: [[]] });
		press("\x1b[99;1:2u");
		expect(text()).not.toContain("Cancel this work?");
	});

	it("asks before it cancels, and takes every key but confirm as a no", () => {
		const { press, called, text } = createBar();
		for (const keep of [ESCAPE, "\x03", "c", "d", "f", "y", "\x1b[A", "\x1b[200~\r\x1b[201~"]) {
			// The key held down is no answer.
			press("c", "\x1b[99;1:2u");
			expect(text()).toBe(QUESTION);
			press(keep);
			expect(text(), JSON.stringify(keep)).toContain("Esc back to Main");
			press(ENTER);
		}
		expect(called()).toEqual({});
		press("c", ENTER);
		expect(called()).toEqual({ onCancel: [["job-1"]] });
		expect(text()).toContain("Esc back to Main");
		press(ENTER);
		expect(called()).toEqual({ onCancel: [["job-1"]] });
		press("c");
		for (let width = 1; width <= 60; width++) {
			expect(visibleWidth(text(width))).toBeLessThanOrEqual(width);
			expect(text()).toBe(QUESTION);
		}
	});

	it("drops its question once another tab shows, the work ended, or a cancel would cancel something else", () => {
		const { bar, state, press, called, text } = createBar();
		press("c");
		bar.reset();
		expect(text()).toContain("Esc back to Main");
		press(ENTER);

		for (const cancelId of [undefined, "agent-1"]) {
			state.cancelId = "job-1";
			press("c");
			expect(text()).toBe(QUESTION);
			state.cancelId = cancelId;
			press(ENTER);
			expect(text()).toContain("Esc back to Main");
			// Nor does it come back with the work, as over a lost connection.
			state.cancelId = "job-1";
			expect(text()).toContain("Esc back to Main");
		}
		expect(called()).toEqual({});
	});

	it("neither names nor takes the cancel key without work to cancel", () => {
		const { state, press, called, text } = createBar({ view: work({ outcome: "completed" }) });
		state.cancelId = undefined;
		expect(text()).toMatch(/Esc back to Main · d detail · f pause · /);
		press("c", ENTER);
		expect(text()).toMatch(/Esc back to Main · d detail · f pause · /);
		expect(called()).toEqual({});
	});
});
