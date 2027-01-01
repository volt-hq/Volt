/**
 * The messages already drawn follow the display settings the TUI reads again
 * (#1817): after a move to a conversation of another project or a switch of
 * the settings profile, whether thinking shows, whether images show and how
 * wide, and how far code is indented are the same in the whole chat, in
 * regular mode in the terminal's scrollback too. No line is lost or doubled.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@hansjm10/volt-ai";
import type { LiveItem } from "@hansjm10/volt-protocol";
import { resetCapabilitiesCache, setCapabilities, type TuiMode } from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionFactory } from "../../../src/core/extensions/index.ts";
import type { HostedConversation } from "../../../src/core/host/hosted-conversation.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import type { LogWriter } from "../../../src/core/session-writer.ts";
import { type Settings, SettingsManager } from "../../../src/core/settings-manager.ts";
import type { TranscriptRows } from "../../../src/modes/interactive/client/transcript-rows.ts";
import type { TuiSettingsScope } from "../../../src/modes/interactive/interactive-mode.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";
import {
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

type ModeAccess = {
	readonly renderer: { readonly mode: TuiMode };
	readonly chatContainer: TranscriptRows;
	readonly settingsScope: TuiSettingsScope;
};
type Thinking = "hidden" | "visible";

const MODES = ["regular", "fullscreen"] as const;
const SETTINGS: Partial<Settings> = {
	theme: "dark",
	quietStartup: true,
	collapseFinishedTurns: false,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
};
const COLUMNS = 120;
/** Fewer rows than any history here has: in regular mode most of it is in the terminal's scrollback. */
const ROWS = 24;
/** The exchanges of each history. */
const TURNS = 5;
const PROFILE = "other";
const PROFILE_STATUS = ` Profile: ${PROFILE}. Reloaded keybindings, extensions, skills, prompts, themes`;

const ENTER = "\r";
const ESC = "\x1b";
const TOGGLE_THINKING = "\x14";
const TOGGLE_TURNS = "\x1bo";
const PREVIOUS_PROMPT = "\x1b[1;6A";
const CLEAR_SCROLLBACK = "\x1b[3J";

const cleanups: Array<() => unknown> = [];
beforeEach(() => {
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
});
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
	vi.restoreAllMocks();
	resetCapabilitiesCache();
});

/** The start of a PNG ten times as wide as high: wide enough to exercise 30/60/80-cell widths without upscaling. */
function pngHeader(): string {
	const header = Buffer.alloc(24);
	header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
	header.writeUInt32BE(1000, 16);
	header.writeUInt32BE(100, 20);
	return header.toString("base64");
}

const code = (text: string): string => `\`\`\`\n${text}\n\`\`\``;
const answer = (turn: number, name: string): string => `answer ${turn} of ${name}.`;

/** A question and a reply with thinking, each with code. */
async function writeExchange(writer: Pick<LogWriter, "appendMessage">, turn: number, name: string): Promise<void> {
	const what = `${turn} of ${name}`;
	await writer.appendMessage({
		role: "user",
		content: `question ${what}.\n\n${code(`asked ${what}`)}`,
		timestamp: Date.now(),
	});
	await writer.appendMessage(
		fauxAssistantMessage([
			fauxThinking(`thought ${what}.\n\n${code(`pondered ${what}`)}`),
			fauxText(`${code(`replied ${what}`)}\n\n${answer(turn, name)}`),
		]),
	);
}

/** `TURNS` exchanges, and before them a call whose result is an image. */
async function writeHistory(writer: LogWriter, name: string): Promise<void> {
	await writer.appendMessage(
		fauxAssistantMessage(fauxToolCall("photograph", {}, { id: "call-1" }), { stopReason: "toolUse" }),
	);
	await writer.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "photograph",
		content: [{ type: "image", data: pngHeader(), mimeType: "image/png" }],
		isError: false,
		timestamp: Date.now(),
	});
	for (let turn = 1; turn <= TURNS; turn++) await writeExchange(writer, turn, name);
}

function access(tui: TuiModeFixture): ModeAccess {
	return tui.mode as unknown as ModeAccess;
}

/** The lines as plain text; what places an image draws no text. */
function plain(lines: readonly string[]): string[] {
	return lines.map((line) => (line.includes("\x1b_G") ? "" : stripAnsi(line).trimEnd()));
}

/** Every line of the chat, as it draws now. */
const chat = (tui: TuiModeFixture): string[] => plain(access(tui).chatContainer.render(COLUMNS).lines);

/** Every line fullscreen's list shows, finished turns folded. */
const listed = (tui: TuiModeFixture): string[] => plain(access(tui).chatContainer.list.render(COLUMNS).lines);

/** How many turns of a history fullscreen's list shows folded: the image's call is a turn of its own. */
const folded = (tui: TuiModeFixture): number => listed(tui).filter((line) => line.includes("Worked")).length;

/** All the terminal holds, scrollback first. */
const written = (tui: TuiModeFixture): string => plain(tui.terminal.getScrollBuffer()).join("\n");

const count = (text: string, part: string): number => text.split(part).length - 1;

/** The lines of `shown`, a chat that shows its thinking, once that is hidden: every other line stays in its place. */
function hidden(shown: readonly string[]): string[] {
	return shown
		.join("\n")
		.replaceAll(/⠔⠔ thinking\n.*?```.*?```/gs, "⠔⠔ Thinking...")
		.split("\n");
}

/** The history of the conversation `name` as the chat draws it now: its lines, and where its images stand. */
function history(tui: TuiModeFixture, name: string) {
	const frame = access(tui).chatContainer.render(COLUMNS);
	const lines = plain(frame.lines);
	return {
		lines: lines.slice(0, lines.findIndex((line) => line.includes(answer(TURNS, name))) + 1),
		images: frame.images.map(({ top, left, columns, rows }) => ({ top, left, columns, rows })),
	};
}

/** Expect each of the `turns` exchanges of `name` once in `text`, all with their thinking as `now` says. */
function expectThinking(text: string, now: Thinking, name: string, turns: number): void {
	const visible = now === "visible" ? 1 : 0;
	expect(count(text, "⠔⠔ thinking"), text).toBe(visible * turns);
	expect(count(text, "⠔⠔ Thinking..."), text).toBe((1 - visible) * turns);
	for (let turn = 1; turn <= turns; turn++) {
		expect(count(text, `thought ${turn} of ${name}.`)).toBe(visible);
		expect(count(text, `pondered ${turn} of ${name}`)).toBe(visible);
		expect(count(text, answer(turn, name))).toBe(1);
	}
}

/** Wait until the whole chat, in regular mode also all the terminal holds, shows or hides its thinking as `now` says. */
async function waitForThinking(tui: TuiModeFixture, now: Thinking, name: string, turns = TURNS): Promise<void> {
	await vi.waitFor(async () => {
		await renderedScreen(tui);
		expectThinking(chat(tui).join("\n"), now, name, turns);
		if (access(tui).renderer.mode === "regular") expectThinking(written(tui), now, name, turns);
	});
}

interface Started {
	readonly harness: TuiHarness;
	readonly tui: TuiModeFixture;
	/** What the project or the profile the TUI goes to sets. */
	readonly sets: Partial<Settings>;
}

async function start(
	tuiMode: TuiMode,
	options: { own?: Partial<Settings>; sets?: Partial<Settings>; extension?: ExtensionFactory },
): Promise<Started> {
	const { own, sets = {}, extension } = options;
	const harness = await createTuiHarness({
		globalSettings: { ...SETTINGS, ...own, profiles: { [PROFILE]: sets } },
		startup: { seed: (writer) => writeHistory(writer, "start") },
		...(extension === undefined ? {} : { extension }),
	});
	cleanups.push(() => harness.cleanup());
	const tui = await harness.startMode({ tuiMode, columns: COLUMNS, rows: ROWS });
	await waitForScreen(tui, answer(TURNS, "start"));
	return { harness, tui, sets };
}

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "volt-1817-"));
	// The last to go: a conversation may still run there.
	cleanups.unshift(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

function shownConversation({ harness, tui }: Started): HostedConversation {
	const conversation = harness.host.get(tui.store.conversation ?? "");
	if (!conversation) throw new Error("The conversation shown is not open");
	return conversation;
}

/** Called with the name of the history the TUI shows, just before it reads its settings again. */
type Look = (name: string) => Promise<void> | void;

/** Resume a conversation that runs in `cwd`. A daemon's answers take a while: its history is drawn before the settings are read. */
async function resumeIn({ harness, tui }: Started, cwd: string, look?: Look): Promise<string> {
	const manager = await SessionManager.create(cwd, harness.sessionDir);
	await writeHistory(manager.logWriter, "there");
	const ref = manager.getSessionRef();
	if (!ref) throw new Error("The session is not stored");
	await manager.closePersistence();

	const answered = Promise.withResolvers<void>();
	const { client } = tui.store;
	const query = client.query.bind(client);
	const spy = vi.spyOn(client, "query").mockImplementation((async (...request: Parameters<typeof query>) => {
		const answer = await query(...request);
		if (request[0] === "settings" && tui.store.conversation === ref.sessionId) await answered.promise;
		return answer;
	}) as typeof client.query);
	expect(await tui.resume(ref)).toMatchObject({ cancelled: false });
	await waitForScreen(tui, answer(TURNS, "there"), "Resumed session");
	expect(access(tui).settingsScope.cwd).not.toBe(cwd);
	await look?.("there");
	answered.resolve();
	await vi.waitFor(() => expect(access(tui).settingsScope.cwd).toBe(cwd));
	spy.mockRestore();
	await renderedScreen(tui);
	return "there";
}

type ReadAgain = (started: Started, look?: Look) => Promise<string>;

const moveToProject: ReadAgain = async (started, look) => {
	const project = temporaryDirectory();
	mkdirSync(join(project, ".volt"));
	writeFileSync(join(project, ".volt", "settings.json"), JSON.stringify(started.sets));
	return resumeIn(started, project, look);
};

/** Another terminal saved the settings for every project; this one keeps its own until it moves. */
const moveAfterOtherTerminal: ReadAgain = async (started, look) => {
	const { harness, sets } = started;
	const otherTerminal = SettingsManager.create(harness.startup.cwd, harness.tempDir);
	otherTerminal.setHideThinkingBlock(sets.hideThinkingBlock === true);
	await otherTerminal.flush();
	return resumeIn(started, temporaryDirectory(), look);
};

const switchProfile: ReadAgain = async ({ tui }, look) => {
	await look?.("start");
	await tui.submit(`/profile ${PROFILE}`);
	await vi.waitFor(() => expect(access(tui).settingsScope.profile).toBe(PROFILE));
	await waitForScreen(tui, PROFILE_STATUS);
	return "start";
};

/** Draw the chat afresh with the settings as they are now. */
async function reload(tui: TuiModeFixture): Promise<void> {
	await tui.submit("/reload");
	await vi.waitFor(() => expect(chat(tui).at(-1)).toMatch(/^ Reloaded keybindings/));
	await renderedScreen(tui);
}

describe.each(MODES)("regression #1817: settings read again reach the messages drawn, %s mode", (tuiMode) => {
	describe.each<{ way: string; readAgain: ReadAgain; own?: Partial<Settings> }>([
		{ way: "a move to a project that sets it", readAgain: moveToProject },
		{ way: "a move after another terminal saved it", readAgain: moveAfterOtherTerminal },
		{ way: "a switch to a profile that sets it", readAgain: switchProfile },
		// A theme the settings name redraws the terminal's scrollback by itself.
		{ way: "a switch to a profile, without a theme", readAgain: switchProfile, own: { theme: undefined } },
	])("thinking, after $way", ({ readAgain, own }) => {
		it.each<{ before: Thinking; after: Thinking }>([
			{ before: "visible", after: "hidden" },
			{ before: "hidden", after: "visible" },
		])("is $after in the whole chat instead of $before, and the first Ctrl+T turns it round", async (thinking) => {
			const { before, after } = thinking;
			const started = await start(tuiMode, {
				own: { ...own, hideThinkingBlock: before === "hidden" },
				sets: { hideThinkingBlock: after === "hidden" },
			});
			const { tui } = started;
			const name = await readAgain(started, (shown) => waitForThinking(tui, before, shown));
			await waitForThinking(tui, after, name);

			await writeExchange(shownConversation(started).session.sessionWriter, TURNS + 1, name);
			await waitForScreen(tui, answer(TURNS + 1, name));
			await waitForThinking(tui, after, name, TURNS + 1);

			tui.terminal.sendInput(TOGGLE_THINKING);
			await waitForScreen(tui, `Thinking blocks: ${before}`);
			expectThinking(chat(tui).join("\n"), before, name, TURNS + 1);
		});
	});

	const INDENT = " ".repeat(10);
	describe.each<{ setting: string; sets: Partial<Settings>; follows: (drawn: ReturnType<typeof history>) => void }>([
		{
			setting: "terminal.showImages",
			sets: { terminal: { showImages: false } },
			follows: ({ images }) => expect(images).toEqual([]),
		},
		{
			setting: "terminal.imageWidthCells",
			sets: { terminal: { imageWidthCells: 30 } },
			follows: ({ images }) => expect(images).toMatchObject([{ columns: 30 }]),
		},
		{
			setting: "markdown.codeBlockIndent",
			sets: { markdown: { codeBlockIndent: INDENT } },
			follows: ({ lines }) => {
				for (const text of ["asked", "pondered", "replied"]) {
					expect(lines.filter((line) => line.includes(`${INDENT}${text} `))).toHaveLength(TURNS);
				}
			},
		},
	])("$setting", ({ sets, follows }) => {
		it.each([
			{ way: "a move to a project", readAgain: moveToProject },
			{ way: "a switch to a profile", readAgain: switchProfile },
		])("looks after $way that sets it as in a chat drawn afresh", async ({ readAgain }) => {
			const started = await start(tuiMode, { sets });
			const { tui } = started;
			let before: ReturnType<typeof history> | undefined;
			const name = await readAgain(started, (shown) => {
				before = history(tui, shown);
			});
			const after = history(tui, name);
			expect(before?.images).toMatchObject([{ columns: 60 }]);
			expect(after).not.toEqual(before);
			follows(after);
			if (tuiMode === "regular") {
				expect(written(tui)).toContain(after.lines.join("\n"));
				for (let turn = 1; turn <= TURNS; turn++) expect(count(written(tui), answer(turn, name))).toBe(1);
			}
			await reload(tui);
			expect(after).toEqual(history(tui, name));
		});
	});

	it("keeps what stood in the chat beside the messages, once and in its place", async () => {
		const started = await start(tuiMode, {
			sets: { hideThinkingBlock: true },
			extension: (volt) => {
				volt.registerCommand("say", {
					handler: async (_args, ctx) => ctx.ui.notify("a notice of the extension"),
				});
			},
		});
		const { harness, tui } = started;
		await tui.submit("/say");
		await waitForScreen(tui, "a notice of the extension");
		await tui.submit("/session");
		tui.mode.showError("an error of Volt");
		tui.mode.showWarning("a warning of Volt");
		await writeExchange(harness.startup.session.sessionWriter, TURNS + 1, "start");
		await waitForScreen(tui, answer(TURNS + 1, "start"));
		const shown = chat(tui);

		await switchProfile(started);
		expect(chat(tui)).toEqual([...hidden(shown), "", PROFILE_STATUS]);
		expectThinking(chat(tui).join("\n"), "hidden", "start", TURNS + 1);
		const texts = [
			answer(TURNS, "start"),
			"a notice of the extension",
			"Session Info",
			"Error: an error of Volt",
			"Warning: a warning of Volt",
			answer(TURNS + 1, "start"),
			PROFILE_STATUS,
		];
		for (const text of tuiMode === "regular" ? [chat(tui).join("\n"), written(tui)] : [chat(tui).join("\n")]) {
			expect(texts.map((part) => [part, count(text, part)])).toEqual(texts.map((part) => [part, 1]));
			const places = texts.map((part) => text.indexOf(part));
			expect(places).toEqual(places.toSorted((a, b) => a - b));
		}
	});

	it("reaches a reply that is streaming, which goes on", async () => {
		const started = await start(tuiMode, { sets: { hideThinkingBlock: true } });
		const { tui } = started;
		const numbered = (from: number, to: number): string[] =>
			Array.from({ length: to - from + 1 }, (_, index) => `line ${from + index}.`);
		const consideration = ["consideration 1.", "consideration 2.", "consideration 3."].join("\n\n");
		const timestamp = Date.now();
		const stream = (event: Extract<LiveItem, { type: "assistant_delta" }>["event"]): void =>
			shownConversation(started).liveState.stream([{ type: "assistant_delta", event }]);
		/** Each of the first `to` lines once, without the thinking before them. */
		const expectStreamed = (to: number): void => {
			for (const text of tuiMode === "regular" ? [chat(tui).join("\n"), written(tui)] : [chat(tui).join("\n")]) {
				expect(numbered(1, to).filter((line) => count(text, line) !== 1)).toEqual([]);
				expect(text).not.toContain("consideration");
				expect(count(text, "⠔⠔ Thinking...")).toBe(TURNS + 1);
			}
		};

		await moveToProject(started, async () => {
			const { liveState } = shownConversation(started);
			liveState.stream([{ type: "assistant_start", message: fauxAssistantMessage([], { timestamp }) }]);
			stream({ type: "thinking_start", contentIndex: 0 });
			stream({ type: "thinking_delta", contentIndex: 0, delta: consideration });
			stream({ type: "text_start", contentIndex: 1 });
			stream({ type: "text_delta", contentIndex: 1, delta: numbered(1, 30).join("\n\n") });
			await waitForScreen(tui, "line 30.");
			// In regular mode the start of the reply is in the terminal's scrollback already.
			expect(tuiMode === "regular" ? written(tui) : chat(tui).join("\n")).toContain("consideration 1.");
		});
		await waitForScreen(tui, "line 30.");
		expectStreamed(30);

		stream({ type: "text_delta", contentIndex: 1, delta: `\n\n${numbered(31, 60).join("\n\n")}` });
		await waitForScreen(tui, "line 60.");
		expectStreamed(60);

		await shownConversation(started).session.sessionWriter.appendMessage(
			fauxAssistantMessage([fauxThinking(consideration), fauxText(numbered(1, 60).join("\n\n"))], { timestamp }),
		);
		await vi.waitFor(() => expect(tui.store.live.assistant).toBeUndefined());
		await waitForScreen(tui, "line 60.");
		expectStreamed(60);
	});

	it.each([
		{ entry: "Show images", images: [] },
		{ entry: "Image width", images: [{ columns: 80 }] },
	])("follows $entry in /settings", async ({ entry, images }) => {
		const { tui } = await start(tuiMode, {});
		expect(history(tui, "start").images).toMatchObject([{ columns: 60 }]);
		void tui.submit("/settings");
		await waitForScreen(tui, "Type to search");
		tui.terminal.sendInput(entry.replace(" ", ""));
		await waitForScreen(tui, `› ${entry}`);
		tui.terminal.sendInput(ENTER);
		if (entry === "Image width") {
			await waitForScreen(tui, "Settings › Image Width");
			tui.terminal.sendInput("\x1b[B");
			tui.terminal.sendInput(ENTER);
			await waitForScreen(tui, "Type to search");
		}
		tui.terminal.sendInput(ESC);
		await vi.waitFor(async () => expect(await renderedScreen(tui)).not.toContain(entry));
		const drawn = history(tui, "start").images;
		expect(drawn).toHaveLength(images.length);
		expect(drawn).toMatchObject(images);
	});
});

describe("regression #1817: what the user looks at", () => {
	it("is not written to regular mode's scrollback again when the project moved to has the same settings", async () => {
		const started = await start("regular", {
			sets: {
				hideThinkingBlock: false,
				terminal: { showImages: true, imageWidthCells: 60 },
				markdown: { codeBlockIndent: "  " },
			},
		});
		const write = vi.spyOn(started.tui.terminal, "write");
		const clears = (): number => count(write.mock.calls.map(([data]) => data).join(""), CLEAR_SCROLLBACK);
		let before = 0;
		await moveToProject(started, () => {
			before = clears();
		});
		expect(before).toBe(1);
		expect(clears()).toBe(before);
	});

	it("are the same folded turns in fullscreen mode", async () => {
		const { tui } = await start("fullscreen", {
			own: { collapseFinishedTurns: true },
			sets: { hideThinkingBlock: true },
		});
		const before = listed(tui);
		expect(folded(tui)).toBe(TURNS + 1);
		expect(before.join("\n")).not.toContain("⠔⠔");
		await tui.store.client.intent("set_profile", { name: PROFILE });
		await waitForThinking(tui, "hidden", "start");
		expect(listed(tui)).toEqual(before);
	});

	it("are the replies of folded turns with the new indentation, when the turns were expanded meanwhile", async () => {
		const started = await start("fullscreen", {
			own: { collapseFinishedTurns: true },
			sets: { markdown: { codeBlockIndent: " ".repeat(10) } },
		});
		const { tui } = started;
		const replied = (): string[] => listed(tui).filter((line) => line.includes("replied"));
		expect(folded(tui)).toBe(TURNS + 1);
		const before = replied();
		tui.terminal.sendInput(TOGGLE_TURNS);
		await waitForScreen(tui, "Finished turns: expanded");
		expect(folded(tui)).toBe(0);
		await switchProfile(started);
		tui.terminal.sendInput(TOGGLE_TURNS);
		await waitForScreen(tui, "Finished turns: collapsed");
		expect(folded(tui)).toBe(TURNS + 1);
		expect(replied()).toEqual(before.map((line) => `${" ".repeat(8)}${line}`));
	});

	it("stays where the user scrolled to in fullscreen mode, while the messages above get shorter", async () => {
		const { tui } = await start("fullscreen", { sets: { hideThinkingBlock: true } });
		const { list } = access(tui).chatContainer;
		for (let step = 0; step < 2; step++) {
			const before = list.scrollTop;
			tui.terminal.sendInput(PREVIOUS_PROMPT);
			await vi.waitFor(() => expect(list.scrollTop).toBeLessThan(before));
		}
		await renderedScreen(tui);
		const top = (): string => tui.screen().split("\n").slice(0, 2).join("\n");
		const question = /question \d+ of start\./.exec(top())?.[0] ?? "no question at the top";
		expect(top()).toContain(question);
		const { scrollTop } = list;

		await tui.store.client.intent("set_profile", { name: PROFILE });
		await waitForThinking(tui, "hidden", "start");
		expect(await waitForScreen(tui, "⠔⠔ Thinking...")).not.toContain("⠔⠔ thinking");
		expect(top()).toContain(question);
		expect(list.isFollowingEnd).toBe(false);
		// The list may measure the messages above the view later.
		await vi.waitFor(() => expect(list.scrollTop).toBeLessThan(scrollTop));
	});
});
