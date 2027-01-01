/**
 * Showing or hiding thinking, with Ctrl+T or in `/settings`, changes the
 * messages in place (#1812): every line the conversation's log does not hold,
 * such as an error, a notice or a command's output, stays where it stood.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@hansjm10/volt-ai";
import type { LiveItem } from "@hansjm10/volt-protocol";
import type { TuiMode } from "@hansjm10/volt-tui";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LogWriter } from "../../../src/core/session-writer.ts";
import type { TranscriptRows } from "../../../src/modes/interactive/client/transcript-rows.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";
import {
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiHarnessOptions,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

type ModeAccess = { renderer: { readonly mode: TuiMode }; chatContainer: TranscriptRows };

const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	collapseFinishedTurns: false,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
};
const COLUMNS = 120;
/** More rows than any chat here has, but for those that are to scroll. */
const ROWS = 100;
const ENTER = "\r";
const ESC = "\x1b";
const TOGGLE_THINKING = "\x14";
const PREVIOUS_PROMPT = "\x1b[1;6A";

/** What `startWithLines` puts in the chat between two exchanges, in order; none of it is in the log. */
const LINES = [
	'Extension "test-extension" error: session_start: thrown at start',
	"a notice of the extension",
	"The job completed",
	"Session Info",
	"Error: an error of Volt",
	"Warning: a warning of Volt",
];

const cleanups: Array<() => Promise<unknown>> = [];
// Running marks hold still, so a call's row reads the same at each look.
beforeEach(() => {
	vi.stubEnv("REDUCE_MOTION", "1");
});
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
	vi.unstubAllEnvs();
});

function access(tui: TuiModeFixture): ModeAccess {
	return tui.mode as unknown as ModeAccess;
}

/** Every line of the chat, as it draws now. */
function chat(tui: TuiModeFixture): string[] {
	return access(tui)
		.chatContainer.render(COLUMNS)
		.lines.map((line) => stripAnsi(line).trimEnd());
}

/** The lines of `shown`, a chat that shows its thinking, once that is hidden: every other line stays in its place. */
function hidden(shown: readonly string[]): string[] {
	return shown.map((line) => line.replace(/^⠔⠔ thinking .* thought\.$/, "⠔⠔ Thinking..."));
}

/** Expect `lines` to hold each text once, one below the other. */
function expectOnceInOrder(lines: readonly string[], ...texts: string[]): void {
	const text = lines.join("\n");
	for (const part of texts) expect(text.split(part), part).toHaveLength(2);
	const places = texts.map((part) => text.indexOf(part));
	expect(places).toEqual(places.toSorted((a, b) => a - b));
}

async function writeExchange(writer: Pick<LogWriter, "appendMessage">, name: string, multiline = false): Promise<void> {
	await writer.appendMessage({ role: "user", content: `${name} question.`, timestamp: Date.now() });
	await writer.appendMessage(
		fauxAssistantMessage(
			[
				fauxThinking(multiline ? `${name} thought.\n\nMore detail.` : `${name} thought.`),
				fauxText(`${name} answer.`),
			],
			{
				timestamp: Date.now(),
			},
		),
	);
}

/** Hides or shows the thinking, and resolves the lines that say so below the chat once it shows. */
type Toggle = (tui: TuiModeFixture, now: "hidden" | "visible") => Promise<string[]>;

const pressKey: Toggle = async (tui, now) => {
	tui.terminal.sendInput(TOGGLE_THINKING);
	await waitForScreen(tui, `Thinking blocks: ${now}`);
	return ["", ` Thinking blocks: ${now}`];
};

const changeSetting: Toggle = async (tui) => {
	void tui.submit("/settings");
	await waitForScreen(tui, "Type to search");
	tui.terminal.sendInput("Hidethinking");
	await waitForScreen(tui, "› Hide thinking");
	tui.terminal.sendInput(ENTER);
	tui.terminal.sendInput(ESC);
	await vi.waitFor(async () => expect(await renderedScreen(tui)).not.toContain("Hide thinking"), { timeout: 5_000 });
	return [];
};

async function start(tuiMode: TuiMode, options: TuiHarnessOptions = {}, rows = ROWS) {
	const harness = await createTuiHarness({
		globalSettings: SETTINGS,
		startup: { seed: (writer) => writeExchange(writer, "first") },
		...options,
	});
	cleanups.push(() => harness.cleanup());
	return { harness, tui: await harness.startMode({ tuiMode, columns: COLUMNS, rows }) };
}

/** A chat with `LINES` between the first exchange and the second. */
async function startWithLines(tuiMode: TuiMode): Promise<{ harness: TuiHarness; tui: TuiModeFixture }> {
	const { harness, tui } = await start(tuiMode, {
		whenUnattached: "keep",
		extension: (volt) => {
			volt.on("session_start", () => {
				throw new Error("thrown at start");
			});
			volt.registerWorkKind("job");
			volt.registerCommand("say", {
				handler: async (_args, ctx) => {
					ctx.ui.notify("a notice of the extension");
					await ctx.startWork("job", { title: "The job" }, async () => ({ outcome: "completed" }));
				},
			});
		},
	});
	await waitForScreen(tui, LINES[0]!);
	await tui.submit("/say");
	await waitForScreen(tui, "The job completed");
	await tui.submit("/session");
	tui.mode.showError("an error of Volt");
	tui.mode.showWarning("a warning of Volt");
	await writeExchange(harness.startup.session.sessionWriter, "second");
	await waitForScreen(tui, "second answer.");
	return { harness, tui };
}

describe.each(["regular", "fullscreen"] as const)(
	"regression #1812: showing or hiding thinking, %s mode",
	(tuiMode) => {
		it.each([
			{ way: "Ctrl+T", toggle: pressKey },
			{ way: "/settings", toggle: changeSetting },
		])("keeps every line in its place with $way, and saves the choice", async ({ toggle }) => {
			const { harness, tui } = await startWithLines(tuiMode);
			const saved = (): unknown =>
				JSON.parse(readFileSync(join(harness.tempDir, "settings.json"), "utf8")).hideThinkingBlock;
			const shown = chat(tui);
			const second = ["second question.", "second thought.", "second answer."];
			expectOnceInOrder(shown, "first thought.", "first answer.", ...LINES, ...second);

			const saidHidden = await toggle(tui, "hidden");
			expect(hidden(shown).join("\n")).not.toContain("thought.");
			expect(chat(tui)).toEqual([...hidden(shown), ...saidHidden]);
			await waitForScreen(tui, ...LINES);
			await vi.waitFor(() => expect(saved()).toBe(true));

			const saidVisible = await toggle(tui, "visible");
			expect(chat(tui)).toEqual([...shown, ...saidVisible]);
			await waitForScreen(tui, ...LINES);
			await vi.waitFor(() => expect(saved()).toBe(false));
		});

		it("follows the choice in a reply that is still streaming", async () => {
			const { harness, tui } = await start(tuiMode);
			const { liveState, session } = harness.startup;
			const stream = (event: Extract<LiveItem, { type: "assistant_delta" }>["event"]): void =>
				liveState.stream([{ type: "assistant_delta", event }]);
			const timestamp = Date.now();
			liveState.stream([{ type: "assistant_start", message: fauxAssistantMessage([], { timestamp }) }]);
			stream({ type: "thinking_start", contentIndex: 0 });
			stream({ type: "thinking_delta", contentIndex: 0, delta: "early thought." });
			await waitForScreen(tui, "first thought.", "early thought.");

			await pressKey(tui, "hidden");
			expect(chat(tui).filter((line) => line === "⠔⠔ Thinking...")).toHaveLength(2);
			expect(chat(tui).join("\n")).not.toContain("thought.");
			stream({ type: "thinking_delta", contentIndex: 0, delta: "\n\nlater thought." });
			stream({ type: "text_start", contentIndex: 1 });
			stream({ type: "text_delta", contentIndex: 1, delta: "streamed" });
			const later = await waitForScreen(tui, "first answer.", "streamed");
			expect(later).not.toContain("thought.");

			await pressKey(tui, "visible");
			await waitForScreen(tui, "first thought.", "early thought.", "later thought.", "streamed");
			await pressKey(tui, "hidden");
			stream({ type: "text_delta", contentIndex: 1, delta: " answer." });
			await waitForScreen(tui, "streamed answer.");
			await session.sessionWriter.appendMessage(
				fauxAssistantMessage([fauxThinking("early thought.\n\nlater thought."), fauxText("streamed answer.")], {
					timestamp,
				}),
			);
			await vi.waitFor(() => expect(tui.store.live.assistant).toBeUndefined());
			await renderedScreen(tui);
			expect(chat(tui).join("\n")).not.toContain("thought.");
			expectOnceInOrder(chat(tui), "first answer.", "streamed answer.");

			await pressKey(tui, "visible");
			expectOnceInOrder(
				chat(tui),
				"first thought.",
				"first answer.",
				"early thought.",
				"later thought.",
				"streamed answer.",
			);
		});

		it("leaves the rows of finished and running calls as they are, and a running one shows its result", async () => {
			const release = Promise.withResolvers<void>();
			cleanups.push(async () => release.resolve());
			const { harness, tui } = await start(tuiMode, {
				extension: (volt) => {
					volt.registerTool({
						name: "look_up",
						label: "look up",
						description: "Looks a word up",
						parameters: Type.Object({ word: Type.String() }),
						execute: async (_id, { word }) => {
							if (word === "beta") await release.promise;
							return { content: [{ type: "text", text: `found ${word}` }] };
						},
					});
				},
			});
			const lookUp = (word: string) =>
				fauxAssistantMessage([fauxThinking(`${word} thought.`), fauxToolCall("look_up", { word })], {
					stopReason: "toolUse",
				});
			harness.faux.setResponses([lookUp("alpha"), lookUp("beta"), fauxAssistantMessage("Both looked up.")]);
			const run = harness.startup.session.prompt("look both up");
			await waitForScreen(tui, "found alpha", "beta thought.");
			await vi.waitFor(() => expect([...tui.store.live.tools.values()]).toMatchObject([{ ended: false }]));
			await renderedScreen(tui);
			const shown = chat(tui);
			const titles = (): string[] => chat(tui).filter((line) => line.includes("look_up"));
			expect(titles()).toEqual(["⠰⠆ look_up", "⠊⠱ look_up"]);

			const saidHidden = await pressKey(tui, "hidden");
			expect(chat(tui)).toEqual([...hidden(shown), ...saidHidden]);
			const saidVisible = await pressKey(tui, "visible");
			expect(chat(tui)).toEqual([...shown, ...saidVisible]);

			await pressKey(tui, "hidden");
			release.resolve();
			await run;
			await waitForScreen(tui, "found alpha", "found beta", "Both looked up.");
			expect(titles()).toEqual(["⠰⠆ look_up", "⠰⠆ look_up"]);
			expect(chat(tui).join("\n")).not.toContain("thought.");
		});
	},
);

describe("regression #1812: what the user looks at", () => {
	it("is the transcript viewer in regular mode, which shows the lines too", async () => {
		const { tui } = await startWithLines("regular");
		expect(access(tui).renderer.mode).toBe("regular");
		await pressKey(tui, "hidden");
		expect(access(tui).renderer.mode).toBe("fullscreen");
		const viewer = await waitForScreen(tui, "Transcript ·", ...LINES);
		expectOnceInOrder(viewer.split("\n"), "first answer.", ...LINES, "second answer.", "Thinking blocks: hidden");
		expect(viewer).not.toContain("thought.");

		tui.terminal.sendInput(ESC);
		await vi.waitFor(() => expect(access(tui).renderer.mode).toBe("regular"));
		expect(await waitForScreen(tui, ...LINES)).not.toContain("Transcript ·");
	});

	it("is every line of a streaming reply in regular mode, also when scrollback holds the start of it", async () => {
		const { harness, tui } = await start("regular", {}, 24);
		const numbered = (count: number, name: string): string[] =>
			Array.from({ length: count }, (_, index) => `${name} ${index + 1}.`);
		const lines = numbered(30, "line");
		// The text alone is longer than what is in scrollback: the rows show a message that is shorter afresh anyway.
		const content = [
			fauxThinking(numbered(3, "consideration").join("\n\n")),
			fauxText(`${lines.join("\n\n")}\n\nmore to come`),
		];
		harness.startup.liveState.stream([{ type: "assistant_start", message: fauxAssistantMessage(content) }]);
		await waitForScreen(tui, "more to come");
		const written = (): string => tui.terminal.getScrollBuffer().join("\n");
		expect(written()).toContain("consideration 3.");
		expect(tui.screen()).not.toContain("consideration");

		await changeSetting(tui, "hidden");
		await waitForScreen(tui, "more to come");
		const after = written();
		expect(lines.filter((line) => !after.slice(after.lastIndexOf("⠔⠔ Thinking...")).includes(line))).toEqual([]);
	});

	it("stays where the user scrolled to in fullscreen mode, while the messages above get shorter", async () => {
		const { tui } = await start(
			"fullscreen",
			{
				startup: {
					seed: async (writer) => {
						for (let number = 1; number <= 12; number++) await writeExchange(writer, `number ${number}`, true);
					},
				},
			},
			20,
		);
		await waitForScreen(tui, "number 12 answer.");
		const { list } = access(tui).chatContainer;
		const top = (): string => tui.screen().split("\n").slice(0, 2).join("\n");
		for (let step = 0; step < 4; step++) {
			const before = list.scrollTop;
			tui.terminal.sendInput(PREVIOUS_PROMPT);
			await vi.waitFor(() => expect(list.scrollTop).toBeLessThan(before));
		}
		await renderedScreen(tui);
		const question = /number \d+ question\./.exec(top())?.[0] ?? "no question at the top";
		expect(top()).toContain(question);
		const { scrollTop } = list;

		for (const now of ["hidden", "visible"] as const) {
			tui.terminal.sendInput(TOGGLE_THINKING);
			// The status shows at the end of the transcript, below the view.
			await vi.waitFor(() =>
				expect(list.renderRowAt(list.rowCount - 1)?.lines.join("\n")).toContain(`Thinking blocks: ${now}`),
			);
			const shown = await waitForScreen(tui, now === "hidden" ? "⠔⠔ Thinking..." : "⠔⠔ thinking");
			expect(shown.includes("thought.")).toBe(now === "visible");
			expect(top()).toContain(question);
			expect(list.isFollowingEnd).toBe(false);
			// The list may measure the messages above the view later.
			await vi.waitFor(() => {
				if (now === "hidden") expect(list.scrollTop).toBeLessThan(scrollTop);
				else expect(list.scrollTop).toBe(scrollTop);
			});
		}
	});
});
