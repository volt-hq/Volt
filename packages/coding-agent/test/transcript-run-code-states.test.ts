import type { AssistantMessage, ProviderErrorKind, UserMessage } from "@hansjm10/volt-ai";
import {
	emptyLiveFold,
	foldLiveItems,
	type LiveFoldState,
	type LiveValue,
	PRESENTATION_MAX_SERIALIZED_BYTES,
	type ProjectedEntry,
} from "@hansjm10/volt-protocol";
import { Container, type TUI } from "@hansjm10/volt-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getMarkdownTheme, initTheme } from "../src/core/theme/runtime.ts";
import { presentRunCode } from "../src/core/tools/run-code-presenter.ts";
import { HOST_UI_POLICY, presentToolCall } from "../src/core/ui/presentation.ts";
import { TranscriptRows } from "../src/modes/interactive/client/transcript-rows.ts";
import { type TranscriptSource, TranscriptView } from "../src/modes/interactive/client/transcript-view.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

type Phase = Extract<LiveValue, { kind: "phase" }>;

const WIDTH = 100;
const STALL = "Tool arguments exceeded the whitespace limit.";
const CODE = "return 1;";

function message(content: AssistantMessage["content"], timestamp: number): AssistantMessage {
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
		stopReason: "toolUse",
		timestamp,
	};
}

/** A terminal in regular mode over a conversation whose turn runs. */
function createTerminal() {
	const busy: Phase = { kind: "phase", busy: true, operation: "turn" };
	const state = {
		transcript: [] as ProjectedEntry[],
		live: foldLiveItems(emptyLiveFold(0), [{ type: "set", key: "phase", value: busy }]) as LiveFoldState,
	};
	const store: TranscriptSource = {
		transcript: () => state.transcript,
		get live() {
			return state.live;
		},
		get phase() {
			const value = state.live.values.get("phase");
			return value?.kind === "phase" ? value : undefined;
		},
	};
	const rows = new TranscriptRows(new Container());
	const view = new TranscriptView(store, rows, {
		ui: { requestRender: vi.fn() } as unknown as TUI,
		markdownTheme: () => getMarkdownTheme(),
		hideThinkingBlock: () => false,
		toolsExpanded: () => false,
		showImages: () => false,
		imageWidthCells: () => 60,
		toolCallWork: () => [],
		pendingShellRows: new Container(),
		workNoticeShown: () => {},
		collapseFinishedTurns: () => false,
	});
	const scrollback: string[] = [];
	let streaming: AssistantMessage | undefined;
	let count = 0;
	const setPhase = (phase: Phase): void => {
		state.live = foldLiveItems(state.live, [{ type: "set", key: "phase", value: phase }]);
	};
	const commit = (committed: AssistantMessage | UserMessage): void => {
		state.transcript = [
			...state.transcript,
			{
				ordinal: ++count,
				id: `entry-${count}`,
				parentId: null,
				type: "message",
				timestamp: new Date(0).toISOString(),
				payload: { message: committed },
			},
		];
		state.live = { ...state.live, assistant: undefined };
		streaming = undefined;
	};
	const terminal = {
		view,
		/** A reply streams, writing a call of each tool in `calls`, by call id. */
		stream(calls: Readonly<Record<string, string>>): void {
			const content = Object.entries(calls).map(([id, name]) => ({
				type: "toolCall" as const,
				id,
				name,
				arguments: { code: CODE },
			}));
			streaming = message(content, ++count);
			state.live = foldLiveItems(state.live, [
				{ type: "assistant_start", message: streaming },
				...content.map(({ id, name }) => ({
					type: "toolcall_presentation" as const,
					toolCallId: id,
					presentation:
						name === "run_code"
							? presentToolCall(
									{ present: presentRunCode, policy: HOST_UI_POLICY },
									name,
									{
										args: { code: CODE, description: `Script ${id}` },
										argsComplete: false,
										state: "pending",
										cwd: "/",
									},
									PRESENTATION_MAX_SERIALIZED_BYTES,
								)
							: { title: `${name} ${id}`, activity: "Generating content" },
				})),
			]);
			view.sync();
		},
		/** The reply that streams fails. */
		fail(kind: ProviderErrorKind, text: string): void {
			if (!streaming) throw new Error("Nothing streams");
			commit({ ...streaming, stopReason: "error", error: { kind, message: text, retryable: false } });
			view.sync();
		},
		/** Escape stops the reply that streams. */
		abort(): void {
			if (!streaming) throw new Error("Nothing streams");
			commit({ ...streaming, stopReason: "aborted" });
			view.sync();
		},
		/** A reply commits that the terminal did not see stream. */
		reply(text: string): void {
			commit({ ...message([{ type: "text", text }], ++count), stopReason: "stop" });
			view.sync();
		},
		/** A steering message enters the transcript. */
		steer(text: string): void {
			commit({ role: "user", content: text, timestamp: ++count });
			view.sync();
		},
		/** The host started retry `attempt`; none for 0: its retries ended. */
		retry(attempt: number, error = STALL): void {
			setPhase(attempt === 0 ? busy : { ...busy, retry: { attempt, maxAttempts: 6, error } });
			view.sync();
		},
		/** The turn ended. */
		settle(): void {
			setPhase({ kind: "phase", busy: false, operation: null });
			view.sync();
		},
		/** The card's header: its state glyph, title, and what it says the call does. */
		header(call: string): string {
			const line = rows
				.render(WIDTH)
				.lines.map((candidate) => stripAnsi(candidate).trim())
				.find((candidate) => candidate.includes(` ${call}`));
			if (line === undefined) throw new Error(`No row for ${call}`);
			return line;
		},
		shown: (): string =>
			rows
				.render(WIDTH)
				.lines.map((line) => stripAnsi(line).trimEnd())
				.join("\n"),
		/** What regular mode wrote to scrollback so far, once it drew a frame. */
		scrollback(): string {
			rows.renderLive(WIDTH, 1_000);
			for (const frame of rows.takeCommitted(WIDTH).frames) scrollback.push(...frame.lines.map(stripAnsi));
			return scrollback.join("\n");
		},
	};
	return terminal;
}

beforeAll(() => initTheme("dark"));
beforeEach(() => {
	vi.useFakeTimers();
	vi.stubEnv("REDUCE_MOTION", "1");
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

describe("scripts that never ran in the transcript", () => {
	it("says that a stalled script did not run, and why, when it is not retried", () => {
		const terminal = createTerminal();
		terminal.stream({ one: "run_code" });
		expect(terminal.header("one")).toBe("⢎⡱ Script one Writing script");
		// A preview that stays the same is no stall.
		vi.advanceTimersByTime(10 * 60_000);
		terminal.view.sync();
		expect(terminal.header("one")).toBe("⢎⡱ Script one Writing script");

		terminal.fail("stream_limit", STALL);
		expect(terminal.header("one")).toBe("⡱⢎ Script one Not run");
		expect(terminal.shown()).toContain(STALL);
		terminal.settle();
		expect(terminal.header("one")).toBe("⡱⢎ Script one Not run");
		terminal.view.dispose();
	});

	it("says that a stalled script is retried from when the retry starts until its reply streams", () => {
		const terminal = createTerminal();
		terminal.stream({ one: "run_code" });
		terminal.fail("stream_limit", STALL);
		expect(terminal.header("one")).toContain("Not run");
		terminal.retry(1);
		expect(terminal.header("one")).toBe("⡱⢎ Script one Retrying once");
		expect(terminal.shown()).toContain(STALL);

		terminal.stream({ two: "run_code" });
		expect(terminal.header("one")).toBe("⡱⢎ Script one Not run");
		expect(terminal.header("two")).toBe("⢎⡱ Script two Writing script");
		terminal.view.dispose();
	});

	it("writes a retried script to scrollback only once its label cannot change", () => {
		const terminal = createTerminal();
		terminal.stream({ one: "run_code" });
		terminal.fail("stream_limit", STALL);
		terminal.retry(1);
		// Regular mode writes a final row once another follows.
		terminal.steer("Keep going");
		expect(terminal.scrollback()).not.toContain("Script one");
		expect(terminal.header("one")).toContain("Retrying once");
		terminal.stream({ two: "run_code" });
		const written = terminal.scrollback();
		expect(written).toContain("Script one Not run");
		expect(written).not.toContain("Retrying once");
		terminal.view.dispose();
	});

	it("never says that a second stall is retried", () => {
		const terminal = createTerminal();
		terminal.stream({ one: "run_code" });
		terminal.fail("stream_limit", STALL);
		terminal.retry(1);
		terminal.stream({ two: "run_code" });
		// The host still reports the retry this reply was when it fails.
		terminal.fail("stream_limit", STALL);
		expect(terminal.header("two")).toBe("⡱⢎ Script two Not run");
		terminal.retry(0);
		expect(terminal.header("two")).toContain("Not run");
		terminal.settle();
		expect(terminal.shown()).not.toContain("Retrying once");
		terminal.view.dispose();
	});

	it("tells the retry of a stall from the retry that led to it", () => {
		const terminal = createTerminal();
		terminal.retry(1, "offline");
		terminal.stream({ one: "run_code" });
		terminal.fail("stream_limit", STALL);
		expect(terminal.header("one")).toContain("Not run");
		terminal.retry(2);
		expect(terminal.header("one")).toContain("Retrying once");
		terminal.view.dispose();
	});

	it("says that a script did not run once its retry is cancelled or answered", () => {
		const cancelled = createTerminal();
		cancelled.stream({ one: "run_code" });
		cancelled.fail("stream_limit", STALL);
		cancelled.retry(1);
		cancelled.retry(0);
		expect(cancelled.header("one")).toBe("⡱⢎ Script one Not run");
		cancelled.settle();
		expect(cancelled.header("one")).toBe("⡱⢎ Script one Not run");
		cancelled.view.dispose();

		const answered = createTerminal();
		answered.stream({ one: "run_code" });
		answered.fail("stream_limit", STALL);
		answered.retry(1);
		answered.reply("Done without a script.");
		expect(answered.header("one")).toBe("⡱⢎ Script one Not run");
		answered.view.dispose();
	});

	it("does not call the retry of another failure the only one", () => {
		const terminal = createTerminal();
		terminal.stream({ one: "run_code" });
		terminal.fail("network", "Connection lost");
		terminal.retry(1, "Connection lost");
		expect(terminal.header("one")).toBe("⡱⢎ Script one Not run");
		expect(terminal.shown()).toContain("Connection lost");
		terminal.view.dispose();
	});

	it("says that a script Escape stopped did not run, also when drawn afresh", () => {
		const terminal = createTerminal();
		terminal.stream({ one: "run_code" });
		terminal.abort();
		expect(terminal.header("one")).toBe("⡱⢎ Script one Not run");
		expect(terminal.shown()).toContain("Operation aborted");
		terminal.settle();
		terminal.view.rebuild();
		expect(terminal.header("run_code")).toBe("⡱⢎ run_code Not run");
		expect(vi.getTimerCount()).toBe(0);
		terminal.view.dispose();
	});

	it("leaves the card of another tool in the same reply as it was", () => {
		const terminal = createTerminal();
		terminal.stream({ one: "run_code", other: "write" });
		terminal.fail("stream_limit", STALL);
		terminal.retry(1);
		expect(terminal.header("one")).toContain("Retrying once");
		expect(terminal.header("other")).toBe("⡱⢎ write other");
		terminal.view.dispose();
	});
});
