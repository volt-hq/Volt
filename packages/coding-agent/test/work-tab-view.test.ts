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
} from "../src/modes/interactive/components/work-inspector.ts";
import { WorkTabBar, type WorkTabSource, WorkTabView } from "../src/modes/interactive/components/work-tab-view.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const PAGE_UP = "\x1b[5~";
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
	text: string | undefined;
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

	newestOutput(): string | undefined {
		return this.text;
	}

	change(change: { view?: WorkItemView; text?: string }): void {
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

	it("follows the newest output, and keeps the lines in view while it is scrolled up", async () => {
		const source = new FakeSource(job());
		const { view, terminal, screen } = await mount(source);
		source.text = newest(1_000);
		view.show();
		expect(source.opened).toHaveLength(0);
		expect((await screen()).at(-1)).toMatch(/^line 1000 /);
		source.change({ text: newest(1_001) });
		expect((await screen()).at(-1)).toMatch(/^line 1001 /);

		terminal.sendInput(PAGE_UP);
		const paused = await screen();
		expect(paused[0]).toContain("Scroll paused");
		expect(paused.at(-1)).not.toMatch(/^line 1001 /);
		// The window moved past every line that was in it.
		source.change({ text: newest(3_000) });
		expect(newest(3_000)).not.toContain("line 1001 ");
		expect(await screen()).toEqual(paused);
		terminal.sendInput(END);
		const latest = await screen();
		expect(latest.at(-1)).toMatch(/^line 3000 /);
		expect(latest[0]).toContain("Following latest");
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
	const text = (bar: WorkTabBar, width = 100) => stripAnsi(bar.render(width).lines.join("\n"));

	it.each([
		["subagent", "subagent"],
		["job", "job"],
		["review", "review"],
		["host_action", "action"],
		["ext:swarm-review/run", "work"],
	] as const)("names %s work and the keys that leave it", (kind, noun) => {
		const bar = new WorkTabBar(() => work({ kind }), vi.fn());
		expect(text(bar)).toMatch(
			new RegExp(`^Viewing ${noun} \\(read-only\\) · Esc back to Main · (?:Alt|Option)\\+J next tab$`),
		);
		for (let width = 1; width <= 80; width++) expect(visibleWidth(text(bar, width))).toBeLessThanOrEqual(width);
	});

	it("names the first key bound, and none where none is", () => {
		const bar = new WorkTabBar(() => work(), vi.fn());
		setKeybindings(new KeybindingsManager({ "tui.select.cancel": ["f7", "escape"], "app.work.tab.next": [] }));
		expect(text(bar)).toBe("Viewing subagent (read-only) · F7 back to Main");
	});

	it("goes back on the cancel keys and ignores what is typed or pasted", () => {
		const onClose = vi.fn();
		const bar = new WorkTabBar(() => work(), onClose);
		for (const data of ["x", "\r", "\x1b[A", "\x1b[200~pasted\x1b[201~"]) bar.handleInput(data);
		expect(onClose).not.toHaveBeenCalled();
		bar.handleInput("\x1b");
		bar.handleInput("\x03");
		expect(onClose).toHaveBeenCalledTimes(2);
	});
});
