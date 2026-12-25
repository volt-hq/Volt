import { emptyLiveFold, type LiveFoldState, type LiveValue, type ProjectedEntry } from "@hansjm10/volt-protocol";
import { Container, type TUI } from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMarkdownTheme, initTheme } from "../src/core/theme/runtime.ts";
import { TranscriptRows } from "../src/modes/interactive/client/transcript-rows.ts";
import { type TranscriptSource, TranscriptView } from "../src/modes/interactive/client/transcript-view.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

type BashValue = Extract<LiveValue, { kind: "bash" }>;

function bashValue(command: string, output: string[], exitCode?: number, durationMs?: number): BashValue {
	return {
		kind: "bash",
		command,
		output: { type: "terminal", key: "output", lines: output },
		...(exitCode === undefined ? {} : { exitCode }),
		...(durationMs === undefined ? {} : { durationMs }),
	};
}

function shellEntry(command: string, output: string, durationMs?: number): ProjectedEntry {
	return {
		ordinal: 1,
		id: "shell-entry",
		parentId: null,
		type: "message",
		timestamp: "1970-01-01T00:00:00.000Z",
		payload: {
			message: {
				role: "bashExecution",
				command,
				output,
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 0,
				...(durationMs === undefined ? {} : { durationMs }),
			},
		},
	} as ProjectedEntry;
}

function createView() {
	const state: { transcript: ProjectedEntry[]; live: LiveFoldState } = { transcript: [], live: emptyLiveFold(0) };
	const store: TranscriptSource = {
		transcript: () => state.transcript,
		get live() {
			return state.live;
		},
		phase: undefined,
	};
	const container = new TranscriptRows(new Container());
	const view = new TranscriptView(store, container, {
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
	const setBash = (value: BashValue | undefined): void => {
		const values = new Map<string, LiveValue>();
		if (value !== undefined) values.set("bash", value);
		state.live = { ...emptyLiveFold(0), values };
	};
	const lines = () => container.render(100).lines.map((line) => stripAnsi(line).trimEnd());
	/** The rows' header lines: each command with its state and duration. */
	const headers = () =>
		lines()
			.filter((line) => line.includes("$ "))
			.map((line) => line.trim());
	return { state, view, container, setBash, lines, headers };
}

describe("a user shell command's transcript row", () => {
	beforeEach(() => {
		initTheme("dark");
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("stays one row when the live value outlasts the command's committed entry", () => {
		const { state, view, container, setBash, lines } = createView();
		setBash(bashValue("echo hi", ["hi"]));
		view.sync();
		setBash(bashValue("echo hi", ["hi"], 0));
		view.sync();

		state.transcript = [shellEntry("echo hi", "hi")];
		view.sync();
		// The value clears after the entry commits, in another change: until then it shows nothing more.
		setBash(bashValue("echo hi", ["hi"], 0));
		view.sync();
		expect(container.children).toHaveLength(1);
		expect(lines().filter((line) => line.includes("$ echo hi"))).toHaveLength(1);

		setBash(undefined);
		view.sync();
		expect(container.children).toHaveLength(1);

		// The same command run again has a row of its own.
		setBash(bashValue("echo hi", []));
		view.sync();
		expect(container.children).toHaveLength(2);
	});

	it("shows the time its entry has, however often and whenever it is drawn", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const entry = shellEntry("sleep 2", "", 2_000);
		const { state, view, headers } = createView();
		state.transcript = [entry];
		view.show();
		expect(headers()).toEqual(["⡱ $ sleep 2 [success] (2.0s)"]);

		// A redraw: the thinking-block toggle, or `/reload`.
		vi.setSystemTime(Date.now() + 5_000);
		view.rebuild();
		expect(headers()).toEqual(["⡱ $ sleep 2 [success] (2.0s)"]);

		// A resumed session is another view of the same entry.
		vi.setSystemTime(Date.now() + 60_000);
		const resumed = createView();
		resumed.state.transcript = [entry];
		resumed.view.show();
		expect(resumed.headers()).toEqual(["⡱ $ sleep 2 [success] (2.0s)"]);
	});

	it.each([
		["with an exit code", 0],
		["by a signal, without one", undefined],
	])("shows the time of a command that ended %s before the view was drawn", (_ending, exitCode) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { view, setBash, headers } = createView();
		setBash(bashValue("sleep 2", [], exitCode, 2_000));
		view.show();
		expect(headers()).toEqual(["⡱ $ sleep 2 [success] (2.0s)"]);

		// The value stays until the turn settles, which adds nothing to the time.
		vi.setSystemTime(Date.now() + 60_000);
		view.rebuild();
		expect(headers()).toEqual(["⡱ $ sleep 2 [success] (2.0s)"]);
	});

	it("shows no time for a command the host did not time", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const committed = createView();
		committed.state.transcript = [shellEntry("old", "")];
		committed.view.show();
		expect(committed.headers()).toEqual(["⡱ $ old [success]"]);

		const { view, setBash, headers } = createView();
		setBash(bashValue("handled", []));
		view.show();
		expect(headers()).toEqual(["⡱ $ handled [running]"]);
		vi.setSystemTime(Date.now() + 5_000);
		setBash(bashValue("handled", [], 0));
		view.sync();
		expect(headers()).toEqual(["⡱ $ handled [success]"]);
	});

	it("shows only times of a second or more", () => {
		const { state, view, headers } = createView();
		state.transcript = [shellEntry("quick", "", 999)];
		view.show();
		expect(headers()).toEqual(["⡱ $ quick [success]"]);
		state.transcript = [shellEntry("quick", "", 1_000)];
		view.rebuild();
		expect(headers()).toEqual(["⡱ $ quick [success] (1.0s)"]);
	});
});
