/**
 * The transcript as virtualized rows: fullscreen lays the transcript's rows
 * out through a list, whose prompt rows prompt navigation stops at, and
 * `/transcript` opens the same view from regular mode on the alternate
 * screen, returning to regular mode when it closes. Its bar holds the focus,
 * so the tool output and thinking toggles reach it.
 */

import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { presentJobs } from "../../src/core/tools/work-presenters.ts";
import type { TranscriptRows } from "../../src/modes/interactive/client/transcript-rows.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { seedSession } from "../utilities/seed-log.ts";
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
	const harness = await createTuiHarness({
		globalSettings: SETTINGS,
		startup: {
			// Commit the history in one batch, not two SQLite commits per exchange on long transcripts.
			seed: async ({ sessionManager }) => {
				await seedSession(sessionManager, (log) => {
					for (let index = 1; index <= count; index++) {
						log.user(`question ${index}`).assistant(`answer ${index} line one\n\nanswer ${index} line two`, {
							usage: { input: 1, output: 1, totalTokens: 2 },
						});
					}
				});
			},
		},
	});
	harnesses.push(harness);
	await seedMore?.(harness.startup.session);
	const tui = await harness.startMode({ tuiMode, columns: 80, rows: 20, connect: false });
	tui.terminal.write(`${shellOutput}\r\n`);
	await tui.connect();
	return tui;
}

const shellOutput = "Printed by the shell before Volt";
const reply = "Completed reply";
const thought = "Checking the rows";
const barText = "Transcript · escape/ctrl+c close";

async function startWithTools(): Promise<TuiModeFixture> {
	return start("regular", 12, async (session) => {
		await session.sessionWriter.appendMessage({ role: "user", content: "print rows", timestamp: Date.now() });
		await seedShellCall(session);
		await session.sessionWriter.appendMessage(fauxAssistantMessage([fauxThinking(thought), fauxText(reply)]));
	});
}

/** Leave the command and its completion painted before pressing Enter. */
async function typeTranscript(tui: TuiModeFixture, text = "/transcript", tab = false): Promise<void> {
	for (const char of text) tui.terminal.sendInput(char);
	await waitForScreen(tui, text, "Open the transcript");
	if (tab) {
		tui.terminal.sendInput("\t");
		await waitForScreen(tui, "/transcript");
	}
}

function scrollback(tui: TuiModeFixture): string {
	return tui.terminal.getScrollBuffer().slice(0, -tui.terminal.rows).join("\n");
}

function expectCleanConversation(screen: string, completedReply: string): void {
	expect(screen).toContain(completedReply);
	expect(screen).not.toContain("/trans");
	expect(screen).not.toContain("Open the transcript");
	expect(screen).not.toContain("Transcript ·");
}

describe("the transcript's rows", () => {
	it.each(["regular", "fullscreen"] as const)(
		"shows six routine actions in six consecutive rows in %s mode",
		async (tuiMode) => {
			const harness = await createTuiHarness({
				globalSettings: { ...SETTINGS, collapseFinishedTurns: false },
				startup: {
					seed: async (writer) => {
						await writer.appendMessage({ role: "user", content: "Check Rust linting", timestamp: Date.now() });
						const calls = [
							{
								call: fauxToolCall("read", { path: "packages/coding-agent/package.json" }),
								output: "manifest\n".repeat(141),
							},
							{
								call: fauxToolCall("read", { path: "packages/daemon/src/push.rs", offset: 223, limit: 122 }),
								thinking: "Checking for clippy warnings",
								output: "rust source\n".repeat(122),
							},
							{
								call: fauxToolCall("bash", {
									command: "cargo clippy",
									description: "Check edited Rust linting",
								}),
								thinking: "Checking purpose length",
								output: "Finished dev profile",
							},
						];
						for (const { call, output, thinking } of calls) {
							await writer.appendMessage(
								fauxAssistantMessage(thinking ? [fauxThinking(thinking), call] : [call], {
									stopReason: "toolUse",
								}),
							);
							await writer.appendMessage({
								role: "toolResult",
								toolCallId: call.id,
								toolName: call.name,
								content: [{ type: "text", text: output }],
								isError: false,
								durationMs: 15_700,
								timestamp: Date.now(),
							});
						}
					},
				},
			});
			harnesses.push(harness);
			const tui = await harness.startMode({ tuiMode, columns: 120, rows: 24 });
			const args = { action: "wait", ids: ["job_1"] };
			const jobs = [{ id: "job_1", tool: "bash", label: "Verify both revoke paths", status: "running" }];
			harness.startup.liveState.stream([
				{
					type: "tool",
					op: "start",
					toolCallId: "wait",
					toolName: "jobs",
					startedAt: Date.now() - 34_000,
					presentation: presentJobs({
						args,
						argsComplete: true,
						state: "running",
						cwd: harness.tempDir,
						result: { content: [], details: { jobs }, partial: true, isError: false },
					}),
				},
			]);
			const screen = await waitForScreen(tui, "wait for job · Verify both revoke paths", "141 lines");
			const lines = screen.split("\n").map((line) => line.trimEnd());
			const first = lines.findIndex((line) => line.includes("141 lines"));
			expect(lines[first - 1]).toBe("");
			expect(lines.slice(first, first + 6)).toEqual([
				"⠰⠆ read packages/coding-agent/package.json · 141 lines",
				"⠔⠔ thinking Checking for clippy warnings",
				"⠰⠆ read packages/daemon/src/push.rs:223-344 · 122 lines",
				"⠔⠔ thinking Checking purpose length",
				"⠰⠆ Check edited Rust linting · passed · (15.7s) ctrl+o to expand",
				expect.stringMatching(/wait for job · Verify both revoke paths \(\d+s\)$/),
			]);
			expect(screen).not.toMatch(/cargo clippy|Finished dev profile|rust source/);
			tui.terminal.resize(80, 24);
			await waitForScreen(tui, "Check edited Rust linting", "Verify both revoke paths");
			tui.terminal.sendInput(TOGGLE_TOOL_OUTPUT);
			await waitForScreen(tui, "$ cargo clippy", "Finished dev profile", "rust source");
		},
	);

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

	it.each([
		{ route: "full command" },
		{ route: "matching prefix", text: "/trans" },
		{ route: "Tab completion", text: "/trans", tab: true },
		{ route: "viewer toggles", toggle: true },
		{ route: "smaller viewer", size: [72, 18] },
		{ route: "larger viewer", size: [100, 24] },
	] as const)("#2019 restores a clean conversation before redraw: $route", async ({ text, tab, toggle, size }) => {
		const tui = await startWithTools();
		const markers = () =>
			tui.terminal
				.getScrollBuffer()
				.join("\n")
				.match(/question \d+|answer \d+ line (?:one|two)/g);
		await waitForScreen(tui, reply);
		const history = markers();
		expect(history).toHaveLength(12 * 3);
		await typeTranscript(tui, text, tab);
		tui.terminal.sendInput("\r");
		await waitForScreen(tui, reply, barText);
		if (toggle) {
			tui.terminal.sendInput(EXPAND_TURNS);
			await waitForScreen(tui, barText, "ctrl+o to expand", thought);
			tui.terminal.sendInput(TOGGLE_TOOL_OUTPUT);
			await waitForScreen(tui, barText, "out 40");
			tui.terminal.sendInput(TOGGLE_THINKING);
			await waitForScreen(tui, barText, reply, "Thinking blocks: hidden");
		}
		if (size) {
			tui.terminal.resize(size[0], size[1]);
			await waitForScreen(tui, reply, barText);
			expect(tui.terminal.getViewport().at(-1)).toContain(barText);
		}

		const writes = vi.spyOn(tui.terminal, "write");
		tui.terminal.sendInput(ESC);
		// Hold the replacement renderer before yielding: only the terminal's restored screen can be visible.
		const lease = tui.ui.suspendRendering();
		try {
			await tui.terminal.flush();
			expect(writes).toHaveBeenCalledWith(expect.stringContaining("\x1b[?1049l"));
			expect(tui.ui.mode).toBe("regular");
			expect(tui.ui.getRenderMetrics().frames).toBe(0);
			expectCleanConversation(tui.screen(), reply);
			expect(markers()).toEqual(history);
		} finally {
			lease.release();
		}

		await vi.waitFor(() => expect(tui.ui.getRenderMetrics().frames).toBeGreaterThan(0));
		const restored = await waitForScreen(tui, reply);
		expectCleanConversation(restored, reply);
		if (toggle) expect(restored).toContain("Thinking blocks: hidden");
		expect(markers()).toEqual(history);
		expect(tui.ui.getFocusedComponent()).toBe((tui.mode as unknown as ModeAccess).editor);
		for (const char of "next draft") tui.terminal.sendInput(char);
		expectCleanConversation(await waitForScreen(tui, "next draft"), reply);
	});

	it("#2009 enters with a reply and navigation bar on every route and restores regular scrollback", async () => {
		const tui = await startWithTools();
		const access = tui.mode as unknown as ModeAccess;
		await waitForScreen(tui, reply);
		expect(scrollback(tui)).toContain("answer 1 line one");
		const writes = vi.spyOn(tui.terminal, "write");
		const draft = "unsubmitted draft";
		for (const char of draft) tui.terminal.sendInput(char);
		await waitForScreen(tui, draft);
		for (const [route, ...visible] of [
			[EXPAND_TURNS, "$ seq 40", thought, "Finished turns: expanded"],
			[TOGGLE_TOOL_OUTPUT, "out 40", thought],
			[TOGGLE_THINKING, "out 40", "Thinking...", "Thinking blocks: hidden"],
			["/transcript", "out 40", "Thinking..."],
		] as const) {
			if (route === "/transcript") {
				tui.mode.clearEditor();
				await typeTranscript(tui);
			}
			writes.mockClear();
			tui.terminal.sendInput(route === "/transcript" ? "\r" : route);
			expect(writes).not.toHaveBeenCalledWith(expect.stringContaining("\x1b[?1049h"));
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
			const restored = await waitForScreen(tui, reply);
			expect(restored).not.toContain("Transcript ·");
			if (route !== "/transcript") expect(restored).toContain(draft);
			expect(scrollback(tui)).toContain("answer 1 line one");
		}
	});

	it.each([false, true])(
		"exits from the /transcript viewer without clearing scrollback or restarting input (clearOnShrink: %s)",
		async (clearOnShrink) => {
			const tui = await start("regular", 2);
			await waitForScreen(tui, "answer 2 line two");
			tui.ui.setClearOnShrink(clearOnShrink);
			await typeTranscript(tui);
			expect(scrollback(tui)).toContain(shellOutput);
			tui.terminal.sendInput("\r");
			await waitForScreen(tui, barText, "answer 2 line two");
			const terminalStart = vi.spyOn(tui.terminal, "start");

			tui.mode.stop("resume-hint");
			await tui.terminal.flush();
			expect(terminalStart).not.toHaveBeenCalled();
			expect(tui.ui.mode).toBe("regular");
			expect(tui.ui.getClearOnShrink()).toBe(clearOnShrink);
			expectCleanConversation(tui.screen(), "answer 2 line two");
			expect(scrollback(tui)).toContain(shellOutput);
		},
	);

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
