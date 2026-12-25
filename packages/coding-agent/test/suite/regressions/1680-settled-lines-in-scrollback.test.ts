import type { AssistantMessage } from "@hansjm10/volt-ai";
import {
	emptyLiveFold,
	type LiveFoldState,
	type LiveValue,
	type ProjectedEntry,
	type ToolPresentation,
} from "@hansjm10/volt-protocol";
import { Container, type TUI } from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMarkdownTheme, initTheme } from "../../../src/core/theme/runtime.ts";
import { TranscriptRows } from "../../../src/modes/interactive/client/transcript-rows.ts";
import { type TranscriptSource, TranscriptView } from "../../../src/modes/interactive/client/transcript-view.ts";
import { STREAMING_RENDER_INTERVAL_MS } from "../../../src/modes/interactive/components/streaming-render-coalescer.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";

const WIDTH = 160;

function entry(id: string, message: unknown, view?: unknown): ProjectedEntry {
	return {
		ordinal: 1,
		id,
		parentId: null,
		type: "message",
		timestamp: "1970-01-01T00:00:00.000Z",
		payload: { message },
		...(view === undefined ? {} : { view }),
	} as ProjectedEntry;
}

function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "test-api",
		provider: "test-provider",
		model: "test-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
}

/** A transcript in regular mode, and the terminal it writes to: its scrollback, and the live rows under it. */
function createTerminal(toolsExpanded = false) {
	const state: { transcript: ProjectedEntry[]; live: LiveFoldState; phase: TranscriptSource["phase"] } = {
		transcript: [],
		live: emptyLiveFold(0),
		phase: undefined,
	};
	const store: TranscriptSource = {
		transcript: () => state.transcript,
		get live() {
			return state.live;
		},
		get phase() {
			return state.phase;
		},
	};
	const rows = new TranscriptRows(new Container());
	const view = new TranscriptView(store, rows, {
		ui: { requestRender: vi.fn() } as unknown as TUI,
		markdownTheme: () => getMarkdownTheme(),
		hideThinkingBlock: () => false,
		toolsExpanded: () => toolsExpanded,
		showImages: () => false,
		imageWidthCells: () => 60,
		toolCallWork: () => [],
		pendingShellRows: new Container(),
		workNoticeShown: () => {},
		collapseFinishedTurns: () => false,
	});
	const text = (lines: readonly string[]): string[] => lines.map((line) => stripAnsi(line).trimEnd());
	const terminal = {
		state,
		scrollback: [] as string[],
		live: [] as string[],
		replays: 0,
		/** Take what the store holds, and draw a frame with `room` rows for the transcript. */
		draw(room: number): void {
			view.sync();
			// The streaming message takes its next text at most once in this time.
			vi.advanceTimersByTime(STREAMING_RENDER_INTERVAL_MS);
			terminal.live = text(rows.renderLive(WIDTH, room).lines);
			const commit = rows.takeCommitted(WIDTH);
			if (commit.replay) {
				terminal.replays++;
				terminal.scrollback = [];
			}
			terminal.scrollback.push(...commit.frames.flatMap((frame) => text(frame.lines)));
			expect(terminal.live.length).toBeLessThanOrEqual(room);
		},
		/** The assistant message streams with `content` so far. */
		stream(...content: AssistantMessage["content"]): void {
			const live = { message: assistant(content), ended: false, argsText: new Map(), presentations: new Map() };
			state.live = { ...state.live, assistant: live };
		},
		/** The entry of what streamed commits, and nothing streams. */
		commit(...entries: ProjectedEntry[]): void {
			state.transcript = [...state.transcript, ...entries];
			state.live = emptyLiveFold(0);
		},
		/** Scrollback, then the live rows: what the user reads scrolling up. */
		shown: (): string[] => [...terminal.scrollback, ...terminal.live],
		/** Every row as the transcript draws it now. */
		rendered: (): string[] => text(rows.render(WIDTH).lines),
	};
	return terminal;
}

/** What a terminal that saw none of it stream shows of the message `text`. */
function freshRender(text: string): string[] {
	const terminal = createTerminal();
	terminal.commit(entry("reply", assistant([{ type: "text", text }])));
	terminal.draw(1000);
	return terminal.rendered();
}

/** Stream `text` in small steps, with the rooms in `rooms` in turn: scrollback never holds a line the end does not have. */
function streamText(text: string, rooms: readonly number[]): { shown: string[]; replays: number } {
	const terminal = createTerminal();
	const fresh = freshRender(text);
	let step = 0;
	for (let length = 1; length < text.length; length += 7) {
		terminal.stream({ type: "text", text: text.slice(0, length) });
		terminal.draw(rooms[step++ % rooms.length]!);
		expect(terminal.scrollback).toEqual(fresh.slice(0, terminal.scrollback.length));
	}
	terminal.commit(entry("reply", assistant([{ type: "text", text }])));
	terminal.draw(rooms.at(-1)!);
	return { shown: terminal.shown(), replays: terminal.replays };
}

const numbered = (count: number, line: (number: number) => string): string[] =>
	Array.from({ length: count }, (_, index) => line(index + 1));

// Running marks hold still, so a test can name the one it expects.
beforeEach(() => {
	vi.stubEnv("REDUCE_MOTION", "1");
});
afterEach(() => {
	vi.unstubAllEnvs();
});

describe("what regular mode writes to scrollback while the last row changes (#1680)", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		initTheme("dark");
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it.each([8, 12, 22])("shows a table whose cells widen as a fresh render does, with %i rows of room", (room) => {
		const rows = numbered(14, (row) => `| row ${row} | ${"wide ".repeat(row).trim()} | ${"x".repeat(row * 2)} |`);
		const text = ["The results:", "", "| Name | Value | Mark |", "| --- | --- | --- |", ...rows].join("\n");
		expect(streamText(text, [room])).toEqual({ shown: freshRender(text), replays: 0 });
	});

	it.each([
		["paragraph", numbered(400, (word) => `word-${word}`).join(" ")],
		["code block", ["```ts", ...numbered(40, (line) => `const value${line} = ${line};`), "```"].join("\n")],
	])("keeps all of a streamed %s when the room goes to no row, to one, and back", (_name, text) => {
		const fresh = freshRender(text);
		expect(fresh.length).toBeGreaterThan(20);
		expect(streamText(text, [12, 0, 1, 12])).toEqual({ shown: fresh, replays: 0 });
	});

	it("writes finished blocks and code lines before the message ends", () => {
		const terminal = createTerminal();
		const thinking = "First thought.\n\nSecond thought.";
		const code = numbered(30, (line) => `const value${line} = ${line};`);
		const text = ["A paragraph.", "", "- one", "- two", "", "```ts", ...code].join("\n");
		for (let length = 1; length <= thinking.length; length++) {
			terminal.stream({ type: "thinking", thinking: thinking.slice(0, length) });
			terminal.draw(8);
		}
		for (let length = 1; length <= text.length; length++) {
			terminal.stream({ type: "thinking", thinking }, { type: "text", text: text.slice(0, length) });
			terminal.draw(8);
		}
		expect(terminal.live).toHaveLength(8);
		expect(terminal.shown()).toEqual(terminal.rendered());
		for (const line of ["First thought.", "Second thought.", "A paragraph.", "- two", "const value23 = 23;"])
			expect(terminal.scrollback.map((shown) => shown.trim())).toContain(line);

		// With no room, the last code line and the closing line still wait: both can change.
		terminal.draw(0);
		expect(terminal.scrollback.at(-1)?.trim()).toBe("const value29 = 29;");
	});

	const command = "print-rows";
	const output = (count: number): string[] => numbered(count, (row) => `row ${row}`);
	const setBash = (terminal: ReturnType<typeof createTerminal>, lines: string[], exitCode?: number): void => {
		const value: LiveValue = {
			kind: "bash",
			command,
			output: { type: "terminal", key: "output", lines },
			...(exitCode === undefined ? {} : { exitCode }),
		};
		terminal.state.live = { ...terminal.state.live, values: new Map([["bash", value]]) };
	};
	/** The command's entry as the host records it: its output keeps the line feed at its end. */
	const shellEntry = entry("shell", {
		role: "bashExecution",
		command,
		output: `${output(60).join("\n")}\n`,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: 0,
	});
	const userEntry = entry("user", { role: "user", content: "next", timestamp: 0 });
	/** The command's output rows among `lines`, without the rail before each. */
	const outputRows = (lines: readonly string[]): string[] => lines.flatMap((line) => /row \d+$/.exec(line)?.[0] ?? []);
	const matching = (lines: readonly string[], text: string): string[] => lines.filter((line) => line.includes(text));

	it.each([8, 12])("leaves a `!` command's finished card once, with %i rows of room", (room) => {
		const terminal = createTerminal();
		for (let count = 0; count <= 60; count++) {
			setBash(terminal, output(count));
			terminal.draw(room);
			expect(terminal.scrollback).toEqual([]);
		}
		// The command ended, and its entry, which draws the card again, is still to come.
		setBash(terminal, output(60), 0);
		terminal.draw(room);
		expect(terminal.scrollback).toEqual([]);

		terminal.commit(shellEntry);
		terminal.draw(room);
		const card = terminal.rendered();
		expect(terminal.shown()).toEqual(card);
		expect(matching(card, "$ ")).toEqual([expect.stringContaining(`$ ${command} [success]`)]);
		expect(outputRows(card)).toEqual(output(60).slice(41));
		expect(card.at(-1)).toContain("... 41 more lines");

		terminal.commit(userEntry);
		terminal.draw(room);
		expect(terminal.shown()).toEqual(terminal.rendered());
		expect(terminal.scrollback.slice(0, card.length)).toEqual(card);
		expect(terminal.replays).toBe(0);
	});

	it("leaves the card of a `!` command that ends during a turn once, as it ended", () => {
		const room = 34;
		const terminal = createTerminal();
		for (const count of [0, 30, 60]) {
			setBash(terminal, output(count));
			terminal.draw(room);
		}
		terminal.state.phase = { kind: "phase", busy: true, operation: "turn" };
		terminal.state.transcript = [userEntry];
		terminal.stream({ type: "text", text: "The reply" });
		terminal.draw(room);
		expect(terminal.scrollback).toEqual([]);

		setBash(terminal, output(60), 0);
		terminal.draw(room);
		const card = [...terminal.scrollback];
		expect(matching(card, "$ ")).toEqual([expect.stringContaining(`$ ${command} [success]`)]);
		expect(outputRows(card)).toEqual(output(60).slice(40));
		expect(card.findIndex((line) => line.includes("... 40 more lines"))).toBeGreaterThan(20);

		// The reply outgrows the room and commits, the turn settles, and only then the command's entry commits.
		const reply = numbered(50, (paragraph) => `Paragraph ${paragraph}.`).join("\n\n");
		terminal.stream({ type: "text", text: reply });
		terminal.draw(room);
		terminal.state.transcript = [
			...terminal.state.transcript,
			entry("reply", assistant([{ type: "text", text: reply }])),
		];
		terminal.state.live = { ...terminal.state.live, assistant: undefined };
		terminal.draw(room);
		terminal.state.phase = undefined;
		terminal.draw(room);
		terminal.commit(shellEntry);
		terminal.draw(room);

		const shown = terminal.shown();
		expect(shown.slice(0, card.length)).toEqual(card);
		expect(matching(shown, "$ ")).toHaveLength(1);
		expect(outputRows(shown)).toEqual(output(60).slice(40));
		expect(shown.filter((line) => /Paragraph \d+\.$/.test(line)).map((line) => line.trim())).toEqual(
			reply.split("\n\n"),
		);
		expect(terminal.replays).toBe(0);
	});

	it("leaves a tool card taller than the room there once it ended, with how it ended", () => {
		const room = 8;
		const terminal = createTerminal(true);
		const presentation = (count: number): ToolPresentation => ({
			title: "print rows",
			body: [{ type: "terminal", key: "output", lines: output(count) }],
		});
		const setTool = (count: number, ended: boolean): void => {
			const tool = { toolName: "probe", presentation: presentation(count), ended, isError: false };
			terminal.state.live = { ...terminal.state.live, tools: new Map([["call", tool]]) };
		};
		terminal.commit(entry("calls", assistant([{ type: "toolCall", id: "call", name: "probe", arguments: {} }])));
		for (let count = 0; count <= 40; count += 4) {
			setTool(count, false);
			terminal.draw(room);
			expect(terminal.scrollback).toEqual([]);
		}
		expect(terminal.rendered().find((line) => line !== "")).toContain("⠊⠱ print rows");

		setTool(40, true);
		terminal.draw(room);
		const result = {
			role: "toolResult",
			toolCallId: "call",
			toolName: "probe",
			content: [],
			isError: false,
			timestamp: 0,
		};
		const view = { role: "tool", text: "", truncated: false, toolCallId: "call", presentation: presentation(40) };
		terminal.commit(entry("result", result, view));
		terminal.draw(room);
		expect(terminal.shown()).toEqual(terminal.rendered());
		expect(matching(terminal.shown(), "print rows")).toEqual([expect.stringContaining("⢾⡷ print rows")]);
		expect(matching(terminal.scrollback, "print rows")).toHaveLength(1);
		expect(outputRows(terminal.shown())).toEqual(output(40));
		expect(terminal.replays).toBe(0);
	});
});
