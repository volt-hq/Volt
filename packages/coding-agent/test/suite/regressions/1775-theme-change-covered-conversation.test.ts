/**
 * A theme change while something covers the conversation (#1775): the rows
 * under `/settings`, a dialog, a question, Plan Details, a work tab, or
 * `/transcript` take the new colors too, in regular mode also those in the
 * terminal's scrollback. A full redraw says what each cell has to look like.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import type { PlanningState } from "@hansjm10/volt-protocol";
import type { Component, TuiMainScreen, TuiMode } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionFactory } from "../../../src/core/extensions/index.ts";
import type { LogWriter } from "../../../src/core/session-writer.ts";
import { getCurrentThemeName, setRegisteredThemes, theme } from "../../../src/core/theme/runtime.ts";
import type { TranscriptRows } from "../../../src/modes/interactive/client/transcript-rows.ts";
import type { CustomEditor } from "../../../src/modes/interactive/components/custom-editor.ts";
import type { ResponsivePlanLayoutComponent } from "../../../src/modes/interactive/components/responsive-plan-layout.ts";
import {
	choose,
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiHarnessOptions,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

interface ModeAccess {
	readonly renderer: { readonly mode: TuiMode };
	readonly mainView: ResponsivePlanLayoutComponent;
	readonly panels: { readonly sidebar: Component };
	readonly chatContainer: TranscriptRows;
	readonly editor: CustomEditor;
	applyDaemonThemeSnapshot(themeName: string): void;
}

const MODES = ["regular", "fullscreen"] as const;
const DIRECTIONS = [
	{ from: "dark", to: "light" },
	{ from: "light", to: "dark" },
] as const;
const COLUMNS = 110;
const ROWS = 30;

const ESCAPE = "\x1b";
const ENTER = "\r";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const PAGE_UP = "\x1b[5~";
const ALT_J = "\x1bj";
const ALT_P = "\x1bp";

const SETTINGS = {
	quietStartup: true,
	collapseFinishedTurns: false,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
};

/** What stands in the conversation once, in this order. */
const MESSAGES = [
	...[1, 2, 3, 4, 5, 6, 7].flatMap((turn) => [`prompt ${turn} asks`, `reply ${turn} says`]),
	"prompt 8 asks",
	"A heading of the reply",
	"answer = 42",
	"prompt 9 asks",
	"$ seq 0",
	"The last reply",
];

/** A bash call that counted to `count`. */
async function seedShellCall(writer: LogWriter, count: number): Promise<void> {
	await writer.appendMessage(
		fauxAssistantMessage(fauxToolCall("bash", { command: `seq ${count}` }, { id: "call-1" }), {
			stopReason: "toolUse",
		}),
	);
	const text = Array.from({ length: count }, (_, index) => `${index + 1}`).join("\n");
	await writer.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: Date.now(),
	});
}

/** A conversation longer than the screen: prompts, replies with Markdown and code, and a tool call with its result. */
async function seed(writer: LogWriter): Promise<void> {
	const prompt = (content: string) => writer.appendMessage({ role: "user", content, timestamp: Date.now() });
	for (let turn = 1; turn <= 7; turn++) {
		await prompt(`prompt ${turn} asks`);
		await writer.appendMessage(fauxAssistantMessage(`reply ${turn} says **something bold** and \`code\``));
	}
	await prompt("prompt 8 asks");
	await writer.appendMessage(
		fauxAssistantMessage("## A heading of the reply\n\n- an item\n\n> a quote\n\n```ts\nconst answer = 42;\n```"),
	);
	await prompt("prompt 9 asks");
	// A silent call has no expand hint. Otherwise answering the question moves the hint after the
	// theme replay, and a fresh redraw differs from immutable scrollback even with identical colors.
	await seedShellCall(writer, 0);
	await writer.appendMessage(fauxAssistantMessage("The last reply"));
}

const READY_PLAN: PlanningState = {
	mode: "build",
	plan: {
		id: "plan-theme",
		revision: 1,
		phase: "ready",
		title: "Rework the colors",
		summary: "One step.",
		steps: [{ id: "step-1", text: "Mix the paint", status: "pending" }],
	},
};

const harnesses: TuiHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	// A theme read again from its file stays registered in the process.
	setRegisteredThemes([]);
	vi.restoreAllMocks();
});

interface Started {
	readonly harness: TuiHarness;
	readonly tui: TuiModeFixture;
	readonly access: ModeAccess;
	/** Run an extension's command, without a trace in the editor. */
	run(command: string): Promise<void>;
}

async function start(
	tuiMode: TuiMode,
	themeName: string | undefined,
	options: TuiHarnessOptions & { prepare?: (harness: TuiHarness) => void } = {},
): Promise<Started> {
	const { prepare, ...harnessOptions } = options;
	const harness = await createTuiHarness({
		globalSettings: { ...SETTINGS, ...(themeName === undefined ? {} : { theme: themeName }) },
		startup: { seed },
		...harnessOptions,
	});
	harnesses.push(harness);
	prepare?.(harness);
	const tui = await harness.startMode({ tuiMode, columns: COLUMNS, rows: ROWS });
	await waitForScreen(tui, "The last reply");
	return {
		harness,
		tui,
		access: tui.mode as unknown as ModeAccess,
		run: (command) => harness.startup.session.prompt(command),
	};
}

/**
 * Every row of the terminal, scrollback first: its text, then its styles, each with how many cells have it. Regular
 * mode may leave blank rows below the footer when a view closes, whatever the theme does: they are left out.
 */
async function cells(tui: TuiModeFixture): Promise<string[]> {
	await renderedScreen(tui);
	const { terminal } = tui;
	const rows = terminal.getScrollBuffer();
	const scrolledAway = rows.length - terminal.rows;
	return rows.slice(0, rows.findLastIndex((text) => text !== "") + 1).map((text, row) => {
		const styles: { style: string; count: number }[] = [];
		for (let column = 0; column < terminal.columns; column++) {
			const { foreground, background, bold } = terminal.getCellStyle(column, row - scrolledAway);
			const style = `${foreground ?? "-"}/${background ?? "-"}${bold ? "/bold" : ""}`;
			const last = styles.at(-1);
			if (last?.style === style) last.count++;
			else styles.push({ style, count: 1 });
		}
		return `${text}\n  ${styles.map(({ style, count }) => `${style} x${count}`).join(" ")}`;
	});
}

/** The cells once two looks in a row find the same: what was still running has drawn its end. */
async function settledCells(tui: TuiModeFixture): Promise<string[]> {
	let shown = await cells(tui);
	await vi.waitFor(
		async () => {
			const before = shown;
			shown = await cells(tui);
			expect(shown).toEqual(before);
		},
		{ timeout: 5_000 },
	);
	return shown;
}

/** Drop every row the TUI holds drawn: what the terminal shows of them next is drawn afresh. */
function redraw({ tui, access }: Started): void {
	tui.ui.invalidate();
	access.mainView.invalidate();
	access.panels.sidebar.invalidate();
	if (access.renderer.mode === "regular") (access.renderer as TuiMainScreen).replayScrollback();
}

/** The terminal shows what a full redraw gives, cell by cell, in regular mode with the scrollback. */
async function expectFullyRedrawn(started: Started): Promise<void> {
	const shown = await settledCells(started.tui);
	redraw(started);
	expect(shown).toEqual(await settledCells(started.tui));
}

/** The style of `text` where the terminal shows it first, scrollback included. */
function styleOf(tui: TuiModeFixture, text: string): ReturnType<TuiModeFixture["terminal"]["getCellStyle"]> {
	const rows = tui.terminal.getScrollBuffer();
	const row = rows.findIndex((shown) => shown.includes(text));
	if (row === -1) throw new Error(`The terminal does not show ${text}:\n${rows.join("\n")}`);
	return tui.terminal.getCellStyle(rows[row]!.indexOf(text), row - (rows.length - tui.terminal.rows));
}

/** The style of the newest prompt's text: it has to change with the theme, or two stale screens would pass as equal. */
const promptStyle = (tui: TuiModeFixture) => styleOf(tui, "prompt 9 asks");

/** In regular mode, every message is in the terminal once: in scrollback or on the screen. */
function expectEachMessageOnce({ tui, access }: Started): void {
	if (access.renderer.mode !== "regular") return;
	const text = tui.terminal.getScrollBuffer().join("\n");
	expect(MESSAGES.map((message) => [message, text.split(message).length - 1])).toEqual(
		MESSAGES.map((message) => [message, 1]),
	);
}

/** Wait until the terminal no longer shows `text`. */
async function waitForScreenWithout(tui: TuiModeFixture, text: string): Promise<void> {
	await vi.waitFor(async () => expect(await renderedScreen(tui)).not.toContain(text), { timeout: 5_000 });
}

/** Open the list of themes in `/settings`, with the highlight on the one that shows. */
async function openThemes(tui: TuiModeFixture): Promise<void> {
	void tui.submit("/settings");
	await waitForScreen(tui, "Type to search");
	tui.terminal.sendInput("Theme");
	await waitForScreen(tui, "› Theme");
	tui.terminal.sendInput(ENTER);
	await waitForScreen(tui, "Select color theme", `→ ${getCurrentThemeName()}`);
}

/** Pick `name` in `/settings` and close the dialog. */
async function pickTheme(tui: TuiModeFixture, name: string): Promise<void> {
	await openThemes(tui);
	await choose(tui, name);
	await waitForScreen(tui, "Type to search");
	tui.terminal.sendInput(ESCAPE);
	await waitForScreen(tui, "ASK VOLT");
}

/** Scroll fullscreen's conversation to its start: the prompts and replies that were out of view. */
async function scrollToStart({ tui, access }: Started): Promise<void> {
	await vi.waitFor(
		async () => {
			tui.terminal.sendInput(PAGE_UP);
			await renderedScreen(tui);
			expect(access.chatContainer.list.scrollTop).toBe(0);
		},
		{ timeout: 5_000 },
	);
}

/**
 * `/ask` waits on a dialog; `/recolor` does while the extension shows light; `/paint <theme>` shows a theme; and
 * `/start-work` starts work that runs until `/end-work`.
 */
const commands: ExtensionFactory = (volt) => {
	const ask = "Pick a color";
	volt.registerCommand("ask", { handler: async (_args, ctx) => void (await ctx.ui.select(ask, ["red", "blue"])) });
	volt.registerCommand("recolor", {
		handler: async (_args, ctx) => {
			const answered = ctx.ui.select(ask, ["red", "blue"]);
			ctx.ui.setTheme("light");
			await answered;
		},
	});
	volt.registerCommand("paint", {
		handler: async (args, ctx) => {
			ctx.ui.setTheme(args);
			ctx.ui.setEditorText(`painted ${args}`);
		},
	});
	const ended = Promise.withResolvers<void>();
	volt.registerWorkKind("job");
	volt.registerCommand("start-work", {
		handler: async (_args, ctx) => {
			await ctx.startWork("job", { title: "Long work" }, async () => {
				await ended.promise;
				return { outcome: "completed" };
			});
		},
	});
	volt.registerCommand("end-work", { handler: async () => ended.resolve() });
};

/** What covers the conversation: how it comes up, what it shows, and what closes it again. */
interface Cover {
	/** What has to be there before the reader scrolls and types. */
	prepare?(started: Started): Promise<void>;
	/** Bring it up; the promise it may hold settles once it closed. */
	open(started: Started): { closed: Promise<unknown> } | undefined;
	readonly shows: string;
	readonly close: string;
	/** End what still runs once it closed, and animates. */
	settle?(started: Started): Promise<void>;
}

const COVERS: Record<string, Cover> = {
	"an extension's dialog": {
		open: ({ run }) => ({ closed: run("/ask") }),
		shows: "Pick a color",
		close: ESCAPE,
	},
	"a question": {
		open: ({ harness, run }) => {
			const question = {
				id: "scope",
				header: "Scope",
				question: "Which clients should this cover?",
				options: [
					{ label: "CLI first", description: "Keep the first change focused." },
					{ label: "All clients", description: "Include phone and RPC." },
				],
			};
			harness.faux.setResponses([
				fauxAssistantMessage(fauxToolCall("request_user_input", { questions: [question] }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Going on with that."),
			]);
			return { closed: run("Ask me something") };
		},
		shows: "Which clients should this cover?",
		close: ENTER,
	},
	"Plan Details": {
		prepare: async ({ harness, tui }) => {
			await harness.startup.session.sessionWriter.appendPlanningState(READY_PLAN);
			await waitForScreen(tui, "Mix the paint");
			tui.terminal.sendInput(ESCAPE);
			await waitForScreen(tui, "The last reply");
		},
		open: ({ tui }) => void tui.terminal.sendInput(ALT_P),
		shows: "Mix the paint",
		close: ESCAPE,
	},
	"a work tab": {
		prepare: async ({ run, tui }) => {
			await run("/start-work");
			await waitForScreen(tui, "Work: Long work", "The last reply");
		},
		open: ({ tui }) => void tui.terminal.sendInput(ALT_J),
		shows: "Viewing work (read-only)",
		close: ESCAPE,
		settle: async ({ run, tui }) => {
			await run("/end-work");
			await waitForScreenWithout(tui, "⠊⠱");
		},
	},
	"/transcript": {
		open: ({ tui }) => void tui.submit("/transcript"),
		shows: "Transcript · ",
		close: ESCAPE,
	},
};

const COVERED: [TuiMode, string][] = [
	["regular", "an extension's dialog"],
	["regular", "a question"],
	["regular", "/transcript"],
	["fullscreen", "an extension's dialog"],
	["fullscreen", "a question"],
	["fullscreen", "Plan Details"],
	["fullscreen", "a work tab"],
];

describe("regression #1775: a theme change draws the whole conversation in the new colors", () => {
	it.each(MODES.flatMap((mode) => DIRECTIONS.map(({ from, to }) => [mode, from, to] as const)))(
		"after a theme is picked in /settings (%s, %s to %s)",
		async (tuiMode, from, to) => {
			const started = await start(tuiMode, from);
			const { tui } = started;
			const before = promptStyle(tui);

			await pickTheme(tui, to);
			expect(getCurrentThemeName()).toBe(to);
			expect(promptStyle(tui)).not.toEqual(before);
			expectEachMessageOnce(started);
			await expectFullyRedrawn(started);
		},
	);

	it("in the rows out of view too, after a theme is picked in /settings (fullscreen)", async () => {
		const started = await start("fullscreen", "dark");
		await pickTheme(started.tui, "light");
		await scrollToStart(started);
		expect(started.tui.screen()).toContain("prompt 1 asks");
		await expectFullyRedrawn(started);
	});

	it.each(MODES)("back in the theme that showed when /settings is left with Escape (%s)", async (tuiMode) => {
		const started = await start(tuiMode, "dark");
		const { tui } = started;
		const before = await settledCells(tui);

		await openThemes(tui);
		for (const [key, shows] of [
			[DOWN, "light"],
			[UP, "dark"],
			[DOWN, "light"],
		] as const) {
			tui.terminal.sendInput(key);
			await waitForScreen(tui, `→ ${shows}`);
			expect(getCurrentThemeName()).toBe(shows);
		}
		tui.terminal.sendInput(ESCAPE);
		await waitForScreen(tui, "Type to search");
		tui.terminal.sendInput(ESCAPE);
		await waitForScreen(tui, "ASK VOLT");

		expect(getCurrentThemeName()).toBe("dark");
		expect(await settledCells(tui)).toEqual(before);
		await expectFullyRedrawn(started);
	});

	it.each(MODES)(
		"back in the theme an extension shows, not the saved one, when /settings is left with Escape (%s)",
		async (tuiMode) => {
			const started = await start(tuiMode, "dark", { extension: commands });
			const { tui, access, run } = started;
			await run("/paint light");
			await waitForScreen(tui, "painted light");
			access.editor.setText("");
			const before = await settledCells(tui);

			await openThemes(tui);
			tui.terminal.sendInput(DOWN);
			await waitForScreen(tui, "→ dark");
			expect(getCurrentThemeName()).toBe("dark");
			tui.terminal.sendInput(ESCAPE);
			expect(await waitForScreen(tui, "Type to search")).toMatch(/› Theme +light ▾/);
			tui.terminal.sendInput(ESCAPE);
			await waitForScreen(tui, "ASK VOLT");

			expect(getCurrentThemeName()).toBe("light");
			expect(await settledCells(tui)).toEqual(before);
			await expectFullyRedrawn(started);
		},
	);

	it.each(COVERED)("when the daemon announces one while the conversation is covered (%s, %s)", async (mode, name) => {
		const cover = COVERS[name]!;
		const started = await start(mode, "dark", { extension: commands });
		const { tui, access } = started;
		const before = promptStyle(tui);
		await cover.prepare?.(started);

		const covering = cover.open(started);
		await waitForScreen(tui, cover.shows);
		access.applyDaemonThemeSnapshot("light");
		await renderedScreen(tui);
		tui.terminal.sendInput(cover.close);
		await covering?.closed;
		await waitForScreenWithout(tui, cover.shows);
		await cover.settle?.(started);

		expect(promptStyle(tui)).not.toEqual(before);
		expectEachMessageOnce(started);
		await expectFullyRedrawn(started);
	});

	it.each(["an extension's dialog", "Plan Details", "a work tab"])(
		"without moving fullscreen's scroll position, the draft or the focus (%s)",
		async (name) => {
			const cover = COVERS[name]!;
			const started = await start("fullscreen", "dark", { extension: commands });
			const { tui, access } = started;
			const { list } = access.chatContainer;
			await cover.prepare?.(started);
			access.editor.setText("half a thought");
			await renderedScreen(tui);
			const end = list.scrollTop;
			tui.terminal.sendInput(PAGE_UP);
			const before = await renderedScreen(tui);
			const { scrollTop } = list;
			expect(scrollTop).toBeLessThan(end);

			const covering = cover.open(started);
			await waitForScreen(tui, cover.shows);
			access.applyDaemonThemeSnapshot("light");
			await renderedScreen(tui);
			tui.terminal.sendInput(cover.close);
			await covering?.closed;
			await waitForScreen(tui, "half a thought");

			expect(list.scrollTop).toBe(scrollTop);
			const inView = (screen: string): string[] => screen.split("\n").slice(0, list.viewportHeight);
			expect(inView(tui.screen())).toEqual(inView(before));
			expect(access.editor.getText()).toBe("half a thought");
			expect(tui.ui.getFocusedComponent() === access.editor).toBe(true);
			await cover.settle?.(started);
			await expectFullyRedrawn(started);
		},
	);

	it.each(MODES)("when an extension sets one while its dialog shows (%s)", async (tuiMode) => {
		const started = await start(tuiMode, "dark", { extension: commands });
		const { tui, run } = started;
		const before = promptStyle(tui);

		const answered = run("/recolor");
		await waitForScreen(tui, "Pick a color");
		await vi.waitFor(() => expect(getCurrentThemeName()).toBe("light"), { timeout: 5_000 });
		tui.terminal.sendInput(ENTER);
		await answered;
		await waitForScreen(tui, "ASK VOLT");
		expect(promptStyle(tui)).not.toEqual(before);
		expectEachMessageOnce(started);
		await expectFullyRedrawn(started);
	});

	it.each(MODES)("when the file of the active theme changes while a dialog shows (%s)", async (tuiMode) => {
		const dark = JSON.parse(readFileSync(new URL("../../../src/core/theme/dark.json", import.meta.url), "utf8"));
		const writeTheme = (harness: TuiHarness, userMessageText: string): void =>
			writeFileSync(
				join(harness.tempDir, "themes", "mine.json"),
				JSON.stringify({ ...dark, name: "mine", colors: { ...dark.colors, userMessageText } }),
			);
		const started = await start(tuiMode, "mine", {
			extension: commands,
			prepare: (harness) => {
				mkdirSync(join(harness.tempDir, "themes"));
				writeTheme(harness, "#ff0000");
			},
		});
		const { harness, tui, run } = started;
		expect(getCurrentThemeName()).toBe("mine");
		const before = promptStyle(tui);
		const loaded = theme.getFgAnsi("userMessageText");

		const answered = run("/ask");
		await waitForScreen(tui, "Pick a color");
		// The watcher may miss a write: the file is written again, further apart than the watcher lets one settle.
		await vi.waitFor(
			() => {
				if (theme.getFgAnsi("userMessageText") !== loaded) return;
				writeTheme(harness, "#00ff00");
				throw new Error("The edited theme did not load");
			},
			{ interval: 500, timeout: 20_000 },
		);
		tui.terminal.sendInput(ENTER);
		await answered;
		await waitForScreen(tui, "ASK VOLT");
		expect(promptStyle(tui).foreground).not.toBe(before.foreground);
		expectEachMessageOnce(started);
		await expectFullyRedrawn(started);
	});

	it.each(MODES)("in dark, saying why, when the theme picked cannot be loaded (%s)", async (tuiMode) => {
		const started = await start(tuiMode, "light");
		const { harness, tui } = started;
		const before = promptStyle(tui);
		const file = join(harness.tempDir, "themes", "unloadable.json");
		mkdirSync(join(harness.tempDir, "themes"));
		const light = JSON.parse(readFileSync(new URL("../../../src/core/theme/light.json", import.meta.url), "utf8"));
		writeFileSync(file, JSON.stringify({ ...light, name: "unloadable" }));

		await openThemes(tui);
		rmSync(file);
		// The next in the list after light: no other theme shows on the way to it.
		tui.terminal.sendInput(DOWN);
		await waitForScreen(tui, "→ unloadable");
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, "Type to search");
		tui.terminal.sendInput(ESCAPE);
		await waitForScreen(tui, 'Failed to load theme "unloadable"', "Fell back to dark theme.");

		expect(getCurrentThemeName()).toBe("dark");
		expect(promptStyle(tui)).not.toEqual(before);
		await expectFullyRedrawn(started);
	});

	it.each(MODES)("and keeps the one picked here over what is announced later (%s)", async (tuiMode) => {
		const started = await start(tuiMode, "dark", { extension: commands });
		const { tui, access, run } = started;
		await pickTheme(tui, "light");
		const picked = await settledCells(tui);

		access.applyDaemonThemeSnapshot("dark");
		await run("/paint dark");
		await waitForScreen(tui, "painted dark");
		access.editor.setText("");

		expect(getCurrentThemeName()).toBe("light");
		expect(await settledCells(tui)).toEqual(picked);
	});

	it.each(MODES)("with nothing over it (%s)", async (tuiMode) => {
		const started = await start(tuiMode, "dark");
		const { tui, access } = started;
		const before = promptStyle(tui);
		access.applyDaemonThemeSnapshot("light");
		await renderedScreen(tui);
		expect(promptStyle(tui)).not.toEqual(before);
		expectEachMessageOnce(started);
		await expectFullyRedrawn(started);
	});

	it("in an extension's sidebar panel under a dialog too", async () => {
		const extension: ExtensionFactory = (volt) => {
			commands(volt);
			volt.on("session_start", (_event, ctx) => {
				ctx.ui.setPanel("notes", {
					placement: "sidebar",
					node: { type: "markdown", markdown: "# Side notes\n\n`some code`" },
				});
			});
		};
		const started = await start("fullscreen", "dark", { extension });
		const { tui, access, run } = started;
		await waitForScreen(tui, "Side notes");
		const before = styleOf(tui, "Side notes");

		const answered = run("/ask");
		expect(await waitForScreen(tui, "Pick a color")).not.toContain("Side notes");
		access.applyDaemonThemeSnapshot("light");
		await renderedScreen(tui);
		tui.terminal.sendInput(ENTER);
		await answered;
		await waitForScreen(tui, "Side notes");
		expect(styleOf(tui, "Side notes")).not.toEqual(before);
		await expectFullyRedrawn(started);
	});

	it("and a reload without a theme in the settings still names the reloaded keys in the rows", async () => {
		const { harness, tui, run } = await start("regular", undefined, {
			extension: (volt) => {
				volt.registerCommand("reload-all", { handler: async (_args, ctx) => ctx.reload() });
			},
			startup: {
				seed: async (writer) => {
					await writer.appendMessage(fauxAssistantMessage("The last reply"));
					await seedShellCall(writer, 40);
				},
			},
		});
		await waitForScreen(tui, "$ seq 40", "ctrl+o to expand");
		writeFileSync(join(harness.tempDir, "keybindings.json"), JSON.stringify({ "app.tools.expand": "f9" }));
		// A daemon's answers take a while: the rows are drawn again before the TUI has read its keys.
		const { client } = tui.store;
		const query = client.query.bind(client);
		vi.spyOn(client, "query").mockImplementation((async (...request: Parameters<typeof query>) => {
			const answer = await query(...request);
			await renderedScreen(tui);
			return answer;
		}) as typeof client.query);
		await run("/reload-all");
		expect(await waitForScreen(tui, "$ seq 40", "f9 to expand")).not.toContain("ctrl+o to expand");
	});
});
