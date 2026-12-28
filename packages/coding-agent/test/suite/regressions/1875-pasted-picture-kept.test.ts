/**
 * Issue #1875: the file of a pasted picture was deleted as soon as its message
 * was sent or queued, though the message's text can come back: taken back from
 * the queue with Alt+Up or Escape, or recalled with Up. Sent again, it went out
 * without its picture, and nothing said so. A pasted file now stays until the
 * terminal that pasted it closes, and a message taken back whose picture this
 * terminal has no file for says that the picture is missing.
 * Issue #1896: the paste key inserts no spaces. A picture touching text or
 * another picture must go out on the first send and after withdrawal.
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
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CustomEditor } from "../../../src/modes/interactive/components/custom-editor.ts";
import type { DraftImageStore } from "../../../src/modes/interactive/draft-image-attachments.ts";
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
const SECOND_PASTED: ImageContent = {
	...PASTED,
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==",
};
const GIF: ImageContent = {
	type: "image",
	mimeType: "image/gif",
	data: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
};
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
	const clipboard = vi.spyOn(clipboardImage, "readClipboardImage").mockResolvedValue(null);
	const reads = vi.spyOn(attachments, "collectPromptImageAttachments");
	const tui = await harness.startMode({ tuiMode: tuiMode ?? "regular", columns: 100, rows: 50 });
	const { editor, draftImages } = tui.mode as unknown as {
		editor: CustomEditor;
		draftImages: DraftImageStore;
	};
	const pastedFile = (marker: string): string => {
		const filePath = draftImages.snapshotForText(marker).get(marker)?.filePath;
		if (!filePath) throw new Error(`Missing draft file path for ${marker}`);
		return filePath;
	};
	return {
		harness,
		tui,
		editor,
		pastedFile,
		/** Type `text` and paste the clipboard's picture after it; the inline marker inserted for the pasted file. */
		async paste(text: string, image = PASTED): Promise<string> {
			if (text) tui.terminal.sendInput(text);
			const start = editor.getText().length;
			clipboard.mockResolvedValueOnce({ bytes: Buffer.from(image.data, "base64"), mimeType: image.mimeType });
			tui.terminal.sendInput(PASTE_IMAGE);
			await vi.waitFor(() => expect(editor.getText().slice(start)).toMatch(/^\[Image #\d+\]$/), WAIT);
			const marker = editor.getText().slice(start);
			const filePath = pastedFile(marker);
			expect(basename(filePath)).toBe("image.png");
			expect(existsSync(filePath)).toBe(true);
			return marker;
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

const withPicture = (text: string, ...others: ImageContent[]): Message["content"] => [
	{ type: "text", text },
	PASTED,
	...others,
];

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

describe.each(["regular", "fullscreen"] as const)(
	"regression #1896: pasted pictures (%s)",
	{ timeout: 60_000 },
	(tuiMode) => {
		it.each([
			["before", ""],
			["", "after"],
			["before", "after"],
			["see:", ","],
			["(", ")"],
			["`", "`"],
		])("attaches %s<picture>%s without changing the text", async (before, after) => {
			const { harness, tui, editor, paste, stored } = await start({ tuiMode });
			harness.faux.setResponses([fauxAssistantMessage("I see it")]);
			const pasted = await paste(before);
			if (after) tui.terminal.sendInput(after);
			const text = `${before}${pasted}${after}`;
			expect(editor.getText()).toBe(text);
			tui.terminal.sendInput(ENTER);
			await untilShown(tui, "I see it");
			await tui.store.client.waitForIdle(10_000);
			expect(stored()).toEqual([withPicture(text)]);
		});

		it("sends adjacent pastes and an ordinary picture once each in prompt order", async () => {
			const { harness, tui, editor, paste, stored } = await start({ tuiMode });
			harness.faux.setResponses([fauxAssistantMessage("I see them")]);
			const file = join(harness.tempDir, "own picture.gif");
			writeFileSync(file, Buffer.from(GIF.data, "base64"));
			const before = `compare @"${file}" with (`;
			const first = await paste(before);
			const second = await paste("", SECOND_PASTED);
			const after = `) and "${first}"`;
			tui.terminal.sendInput(after);
			const text = `${before}${first}${second}${after}`;
			expect(editor.getText()).toBe(text);
			tui.terminal.sendInput(ENTER);
			await untilShown(tui, "I see them");
			await tui.store.client.waitForIdle(10_000);
			expect(stored()).toEqual([[{ type: "text", text }, GIF, PASTED, SECOND_PASTED]]);
		});

		it("attaches a sibling of the pasted picture only when explicitly named", async () => {
			const { harness, tui, paste, pastedFile, stored } = await start({ tuiMode });
			harness.faux.setResponses([fauxAssistantMessage("I see the PNG"), fauxAssistantMessage("I see the GIF")]);
			const pasted = await paste("compare (");
			const sibling = join(dirname(pastedFile(pasted)), "image.gif");
			writeFileSync(sibling, Buffer.from(GIF.data, "base64"));
			const after = `) with ${sibling}.json`;
			submit(tui, after);
			await untilShown(tui, "I see the PNG");
			await tui.store.client.waitForIdle(10_000);
			const first = withPicture(`compare (${pasted}${after}`);
			expect(stored()).toEqual([first]);

			const explicit = `now show "${sibling}"`;
			submit(tui, explicit);
			await untilShown(tui, "I see the GIF");
			await tui.store.client.waitForIdle(10_000);
			expect(stored()).toEqual([first, [{ type: "text", text: explicit }, GIF]]);
		});
	},
);

describe("regression #1875: a pasted picture lasts as long as the terminal", { timeout: 60_000 }, () => {
	describe.each([
		{ tuiMode: "regular", adjacent: false },
		{ tuiMode: "fullscreen", adjacent: false },
		{ tuiMode: "regular", adjacent: true },
		{ tuiMode: "fullscreen", adjacent: true },
	] as const)("A: resending a queued message ($tuiMode, adjacent paste: $adjacent)", ({ tuiMode, adjacent }) => {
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
			const { tui, editor, paste, pastedFile, stored, settledScreen } = started;
			const { client } = tui.store;
			const turn = await runTurn(started);
			const pasted = await paste("compare with ");
			const second = adjacent ? await paste("", SECOND_PASTED) : "";
			const text = `compare with ${pasted}${second}`;
			const attached = adjacent ? "[attached image.png, image.png as images]" : ATTACHED;
			tui.terminal.sendInput(queueKey);
			await untilShown(tui, label);
			expect(tui.store.state.queue).toMatchObject([
				{ state: "accepted", message: text, imageCount: adjacent ? 2 : 1 },
			]);
			expect(await renderedScreen(tui)).toContain(attached);
			expect(editor.getText()).toBe("");

			tui.terminal.sendInput(takeBackKey);
			await vi.waitFor(() => expect(editor.getText()).toBe(text), WAIT);
			expect(existsSync(pastedFile(pasted))).toBe(true);
			if (adjacent) expect(existsSync(pastedFile(second))).toBe(true);
			if (takeBackKey === ESC) await client.waitForIdle(10_000);
			await vi.waitFor(async () => expect(await renderedScreen(tui)).not.toContain(label), WAIT);
			const takenBack = await settledScreen();
			expect(takenBack).not.toContain(MISSING);

			tui.terminal.sendInput(ENTER);
			await vi.waitFor(
				async () => expect(times(await renderedScreen(tui), attached)).toBe(times(takenBack, attached) + 1),
				WAIT,
			);
			if (takeBackKey === ALT_UP) await untilShown(tui, "Steering:");
			turn.release();
			await untilShown(tui, "I looked at it");
			await client.waitForIdle(10_000);
			const sent = adjacent ? withPicture(text, SECOND_PASTED) : withPicture(text);
			expect(stored()).toEqual([[{ type: "text", text: "Work on it" }], sent]);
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
		const { harness, tui, editor, paste, pastedFile, stored } = await start();
		harness.faux.setResponses([fauxAssistantMessage("I see it"), fauxAssistantMessage("I see yours")]);
		const own = join(harness.tempDir, "own.png");
		writeFileSync(own, Buffer.from(PNG, "base64"));
		const sent = await paste("what is in ");
		const sentPath = pastedFile(sent);
		tui.terminal.sendInput(ENTER);
		await untilShown(tui, "I see it");
		await tui.store.client.waitForIdle(10_000);
		submit(tui, `what is in ${own}`);
		await untilShown(tui, "I see yours");
		await tui.store.client.waitForIdle(10_000);
		expect(stored()).toEqual([withPicture(`what is in ${sent}`), withPicture(`what is in ${own}`)]);
		const cleared = await paste("and ");
		const clearedPath = pastedFile(cleared);
		tui.terminal.sendInput(CTRL_C);
		expect(editor.getText()).toBe("");
		expect([sentPath, clearedPath].map(existsSync)).toEqual([true, true]);

		const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		tui.terminal.sendInput(CTRL_D);
		await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), WAIT);
		expect([dirname(sentPath), dirname(clearedPath)].map(existsSync)).toEqual([false, false]);
		expect(existsSync(own)).toBe(true);
	});
});
