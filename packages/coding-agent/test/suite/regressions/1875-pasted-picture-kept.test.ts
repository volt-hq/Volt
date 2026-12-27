/**
 * Issue #1875: the file of a pasted picture was deleted as soon as its message
 * was sent or queued, though the message's text can come back: taken back from
 * the queue with Alt+Up or Escape, or recalled with Up. Sent again, it went out
 * without its picture, and nothing said so. A pasted file now stays until the
 * terminal that pasted it closes, and a message taken back whose picture this
 * terminal has no file for says that the picture is missing.
 */

import { existsSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	type AssistantMessage,
	type FauxResponseFactory,
	fauxAssistantMessage,
	type ImageContent,
	type Message,
} from "@hansjm10/volt-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CustomEditor } from "../../../src/modes/interactive/components/custom-editor.ts";
import * as attachments from "../../../src/modes/interactive/prompt-image-attachments.ts";
import * as clipboardImage from "../../../src/utils/clipboard-image.ts";
import {
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiHarnessOptions,
	type TuiModeFixture,
} from "../tui-harness.ts";

const ENTER = "\r";
const ESC = "\x1b";
const ALT_ENTER = "\x1b\r";
const ALT_UP = "\x1b[1;3A";
const UP = "\x1b[A";
const CTRL_C = "\x03";
const CTRL_D = "\x04";
const CTRL_P = "\x10";
const PASTE_IMAGE = process.platform === "win32" ? "\x1bv" : "\x16";

/** A 1x1 PNG image, small enough to be sent as it is. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const PASTED: ImageContent = { type: "image", mimeType: "image/png", data: PNG };
/** Pictures of another client, which this terminal has no file for. */
const FOREIGN: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
const FOREIGN_TOO: ImageContent = { type: "image", mimeType: "image/png", data: "cGhvdG8=" };

const ATTACHED = "[attached image.png as image]";
const MISSING = "could not be restored";
const ONE_MISSING = "Warning: 1 image could not be restored.";
const TWO_MISSING = "Warning: 2 images could not be restored.";

/** Attaching resizes a picture in a fresh worker thread, which can take over a second on a loaded machine. */
const WAIT = { timeout: 10_000 };

const harnesses: TuiHarness[] = [];

beforeEach(() => {
	vi.spyOn(clipboardImage, "readClipboardImage").mockImplementation(async () => ({
		bytes: Buffer.from(PNG, "base64"),
		mimeType: "image/png",
	}));
});

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.restoreAllMocks();
});

async function start(options: TuiHarnessOptions & { tuiMode?: "regular" | "fullscreen" } = {}) {
	const { tuiMode, ...harnessOptions } = options;
	const harness = await createTuiHarness({
		globalSettings: {
			theme: "dark",
			quietStartup: true,
			lsp: { enabled: false },
			compaction: { enabled: false },
			retry: { enabled: false },
		},
		...harnessOptions,
	});
	harnesses.push(harness);
	const reads = vi.spyOn(attachments, "collectPromptImageAttachments");
	const tui = await harness.startMode({ tuiMode: tuiMode ?? "regular", columns: 100, rows: 50 });
	const { editor } = tui.mode as unknown as { editor: CustomEditor };
	return {
		harness,
		tui,
		editor,
		/** Type `text` and paste the clipboard's picture after it; the path of the pasted file. */
		async paste(text: string): Promise<string> {
			tui.terminal.sendInput(text);
			tui.terminal.sendInput(PASTE_IMAGE);
			await vi.waitFor(() => expect(editor.getText()).toContain("volt-clipboard-"), WAIT);
			const pasted = editor.getText().slice(text.length);
			expect(basename(pasted)).toBe("image.png");
			expect(existsSync(pasted)).toBe(true);
			return pasted;
		},
		/** The user messages the session stored. */
		stored: () =>
			harness.startup.session.sessionManager
				.getEntries()
				.flatMap((entry) =>
					entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
				),
		/** The screen once the terminal has read every picture it began to read, and has said what it found. */
		async settledScreen(): Promise<string> {
			await Promise.all(reads.mock.results.map((read) => read.value));
			return renderedScreen(tui);
		},
	};
}

type Started = Awaited<ReturnType<typeof start>>;

const times = (screen: string, text: string): number => screen.split(text).length - 1;

const withPicture = (text: string): Message["content"] => [{ type: "text", text }, PASTED];

/** Have the model answer the first prompt only once it is released, or its request aborted, and any later one at once. */
async function runTurn({ harness, tui }: Started): Promise<{ release(): void }> {
	const asked = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const held: FauxResponseFactory = (_context, options) =>
		new Promise<AssistantMessage>((resolve, reject) => {
			asked.resolve();
			options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			void released.promise.then(() => resolve(fauxAssistantMessage("The work is done")));
		});
	harness.faux.setResponses([held, fauxAssistantMessage("I looked at it")]);
	submit(tui, "Work on it");
	await asked.promise;
	return { release: () => released.resolve() };
}

async function untilShown(tui: TuiModeFixture, ...texts: string[]): Promise<void> {
	await vi.waitFor(async () => {
		const screen = await renderedScreen(tui);
		for (const text of texts) expect(screen).toContain(text);
	}, WAIT);
}

function submit(tui: TuiModeFixture, text: string): void {
	tui.terminal.sendInput(text);
	tui.terminal.sendInput(ENTER);
}

describe("regression #1875: a pasted picture lasts as long as the terminal", { timeout: 60_000 }, () => {
	describe.each(["regular", "fullscreen"] as const)("A: a queued message is sent again with it (%s)", (tuiMode) => {
		it.each([
			{ queued: "Enter", queueKey: ENTER, label: "Steering:", takenBackWith: "Alt+Up", takeBackKey: ALT_UP },
			{ queued: "Enter", queueKey: ENTER, label: "Steering:", takenBackWith: "Escape", takeBackKey: ESC },
			{
				queued: "Alt+Enter",
				queueKey: ALT_ENTER,
				label: "Follow-up:",
				takenBackWith: "Alt+Up",
				takeBackKey: ALT_UP,
			},
			{ queued: "Alt+Enter", queueKey: ALT_ENTER, label: "Follow-up:", takenBackWith: "Escape", takeBackKey: ESC },
		])("queued with $queued, taken back with $takenBackWith", async ({ queueKey, label, takeBackKey }) => {
			const started = await start({ tuiMode });
			const { tui, editor, paste, stored, settledScreen } = started;
			const { client } = tui.store;
			const turn = await runTurn(started);
			const pasted = await paste("compare with ");
			const text = `compare with ${pasted}`;
			tui.terminal.sendInput(queueKey);
			await untilShown(tui, label, ATTACHED);
			expect(editor.getText()).toBe("");

			tui.terminal.sendInput(takeBackKey);
			await vi.waitFor(() => expect(editor.getText()).toBe(text), WAIT);
			expect(existsSync(pasted)).toBe(true);
			if (takeBackKey === ESC) await client.waitForIdle(10_000);
			await vi.waitFor(async () => expect(await renderedScreen(tui)).not.toContain(label), WAIT);
			const takenBack = await settledScreen();
			expect(takenBack).not.toContain(MISSING);

			tui.terminal.sendInput(ENTER);
			await vi.waitFor(
				async () => expect(times(await renderedScreen(tui), ATTACHED)).toBe(times(takenBack, ATTACHED) + 1),
				WAIT,
			);
			if (takeBackKey === ALT_UP) await untilShown(tui, "Steering:");
			turn.release();
			await untilShown(tui, "I looked at it");
			await client.waitForIdle(10_000);
			expect(stored()).toEqual([[{ type: "text", text: "Work on it" }], withPicture(text)]);
			expect(await settledScreen()).not.toContain(MISSING);
		});
	});

	it("B: a sent message the Up key recalls is sent again with it", async () => {
		const { harness, tui, editor, paste, stored } = await start();
		harness.faux.setResponses([fauxAssistantMessage("I see it"), fauxAssistantMessage("I see it again")]);
		const text = `what is in ${await paste("what is in ")}`;
		tui.terminal.sendInput(ENTER);
		await untilShown(tui, "I see it");
		await tui.store.client.waitForIdle(10_000);
		expect(stored()).toEqual([withPicture(text)]);

		tui.terminal.sendInput(UP);
		expect(editor.getText()).toBe(text);
		tui.terminal.sendInput(ENTER);
		await untilShown(tui, "I see it again");
		await tui.store.client.waitForIdle(10_000);
		expect(stored()).toEqual([withPicture(text), withPicture(text)]);
	});

	describe("C: a message taken back says which pictures this terminal has no file for", () => {
		it.each([
			["Alt+Up", ALT_UP],
			["Escape", ESC],
		])("one of another client, beside a pasted one (%s)", async (_name, takeBackKey) => {
			const started = await start();
			const { harness, tui, editor, paste, settledScreen } = started;
			await runTurn(started);
			const pasted = await paste("compare with ");
			tui.terminal.sendInput(ENTER);
			await untilShown(tui, "Steering: compare with");
			const phone = await harness.connect();
			await phone.prompt("look at this", { images: [FOREIGN], streamingBehavior: "steer" });
			await untilShown(tui, "Steering: look at this");

			tui.terminal.sendInput(takeBackKey);
			await untilShown(tui, ONE_MISSING);
			expect(editor.getText()).toBe(`compare with ${pasted}\n\nlook at this`);
			expect(times(await settledScreen(), MISSING)).toBe(1);
		});

		it("two of another client, in one line for all messages", async () => {
			const started = await start();
			const { harness, tui, editor, settledScreen } = started;
			await runTurn(started);
			const phone = await harness.connect();
			await phone.prompt("look at this", { images: [FOREIGN], streamingBehavior: "steer" });
			await phone.prompt("and at this", { images: [FOREIGN_TOO], streamingBehavior: "steer" });
			await untilShown(tui, "Steering: look at this", "Steering: and at this");

			tui.terminal.sendInput(ALT_UP);
			await untilShown(tui, TWO_MISSING);
			expect(editor.getText()).toBe("look at this\n\nand at this");
			expect(times(await settledScreen(), MISSING)).toBe(1);
		});

		it("one whose text names a picture of this machine", async () => {
			const started = await start();
			const { harness, tui, editor } = started;
			const logo = join(harness.tempDir, "logo.png");
			writeFileSync(logo, Buffer.from(PNG, "base64"));
			await runTurn(started);
			const phone = await harness.connect();
			await phone.prompt(`make ${logo} look like this`, { images: [FOREIGN], streamingBehavior: "steer" });
			await untilShown(tui, "Steering: make");

			tui.terminal.sendInput(ALT_UP);
			await untilShown(tui, ONE_MISSING);
			expect(editor.getText()).toBe(`make ${logo} look like this`);
		});
	});

	it("D: a pasted picture taken back under a model that takes no images is not called missing", async () => {
		const started = await start({
			models: [
				{ id: "faux-1", input: ["text", "image"] },
				{ id: "faux-2", input: ["text"] },
			],
		});
		const { tui, editor, paste, settledScreen } = started;
		await runTurn(started);
		const pasted = await paste("compare with ");
		tui.terminal.sendInput(ENTER);
		await untilShown(tui, "Steering:");
		tui.terminal.sendInput(CTRL_P);
		await untilShown(tui, "Switched to faux-2");

		tui.terminal.sendInput(ALT_UP);
		await untilShown(tui, "Restored 1 queued message to editor");
		expect(editor.getText()).toBe(`compare with ${pasted}`);
		expect(await settledScreen()).not.toContain(MISSING);
	});

	it("E: the pasted files go when Volt quits, and no picture named by its own path does", async () => {
		const { harness, tui, editor, paste, stored } = await start();
		harness.faux.setResponses([fauxAssistantMessage("I see it"), fauxAssistantMessage("I see yours")]);
		const own = join(harness.tempDir, "own.png");
		writeFileSync(own, Buffer.from(PNG, "base64"));
		const sent = await paste("what is in ");
		tui.terminal.sendInput(ENTER);
		await untilShown(tui, "I see it");
		await tui.store.client.waitForIdle(10_000);
		submit(tui, `what is in ${own}`);
		await untilShown(tui, "I see yours");
		await tui.store.client.waitForIdle(10_000);
		expect(stored()).toEqual([withPicture(`what is in ${sent}`), withPicture(`what is in ${own}`)]);
		const cleared = await paste("and ");
		tui.terminal.sendInput(CTRL_C);
		expect(editor.getText()).toBe("");
		expect([sent, cleared].map(existsSync)).toEqual([true, true]);

		const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		tui.terminal.sendInput(CTRL_D);
		await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), WAIT);
		expect([dirname(sent), dirname(cleared)].map(existsSync)).toEqual([false, false]);
		expect(existsSync(own)).toBe(true);
	});
});
