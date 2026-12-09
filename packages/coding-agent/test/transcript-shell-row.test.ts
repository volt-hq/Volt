import { emptyLiveFold, type LiveFoldState, type LiveValue, type ProjectedEntry } from "@hansjm10/volt-protocol";
import { Container, type TUI } from "@hansjm10/volt-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getMarkdownTheme, initTheme } from "../src/core/theme/runtime.ts";
import { TranscriptRows } from "../src/modes/interactive/client/transcript-rows.ts";
import { type TranscriptSource, TranscriptView } from "../src/modes/interactive/client/transcript-view.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

type BashValue = Extract<LiveValue, { kind: "bash" }>;

function bashValue(command: string, output: string[], exitCode?: number): BashValue {
	return {
		kind: "bash",
		command,
		output: { type: "terminal", key: "output", lines: output },
		...(exitCode === undefined ? {} : { exitCode }),
	};
}

function shellEntry(command: string, output: string): ProjectedEntry {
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
	return { state, view, container, setBash, lines };
}

describe("a user shell command's transcript row", () => {
	beforeEach(() => {
		initTheme("dark");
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
});
