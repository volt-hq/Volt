/**
 * What the host opening the TUI's conversation asks before it is open (its
 * project trust prompt, a `project_trust` hook's dialog; P7-8b) shows in the
 * running TUI, even while a move holds rendering, and where the user may be
 * typing: keys typed as a choice appears do not answer it. A confirmation
 * lists "No" first, letters do not move the selection, and nothing but
 * cancelling counts for its first moment. Each question is answered as the
 * startup terminal answers it (test/startup-terminal.test.ts).
 */

import { join } from "node:path";
import type { HostPromptRequest, HostResponse } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OPEN_QUESTION_TYPING_GUARD_MS } from "../../src/modes/interactive/interactive-mode.ts";
import { HOST_PROMPT_CASES } from "../utilities/host-prompt-cases.ts";
import {
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiModeFixture,
	waitForScreen,
} from "./tui-harness.ts";

const SETTINGS = { theme: "dark", quietStartup: true, lsp: { enabled: false }, compaction: { enabled: false } };
const ENTER = "\r";
const DOWN = "\x1b[B";
const ESCAPE = "\x1b";

/** Wait out the typing guard of the question `title` once it shows. */
async function shown(tui: TuiModeFixture, title: string): Promise<void> {
	await waitForScreen(tui, title);
	await new Promise((resolve) => setTimeout(resolve, OPEN_QUESTION_TYPING_GUARD_MS + 100));
}

describe("questions the host asks as it opens the TUI's conversation", () => {
	const harnesses: TuiHarness[] = [];

	afterEach(async () => {
		for (const harness of harnesses.splice(0)) await harness.cleanup();
		vi.restoreAllMocks();
	});

	it("shows them before the conversation, and keys typed as one appears do not answer it", async () => {
		const harness = await createTuiHarness({ globalSettings: SETTINGS });
		harnesses.push(harness);
		const questions: HostPromptRequest[] = [
			{ kind: "confirm", title: "Trust this project?", message: "/work/project" },
			{ kind: "confirm", title: "Really trust it?", message: "/work/project" },
			{ kind: "select", title: "Trust project folder?", options: ["Do not trust (this session only)", "Trust"] },
		];
		const answers: Array<HostResponse | undefined> = [];
		const open = harness.connector.open.bind(harness.connector);
		vi.spyOn(harness.connector, "open").mockImplementation(async (target, options) => {
			const ask = options?.askHostRequest;
			if (target.kind === "startup" && ask !== undefined) {
				for (const question of questions) answers.push(await ask(question, new AbortController().signal));
			}
			return open(target, options);
		});
		const tui = await harness.startMode({ columns: 100, rows: 30, connect: false });
		const connecting = tui.connect();

		// Typed as the confirmation appears: nothing answers it, and `j` never moves to "Yes".
		await waitForScreen(tui, "Trust this project?");
		const screen = tui.screen();
		expect(screen.indexOf("No")).toBeLessThan(screen.indexOf("Yes"));
		tui.terminal.sendInput("j");
		tui.terminal.sendInput(ENTER);
		await new Promise((resolve) => setTimeout(resolve, OPEN_QUESTION_TYPING_GUARD_MS + 100));
		expect(answers).toEqual([]);
		tui.terminal.sendInput("j");
		tui.terminal.sendInput(ENTER);
		await shown(tui, "Really trust it?");
		tui.terminal.sendInput(DOWN);
		tui.terminal.sendInput(ENTER);
		await shown(tui, "Trust project folder?");
		tui.terminal.sendInput(ENTER);
		await connecting;
		expect(answers).toEqual([
			{ confirmed: false },
			{ confirmed: true },
			{ value: "Do not trust (this session only)" },
		]);
	}, 30_000);

	it("answers each question as the startup terminal answers it", async () => {
		const harness = await createTuiHarness({ globalSettings: SETTINGS });
		harnesses.push(harness);
		const questions = new Map<string, AbortController>();
		const answers: Array<HostResponse | undefined> = [];
		const open = harness.connector.open.bind(harness.connector);
		vi.spyOn(harness.connector, "open").mockImplementation(async (target, options) => {
			const ask = options?.askHostRequest;
			if (target.kind === "startup" && ask !== undefined) {
				for (const prompt of HOST_PROMPT_CASES) {
					const question = new AbortController();
					questions.set(prompt.request.title, question);
					answers.push(await ask(prompt.request, question.signal));
				}
			}
			return open(target, options);
		});
		const tui = await harness.startMode({ columns: 100, rows: 30, connect: false });
		const connecting = tui.connect();

		for (const [index, prompt] of HOST_PROMPT_CASES.entries()) {
			await vi.waitFor(() => expect(questions.has(prompt.request.title)).toBe(true), { timeout: 5_000 });
			if (prompt.abort === true) {
				await waitForScreen(tui, prompt.request.title);
				questions.get(prompt.request.title)?.abort();
			} else if (prompt.keys.length > 0) {
				await shown(tui, prompt.request.title);
				for (const key of prompt.keys) tui.terminal.sendInput(key);
			}
			await vi.waitFor(() => expect(answers).toHaveLength(index + 1), { timeout: 5_000 });
		}
		await connecting;
		expect(answers).toEqual(HOST_PROMPT_CASES.map((prompt) => prompt.expected));
	}, 60_000);

	it("answers a live conversation's confirmation as the questions before it opens", async () => {
		const harness = await createTuiHarness({ globalSettings: SETTINGS });
		harnesses.push(harness);
		const tui = await harness.startMode({ columns: 100, rows: 30 });
		const liveState = harness.startup.liveState;

		const answered = liveState.request({ kind: "confirm", title: "Live confirm?", message: "Proceed" });
		const screen = await waitForScreen(tui, "Live confirm?");
		expect(screen.indexOf("No")).toBeLessThan(screen.indexOf("Yes"));
		tui.terminal.sendInput(DOWN);
		tui.terminal.sendInput(ENTER);
		expect(await answered).toMatchObject({ status: "answered", response: { confirmed: true } });

		const cancelled = liveState.request({ kind: "input", title: "Live input?" });
		await waitForScreen(tui, "Live input?");
		tui.terminal.sendInput("\x1b");
		expect(await cancelled).toMatchObject({ status: "answered", response: { cancelled: true } });
	}, 30_000);

	it("shows a question asked while the TUI moves to another conversation", async () => {
		const harness = await createTuiHarness({ globalSettings: SETTINGS });
		harnesses.push(harness);
		const tui = await harness.startMode({ columns: 100, rows: 30 });
		const answers: Array<HostResponse | undefined> = [];
		const open = harness.connector.open.bind(harness.connector);
		vi.spyOn(harness.connector, "open").mockImplementation(async (target, options) => {
			const ask = options?.askHostRequest;
			if (target.kind === "session" && ask !== undefined) {
				const question: HostPromptRequest = {
					kind: "select",
					title: "Trust project folder?",
					options: ["Do not trust (this session only)", "Trust"],
				};
				answers.push(await ask(question, new AbortController().signal));
			}
			return open(target, options);
		});

		const moving = tui.submit("/clear");
		// The move holds rendering until its conversation shows; the question shows meanwhile.
		await shown(tui, "Trust project folder?");
		tui.terminal.sendInput(DOWN);
		tui.terminal.sendInput(ENTER);
		await moving;
		await vi.waitFor(() => expect(tui.store.moving).toBeUndefined());
		expect(answers).toEqual([{ value: "Trust" }]);
	}, 30_000);

	it.each(
		["/resume", "/import"].flatMap((command) => [
			{ command, pressed: "Enter", keys: [ENTER], answer: "local" },
			{ command, pressed: "Down and Enter", keys: [DOWN, ENTER], answer: "shared" },
			{ command, pressed: "Escape", keys: [ESCAPE], answer: undefined },
		]),
	)(
		"shows the question about a sensitive folder during $command: $pressed answers $answer",
		async (row) => {
			const harness = await createTuiHarness({ globalSettings: SETTINGS });
			harnesses.push(harness);
			// Wide enough for the question to stay on one line.
			const tui = await harness.startMode({ columns: 120, rows: 30 });
			const question =
				"Register /home as a Volt workspace? Paired devices with access to all workspaces could read files there";
			const local = "→ No, register it for this computer only";
			const shared = "Yes, register it for paired devices too";
			const answers: Array<{ target: string; answer: string | undefined }> = [];
			const opening = Promise.withResolvers<void>();
			const open = harness.connector.open.bind(harness.connector);
			// Asks as the daemon connector does, then takes as long to open the target as the test wants.
			vi.spyOn(harness.connector, "open").mockImplementation(async (target, options) => {
				const ask = options?.askWorkspaceRegistration;
				if (target.kind === "session" && ask !== undefined) {
					answers.push({ target: target.sessionId, answer: await ask("/home") });
					await opening.promise;
				}
				return open(target, options);
			});

			let moving: Promise<unknown>;
			if (row.command === "/resume") {
				moving = tui.resume(await harness.storeSession());
			} else {
				const snapshot = join(harness.tempDir, "snapshot.jsonl");
				await tui.store.client.intent("export_jsonl", { outputPath: snapshot });
				moving = tui.submit(`/import "${snapshot}"`);
				await waitForScreen(tui, "Import session");
				tui.terminal.sendInput(ENTER);
			}

			// The question shows before any key, with the safe answer first and selected.
			const asked = await waitForScreen(tui, question, local, shared);
			expect(asked.indexOf(local)).toBeLessThan(asked.indexOf(shared));
			expect(answers).toEqual([]);
			for (const key of row.keys) tui.terminal.sendInput(key);
			await vi.waitFor(() => expect(answers).toHaveLength(1));
			expect(answers[0]?.answer).toBe(row.answer);

			// Answered: rendering waits for the conversation again, so what the editor takes is not drawn yet.
			tui.terminal.sendInput("typed meanwhile");
			const { editor } = tui.mode as unknown as { editor: { getText(): string } };
			await vi.waitFor(() => expect(editor.getText()).toBe("typed meanwhile"));
			expect(await renderedScreen(tui)).not.toContain("typed meanwhile");
			opening.resolve();
			await moving;
			// `/import` empties the editor once it is done.
			await waitForScreen(
				tui,
				...(row.command === "/resume" ? ["Resumed session", "typed meanwhile"] : ["Session imported from:"]),
			);
			expect(tui.store.conversation).toBe(answers[0]?.target);
			expect(tui.store.conversation).not.toBe(harness.startup.id);
		},
		30_000,
	);
});
