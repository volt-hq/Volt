/**
 * What the user sends from the editor brings the conversation to its end, from
 * where it follows new output (#1836). Nothing else moves a view of fullscreen
 * the user scrolled up, and closing the `/transcript` viewer puts the list it
 * shares with fullscreen back at its end.
 */

import { type AssistantMessage, fauxAssistantMessage } from "@hansjm10/volt-ai";
import type { TuiMode, VirtualList } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranscriptRows } from "../../../src/modes/interactive/client/transcript-rows.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";
import {
	connectRelayedPhone,
	createTuiHarness,
	relayPhone,
	relayPreamble,
	renderedScreen,
	type TuiHarness,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

type ModeAccess = {
	readonly renderer: { readonly mode: TuiMode };
	readonly chatContainer: TranscriptRows;
};

const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
};
const COLUMNS = 100;
const ROWS = 30;
/** The exchanges of the history: several screens of them. */
const EXCHANGES = 40;
const LAST_ANSWER = `answer ${EXCHANGES}.`;
const NOTICE = "a notice of the extension";

const ENTER = "\r";
const ALT_ENTER = "\x1b\r";
const ESC = "\x1b";
const PAGE_UP = "\x1b[5~";
const HOME = "\x1b[H";
const CLEAR_SCROLLBACK = "\x1b[3J";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
	vi.restoreAllMocks();
});

interface Started {
	readonly harness: TuiHarness;
	readonly tui: TuiModeFixture;
	/** The conversation's rows, as fullscreen and the `/transcript` viewer scroll them. */
	readonly list: VirtualList;
}

async function start(tuiMode: TuiMode): Promise<Started> {
	const harness = await createTuiHarness({
		globalSettings: SETTINGS,
		startup: {
			seed: async (writer) => {
				for (let index = 1; index <= EXCHANGES; index++) {
					await writer.appendMessage({ role: "user", content: `question ${index}.`, timestamp: Date.now() });
					await writer.appendMessage(fauxAssistantMessage(`answer ${index}.`));
				}
			},
		},
		extension: (volt) => {
			volt.registerCommand("say", { handler: async (_args, ctx) => ctx.ui.notify(NOTICE) });
		},
	});
	cleanups.push(() => harness.cleanup());
	const tui = await harness.startMode({ tuiMode, columns: COLUMNS, rows: ROWS });
	await waitForScreen(tui, LAST_ANSWER);
	return { harness, tui, list: access(tui).chatContainer.list };
}

function access(tui: TuiModeFixture): ModeAccess {
	return tui.mode as unknown as ModeAccess;
}

/** A turn the faux provider holds open until it is released, at the latest when the test ends. */
function heldTurn(text: string) {
	const started = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	cleanups.push(async () => released.resolve());
	return {
		started: started.promise,
		release: () => released.resolve(),
		response: async (): Promise<AssistantMessage> => {
			started.resolve();
			await released.promise;
			return fauxAssistantMessage(text);
		},
	};
}

/** Type `text` and press `key`. */
function send(tui: TuiModeFixture, text: string, key = ENTER): void {
	tui.terminal.sendInput(text);
	tui.terminal.sendInput(key);
}

/** The first rows of the screen: the dock below the conversation takes none of them when it grows. */
const top = (screen: string): string[] => screen.split("\n").slice(0, 10);

/** Scroll up until the end of the history is out of view; resolves the first rows of the screen. */
async function scrollUp({ tui, list }: Started): Promise<string[]> {
	for (let page = 0; page < 3; page++) tui.terminal.sendInput(PAGE_UP);
	const shown = await renderedScreen(tui);
	expect(shown).toMatch(/answer \d+\./);
	expect(shown).not.toContain(LAST_ANSWER);
	expect(list.isFollowingEnd).toBe(false);
	return top(shown);
}

/** Wait until the conversation holds `text`, in view or not. */
async function waitForRow(list: VirtualList, text: string): Promise<void> {
	await vi.waitFor(() => expect(stripAnsi(list.render(COLUMNS).lines.join("\n"))).toContain(text), { timeout: 5_000 });
}

describe("regression #1836: what the user sends after scrolling up in fullscreen mode is on the screen", () => {
	it("shows a prompt at once, and its answer as it comes", async () => {
		const started = await start("fullscreen");
		const { harness, tui, list } = started;
		const turn = heldTurn(Array.from({ length: 2 * ROWS }, (_, index) => `line ${index + 1}.`).join("\n\n"));
		harness.faux.setResponses([turn.response]);
		await scrollUp(started);

		send(tui, "tell me more");
		await turn.started;
		await waitForScreen(tui, LAST_ANSWER, "tell me more");
		expect(list.isFollowingEnd).toBe(true);
		turn.release();
		await waitForScreen(tui, `line ${2 * ROWS}.`);
		expect(list.isFollowingEnd).toBe(true);
	});

	it("shows why a prompt failed", async () => {
		const started = await start("fullscreen");
		const { harness, tui } = started;
		const message = "The usage limit has been reached";
		harness.faux.setResponses([
			fauxAssistantMessage([], { stopReason: "error", error: { kind: "quota", retryable: false, message } }),
		]);
		await scrollUp(started);

		send(tui, "tell me more");
		await waitForScreen(tui, "tell me more", message);
	});

	it.each([
		{ what: "a steering message", key: ENTER, queued: "Steering: and this" },
		{ what: "a follow-up", key: ALT_ENTER, queued: "Follow-up: and this" },
	])("shows $what sent during a run, and its answer", async ({ key, queued }) => {
		const started = await start("fullscreen");
		const { harness, tui, list } = started;
		const turn = heldTurn("the first answer");
		harness.faux.setResponses([turn.response, fauxAssistantMessage("the second answer")]);
		send(tui, "tell me more");
		await turn.started;
		await vi.waitFor(() => expect(tui.store.phase?.operation).toBe("turn"));
		await scrollUp(started);

		send(tui, "and this", key);
		await waitForScreen(tui, "tell me more", queued);
		expect(list.isFollowingEnd).toBe(true);
		turn.release();
		const shown = await waitForScreen(tui, "the first answer", "and this", "the second answer");
		expect(shown).not.toContain(queued);
	});

	it("shows a prompt sent with Alt+Enter while the conversation is idle, and its answer", async () => {
		const started = await start("fullscreen");
		started.harness.faux.setResponses([fauxAssistantMessage("the answer")]);
		await scrollUp(started);

		send(started.tui, "tell me more", ALT_ENTER);
		await waitForScreen(started.tui, "tell me more", "the answer");
	});

	it.each([
		{ command: "/session", result: "Session Info" },
		{ command: "/import", result: "Usage: /import <path.jsonl>" },
		{ command: "/say", result: NOTICE },
		{ command: "!echo $((6 * 7)) files", result: "42 files" },
	])("shows the result of $command", async ({ command, result }) => {
		const started = await start("fullscreen");
		await scrollUp(started);

		send(started.tui, command);
		await waitForScreen(started.tui, result);
	});

	it.each([
		{ command: "/settings", key: ENTER, name: "Enter", opened: "Type to search" },
		{ command: "/work", key: ALT_ENTER, name: "Alt+Enter", opened: "─ Work " },
	])("is at the end of the conversation once what $command opened with $name closes", async (opening) => {
		const started = await start("fullscreen");
		const { tui, list } = started;
		await scrollUp(started);

		send(tui, opening.command, opening.key);
		await waitForScreen(tui, opening.opened);
		tui.terminal.sendInput(ESC);
		expect(await waitForScreen(tui, LAST_ANSWER)).not.toContain(opening.opened);
		expect(list.isFollowingEnd).toBe(true);
	});
});

describe("regression #1836: a view the user scrolled up in fullscreen mode keeps its place", () => {
	it("while output arrives, another client sends a prompt, a draft is typed and Escape is pressed", async () => {
		const started = await start("fullscreen");
		const { harness, tui, list } = started;
		const sessionId = harness.startup.id;
		const phone = await connectRelayedPhone(
			relayPhone(harness, relayPreamble(sessionId, harness.tempDir)),
			sessionId,
		);
		cleanups.push(() => phone.close());
		harness.faux.setResponses([fauxAssistantMessage("the answer to the phone")]);
		const before = await scrollUp(started);
		const expectInPlace = async (): Promise<string> => {
			const shown = await renderedScreen(tui);
			expect(top(shown)).toEqual(before);
			expect(list.isFollowingEnd).toBe(false);
			return shown;
		};

		await harness.startup.session.sessionWriter.appendMessage(fauxAssistantMessage("output nobody asked for"));
		await waitForRow(list, "output nobody asked for");
		await expectInPlace();

		expect(await phone.intent("prompt", { message: "sent from the phone" })).toMatchObject({ type: "accepted" });
		await waitForRow(list, "sent from the phone");
		await waitForRow(list, "the answer to the phone");
		await tui.store.client.waitForIdle(10_000);
		await expectInPlace();

		tui.terminal.sendInput("half a thought");
		expect(await expectInPlace()).toContain("half a thought");
		tui.terminal.sendInput(ESC);
		await expectInPlace();
	});

	it("when Enter or Alt+Enter is pressed and there is nothing to send", async () => {
		const started = await start("fullscreen");
		const { tui, list } = started;
		const before = await scrollUp(started);
		const { scrollTop } = list;

		for (const [text, key] of [
			["", ENTER],
			["", ALT_ENTER],
			["   ", ENTER],
		] as const) {
			send(tui, text, key);
			expect(top(await renderedScreen(tui))).toEqual(before);
			expect(list.scrollTop).toBe(scrollTop);
			expect(list.isFollowingEnd).toBe(false);
		}
	});
});

describe("regression #1836: the /transcript viewer, scrolled up and closed", () => {
	/** Open the viewer from regular mode, go to its top and close it. */
	async function visitTop({ tui }: Started): Promise<void> {
		send(tui, "/transcript");
		await waitForScreen(tui, "Transcript ·", LAST_ANSWER);
		tui.terminal.sendInput(HOME);
		await waitForScreen(tui, "question 1.", "answer 1.");
		tui.terminal.sendInput(ESC);
		await vi.waitFor(() => expect(access(tui).renderer.mode).toBe("regular"));
	}

	it("leaves its list at the end, where fullscreen opens and follows new output", async () => {
		const started = await start("regular");
		const { harness, tui, list } = started;
		await visitTop(started);
		// Before anything else is sent.
		expect(list.isFollowingEnd).toBe(true);

		send(tui, "/settings");
		await waitForScreen(tui, "Type to search");
		tui.terminal.sendInput("TUImode");
		await waitForScreen(tui, "› TUI mode");
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, "Settings › TUI Mode");
		tui.terminal.sendInput("\x1b[B");
		tui.terminal.sendInput(ENTER);
		await vi.waitFor(() => expect(access(tui).renderer.mode).toBe("fullscreen"));
		tui.terminal.sendInput(ESC);
		expect(await waitForScreen(tui, LAST_ANSWER)).not.toContain("Type to search");

		await harness.startup.session.sessionWriter.appendMessage(fauxAssistantMessage("output nobody asked for"));
		await waitForScreen(tui, "output nobody asked for");
		expect(list.isFollowingEnd).toBe(true);
	});

	it("has what is sent next in regular mode written once, and no line of the scrollback again", async () => {
		const started = await start("regular");
		const { harness, tui } = started;
		const write = vi.spyOn(tui.terminal, "write");
		await visitTop(started);
		harness.faux.setResponses([fauxAssistantMessage("the answer")]);

		send(tui, "tell me more");
		await waitForScreen(tui, "the answer");
		await tui.store.client.waitForIdle(10_000);
		send(tui, "/session");
		await waitForScreen(tui, "Session Info");

		const texts = [
			...Array.from({ length: EXCHANGES }, (_, index) => ` answer ${index + 1}.`),
			"tell me more",
			"the answer",
			"Session Info",
		];
		const written = tui.terminal.getScrollBuffer().join("\n");
		expect(texts.map((text) => [text, written.split(text).length - 1])).toEqual(texts.map((text) => [text, 1]));
		expect(write.mock.calls.filter(([data]) => data.includes(CLEAR_SCROLLBACK))).toEqual([]);
	});
});
