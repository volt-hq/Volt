/**
 * The transcript as virtualized rows: fullscreen lays the transcript's rows
 * out through a list, whose prompt rows prompt navigation stops at, and
 * `/transcript` opens the same view from regular mode on the alternate
 * screen, returning to regular mode when it closes. Its bar holds the focus,
 * so the tool output and thinking toggles reach it.
 */

import { fauxAssistantMessage, fauxText, fauxThinking } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import type { TranscriptRows } from "../../src/modes/interactive/client/transcript-rows.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createTuiHarness, type TuiHarness, type TuiModeFixture, waitForScreen } from "./tui-harness.ts";

type ModeAccess = {
	renderer: { readonly mode: "regular" | "fullscreen" };
	editor: unknown;
	chatContainer: TranscriptRows;
};

const SETTINGS = { theme: "dark", quietStartup: true, lsp: { enabled: false }, compaction: { enabled: false } };
const ESC = "\x1b";
const PREVIOUS_PROMPT = "\x1b[1;6A";
const TOGGLE_THINKING = "\x14";
const TOGGLE_TOOL_OUTPUT = "\x0f";
const EXPAND_TURNS = "\x1bo";

const harnesses: TuiHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.restoreAllMocks();
});

/** A conversation of `count` questions, each with a three-line answer. */
async function seed(session: AgentSession, count: number): Promise<void> {
	const model = session.model;
	if (!model) throw new Error("The session has no model");
	for (let index = 1; index <= count; index++) {
		await session.sessionWriter.appendMessage({ role: "user", content: `question ${index}`, timestamp: Date.now() });
		await session.sessionWriter.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: `answer ${index} line one\n\nanswer ${index} line two` }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
	}
}

/** A bash call whose 40 lines of output show only once tool output is expanded. */
async function seedShellCall(session: AgentSession): Promise<void> {
	const model = session.model;
	if (!model) throw new Error("The session has no model");
	await session.sessionWriter.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "seq 40" } }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	});
	await session.sessionWriter.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: Array.from({ length: 40 }, (_, index) => `out ${index + 1}`).join("\n") }],
		isError: false,
		timestamp: Date.now(),
	});
}

async function start(
	tuiMode: "regular" | "fullscreen",
	count: number,
	seedMore?: (session: AgentSession) => Promise<void>,
): Promise<TuiModeFixture> {
	const harness = await createTuiHarness({ globalSettings: SETTINGS });
	harnesses.push(harness);
	await seed(harness.startup.session, count);
	await seedMore?.(harness.startup.session);
	return harness.startMode({ tuiMode, columns: 80, rows: 20 });
}

describe("the transcript's rows", () => {
	it("lays out fullscreen's transcript as a list whose user messages are prompt rows", async () => {
		const tui = await start("fullscreen", 12);
		const access = tui.mode as unknown as ModeAccess;
		await waitForScreen(tui, "answer 12 line two");
		const list = access.chatContainer.list;
		const prompts: string[] = [];
		for (let position = 0; position < list.rowCount; position++) {
			const row = list.rowAt(position);
			if (row?.prompt) prompts.push(list.renderRowAt(position)?.lines.join("\n") ?? "");
		}
		expect(prompts).toHaveLength(12);
		expect(prompts[0]).toContain("question 1");

		// The previous prompt above the top of the view moves to the top.
		const top = (): string => tui.screen().split("\n").slice(0, 2).join("\n");
		tui.terminal.sendInput(PREVIOUS_PROMPT);
		await vi.waitFor(() => expect(top()).toMatch(/question \d+/));
		const first = /question (\d+)/.exec(top())?.[1];
		tui.terminal.sendInput(PREVIOUS_PROMPT);
		await vi.waitFor(() => expect(top()).toContain(`question ${Number(first) - 1}`));
		expect(list.isFollowingEnd).toBe(false);
	});

	it("keeps fullscreen's scroll position when the transcript draws afresh", async () => {
		const tui = await start("fullscreen", 12);
		const access = tui.mode as unknown as ModeAccess;
		await waitForScreen(tui, "answer 12 line two");
		const list = access.chatContainer.list;
		const top = (): string => tui.screen().split("\n").slice(0, 2).join("\n");
		for (let step = 0; step < 4; step++) {
			const before = list.scrollTop;
			tui.terminal.sendInput(PREVIOUS_PROMPT);
			await vi.waitFor(() => expect(list.scrollTop).toBeLessThan(before));
		}
		await vi.waitFor(() => expect(top()).toMatch(/question \d+/));
		const question = /question \d+/.exec(top())?.[0] ?? "";
		const scrollTop = list.scrollTop;

		tui.terminal.sendInput(TOGGLE_THINKING);
		// The status shows at the end of the transcript, below the view: the list laid out the rows drawn afresh.
		await vi.waitFor(() =>
			expect(list.renderRowAt(list.rowCount - 1)?.lines.join("\n")).toContain("Thinking blocks: hidden"),
		);
		await vi.waitFor(() => expect(top()).toContain(question));
		expect(list.scrollTop).toBe(scrollTop);
		expect(list.isFollowingEnd).toBe(false);
	});

	it("opens /transcript from regular mode on the alternate screen and returns to regular mode", async () => {
		const tui = await start("regular", 8);
		const access = tui.mode as unknown as ModeAccess;
		await waitForScreen(tui, "answer 8 line two");

		await tui.submit("/transcript");
		expect(access.renderer.mode).toBe("fullscreen");
		await waitForScreen(tui, "Transcript", "esc", "answer 8 line two");
		expect(tui.ui.getFocusedComponent()).not.toBe(access.editor);

		tui.terminal.sendInput(PREVIOUS_PROMPT);
		await waitForScreen(tui, "question 8");

		tui.terminal.sendInput(ESC);
		await vi.waitFor(() => expect(access.renderer.mode).toBe("regular"));
		expect(tui.ui.getFocusedComponent()).toBe(access.editor);
		const shown = await waitForScreen(tui, "answer 8 line two");
		expect(shown).not.toContain("Transcript ·");
	});

	it("#2009 enters with a reply and navigation bar on every route and restores regular scrollback", async () => {
		const reply = "Completed reply";
		const thought = "Checking the rows";
		const tui = await start("regular", 12, async (session) => {
			await session.sessionWriter.appendMessage({ role: "user", content: "print rows", timestamp: Date.now() });
			await seedShellCall(session);
			await session.sessionWriter.appendMessage(fauxAssistantMessage([fauxThinking(thought), fauxText(reply)]));
		});
		const access = tui.mode as unknown as ModeAccess;
		const history = () => tui.terminal.getScrollBuffer().slice(0, -tui.terminal.rows).join("\n");
		await waitForScreen(tui, reply);
		expect(history()).toContain("answer 1 line one");
		const writes = vi.spyOn(tui.terminal, "write");
		const barText = "Transcript · escape/ctrl+c close";
		for (const [route, ...visible] of [
			[EXPAND_TURNS, "$ seq 40", thought, "Finished turns: expanded"],
			[TOGGLE_TOOL_OUTPUT, "out 40", thought],
			[TOGGLE_THINKING, "out 40", "Thinking...", "Thinking blocks: hidden"],
			["/transcript", "out 40", "Thinking..."],
		] as const) {
			writes.mockClear();
			if (route === "/transcript") await tui.submit(route);
			else tui.terminal.sendInput(route);
			const shown = await waitForScreen(tui, reply, barText, ...visible);
			expect(access.renderer.mode).toBe("fullscreen");
			const bar = tui.ui.getFocusedComponent();
			expect(bar).not.toBe(access.editor);
			if (route === TOGGLE_THINKING || route === "/transcript") expect(shown).not.toContain(thought);

			if (route === "/transcript") {
				for (const [key, expected] of [
					[TOGGLE_TOOL_OUTPUT, "ctrl+o to expand"],
					[TOGGLE_THINKING, thought],
					[EXPAND_TURNS, "Worked for"],
				] as const) {
					tui.terminal.sendInput(key);
					await waitForScreen(tui, reply, barText, expected);
					expect(tui.ui.getFocusedComponent()).toBe(bar);
				}
			}
			const entries = writes.mock.calls.filter(([data]) => data.includes("\x1b[?1049h"));
			expect(entries).toHaveLength(1);
			const frame = stripAnsi(entries[0]![0]);
			expect(frame).toContain(reply);
			expect(frame).toContain(barText);

			tui.terminal.sendInput(ESC);
			await vi.waitFor(() => expect(access.renderer.mode).toBe("regular"));
			expect(tui.ui.getFocusedComponent()).toBe(access.editor);
			expect(await waitForScreen(tui, reply)).not.toContain("Transcript ·");
			expect(history()).toContain("answer 1 line one");
		}
	});

	it("exits from the /transcript viewer as regular mode does, without starting the terminal again", async () => {
		const tui = await start("regular", 2);
		const access = tui.mode as unknown as ModeAccess;
		await waitForScreen(tui, "answer 2 line two");
		await tui.submit("/transcript");
		await waitForScreen(tui, "Transcript", "answer 2 line two");
		const terminalStart = vi.spyOn(tui.terminal, "start");

		tui.mode.stop("resume-hint");
		await tui.terminal.flush();
		expect(terminalStart).not.toHaveBeenCalled();
		expect(access.renderer.mode).toBe("regular");
		const left = tui.screen();
		expect(left).toContain("answer 2 line two");
		expect(left).not.toContain("Transcript ·");
	});

	it("toggles tool output and thinking blocks from the /transcript viewer, which stays open", async () => {
		const tui = await start("regular", 1, seedShellCall);
		const access = tui.mode as unknown as ModeAccess;
		await waitForScreen(tui, "$ seq 40", "ctrl+o to expand");
		await tui.submit("/transcript");
		await waitForScreen(tui, "Transcript", "ctrl+o to expand");
		const bar = tui.ui.getFocusedComponent();
		expect(bar).not.toBe(access.editor);

		tui.terminal.sendInput(TOGGLE_TOOL_OUTPUT);
		const expanded = await waitForScreen(tui, "Transcript", "out 40");
		expect(expanded).not.toContain("ctrl+o to expand");

		tui.terminal.sendInput(TOGGLE_THINKING);
		await waitForScreen(tui, "Transcript", "out 40", "Thinking blocks: hidden");
		expect(access.renderer.mode).toBe("fullscreen");
		expect(tui.ui.getFocusedComponent()).toBe(bar);

		tui.terminal.sendInput(ESC);
		await vi.waitFor(() => expect(access.renderer.mode).toBe("regular"));
		await waitForScreen(tui, "out 40", "Thinking blocks: hidden");
	});

	it("says the transcript already scrolls when /transcript runs in fullscreen mode", async () => {
		const tui = await start("fullscreen", 1);
		await tui.submit("/transcript");
		await waitForScreen(tui, "The transcript already scrolls in fullscreen mode");
		expect((tui.mode as unknown as ModeAccess).renderer.mode).toBe("fullscreen");
	});
});

/** How many of the transcript's rows render while `act` runs. */
function countRowRenders(rows: TranscriptRows, act: () => void): number {
	const spies = rows.children.map((child) => vi.spyOn(child, "render"));
	act();
	const count = spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
	for (const spy of spies) spy.mockRestore();
	return count;
}

describe("a long transcript on the alternate screen", () => {
	// Hundreds of rows: more than one layout measures afresh after the width changes.
	const EXCHANGES = 300;

	it("renders only part of fullscreen's transcript when the terminal resizes", async () => {
		const tui = await start("fullscreen", EXCHANGES);
		const rows = (tui.mode as unknown as ModeAccess).chatContainer;
		await waitForScreen(tui, `answer ${EXCHANGES} line two`);

		const rendered = countRowRenders(rows, () => {
			tui.terminal.resize(100, 20);
			tui.ui.renderNow(true);
		});
		expect(rendered).toBeGreaterThan(0);
		expect(rendered).toBeLessThan(rows.children.length);
		await waitForScreen(tui, `answer ${EXCHANGES} line two`);
	});

	it("renders only part of the /transcript viewer's transcript when the terminal resizes", async () => {
		const tui = await start("regular", EXCHANGES);
		const rows = (tui.mode as unknown as ModeAccess).chatContainer;
		await waitForScreen(tui, `answer ${EXCHANGES} line two`);
		await tui.submit("/transcript");
		await waitForScreen(tui, "Transcript", `answer ${EXCHANGES} line two`);

		const rendered = countRowRenders(rows, () => {
			tui.terminal.resize(100, 20);
			tui.ui.renderNow(true);
		});
		expect(rendered).toBeGreaterThan(0);
		expect(rendered).toBeLessThan(rows.children.length);
		await waitForScreen(tui, "Transcript", `answer ${EXCHANGES} line two`);
	});
});
