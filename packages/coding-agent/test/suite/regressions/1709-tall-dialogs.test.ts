/**
 * Dialogs taller than the terminal (#1709): in fullscreen mode a question with
 * a long text opens at its end, with its answers, and its text scrolls; the
 * lists of `/fork`, `/model`, `/scoped-models`, `/login`, `/logout`, and
 * `/resume` give up entries until the whole dialog fits the terminal.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HostRequest } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import {
	choose,
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiHarnessOptions,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

const MODES = ["regular", "fullscreen"] as const;
type Mode = (typeof MODES)[number];

const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
};
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const WHEEL_UP = "\x1b[<64;10;10M";
const ESCAPE = "\x1b";

/** How the screen says that text is hidden above. */
const HIDDEN_ABOVE = /↑ \d+ more/;
const MODEL_HINT = "Only showing models from configured providers";

/** `name 01`, `name 02`, and so on: no text is part of another. */
function numbered(name: string, count: number): string[] {
	return Array.from({ length: count }, (_, index) => `${name} ${String(index + 1).padStart(2, "0")}`);
}

const MODELS = numbered("model", 20).map((name) => ({ id: name.replace(" ", "-"), reasoning: false }));

const harnesses: TuiHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
});

interface Size {
	readonly columns: number;
	readonly rows: number;
}

async function start(
	tuiMode: Mode,
	size: Size,
	options: TuiHarnessOptions & { prepare?: (harness: TuiHarness) => Promise<void> | void } = {},
): Promise<{ harness: TuiHarness; tui: TuiModeFixture }> {
	const { prepare, ...harnessOptions } = options;
	const harness = await createTuiHarness({ globalSettings: SETTINGS, ...harnessOptions });
	harnesses.push(harness);
	await prepare?.(harness);
	return { harness, tui: await harness.startMode({ tuiMode, ...size }) };
}

const QUESTION_KINDS = ["select", "confirm", "dialog"] as const;

/** A question whose text has `lines` lines, its answers, and its key hint. */
function question(
	kind: (typeof QUESTION_KINDS)[number],
	lines: number,
): { request: HostRequest; answers: string[]; hint: string } {
	const text = numbered("line", lines).join("\n");
	const selectorHint = "↑↓ navigate  enter select  escape/ctrl+c cancel";
	switch (kind) {
		case "select":
			return {
				request: { kind, title: `Run it?\n${text}`, options: ["Allow", "Refuse"] },
				answers: ["Allow", "Refuse"],
				hint: selectorHint,
			};
		case "confirm":
			return { request: { kind, title: "Run it?", message: text }, answers: ["No", "Yes"], hint: selectorHint };
		case "dialog":
			return {
				request: {
					kind,
					title: "Run it?",
					body: [{ type: "text", text }],
					actions: [
						{ id: "allow", label: "Allow" },
						{ id: "refuse", label: "Refuse" },
					],
				},
				answers: ["[ Allow ]", "[ Refuse ]"],
				hint: "enter choose  escape/ctrl+c cancel",
			};
	}
}

/** Send `input` until the screen shows `text`. */
async function sendUntilShown(tui: TuiModeFixture, input: string, text: string): Promise<string> {
	for (let sent = 0; sent < 40; sent++) {
		tui.terminal.sendInput(input);
		const screen = await renderedScreen(tui);
		if (screen.includes(text)) return screen;
	}
	throw new Error(`The screen never showed ${text}:\n${tui.screen()}`);
}

describe("regression #1709: a long question in fullscreen mode", () => {
	it.each([
		{ columns: 80, rows: 24 },
		{ columns: 120, rows: 40 },
	])("opens with its answers and the key hint at $columns x $rows", async (size) => {
		const { harness, tui } = await start("fullscreen", size);
		for (const kind of QUESTION_KINDS) {
			for (const lines of [5, 20, 40, 60]) {
				const { request, answers, hint } = question(kind, lines);
				const answered = harness.startup.liveState.request(request);
				await waitForScreen(tui, `line ${String(lines).padStart(2, "0")}`, ...answers, hint);
				tui.terminal.sendInput(ESCAPE);
				expect(await answered).toMatchObject({ status: "answered", response: { cancelled: true } });
			}
		}
	});

	it.each(["select", "dialog"] as const)(
		"scrolls the text of a %s, says when text is hidden above, and returns to the answers with Up or Down",
		async (kind) => {
			const { harness, tui } = await start("fullscreen", { columns: 80, rows: 24 });
			const { request, answers, hint } = question(kind, 60);
			void harness.startup.liveState.request(request);
			expect(await waitForScreen(tui, "line 60", ...answers, hint)).toMatch(HIDDEN_ABOVE);

			const paged = await sendUntilShown(tui, PAGE_UP, "Run it?");
			expect(paged).toContain("line 01");
			expect(paged).not.toMatch(HIDDEN_ABOVE);
			expect(paged).not.toContain(hint);
			tui.terminal.sendInput(DOWN);
			expect(await waitForScreen(tui, ...answers, hint)).toMatch(HIDDEN_ABOVE);

			const wheeled = await sendUntilShown(tui, WHEEL_UP, "Run it?");
			expect(wheeled).toContain("line 01");
			tui.terminal.sendInput(UP);
			expect(await waitForScreen(tui, ...answers, hint)).toMatch(HIDDEN_ABOVE);
		},
	);

	it("shows a question that fits whole, without a hint about hidden text", async () => {
		const { harness, tui } = await start("fullscreen", { columns: 80, rows: 24 });
		const { request, answers, hint } = question("select", 5);
		void harness.startup.liveState.request(request);
		expect(await waitForScreen(tui, "Run it?", "line 01", "line 05", ...answers, hint)).not.toMatch(HIDDEN_ABOVE);
	});

	it("keeps the title and the selected option of a short question with many wrapped options on the screen", async () => {
		const { harness, tui } = await start("fullscreen", { columns: 80, rows: 24 });
		const options = numbered("option", 15);
		void harness.startup.liveState.request({
			kind: "select",
			title: "Review which commit?",
			options: options.map((option) => `${option} ${"wraps to a second row ".repeat(4).trim()}`),
		});
		await waitForScreen(tui, "Review which commit?", `→ ${options[0]}`, "↑↓ navigate");
		for (const option of options.slice(1)) {
			tui.terminal.sendInput(DOWN);
			await waitForScreen(tui, "Review which commit?", `→ ${option}`, "↑↓ navigate");
		}
	});
});

it("shows the end of a long question in regular mode, its start in the scrollback, and its first answer selected", async () => {
	const { harness, tui } = await start("regular", { columns: 80, rows: 24 });
	const { request, hint } = question("select", 40);
	void harness.startup.liveState.request(request);
	const screen = await waitForScreen(tui, "line 40", "→ Allow", "  Refuse", hint);
	expect(screen).not.toMatch(HIDDEN_ABOVE);
	expect(screen).not.toContain("line 01");
	expect(tui.terminal.getScrollBuffer().join("\n")).toContain("line 01");
});

it("selects the first answer of a long question in fullscreen mode", async () => {
	const { harness, tui } = await start("fullscreen", { columns: 80, rows: 24 });
	const { request } = question("select", 40);
	void harness.startup.liveState.request(request);
	await waitForScreen(tui, "→ Allow", "  Refuse");
});

const FORK_MESSAGES = numbered("message", 20);

/** Twenty user messages in the conversation the TUI shows. */
async function seedMessages(harness: TuiHarness): Promise<void> {
	for (const content of FORK_MESSAGES) {
		await harness.startup.session.sessionWriter.appendMessage({ role: "user", content, timestamp: Date.now() });
	}
}

/** Wait until `/fork` shows its title and message `index` selected, with its position below. */
async function forkSelection(tui: TuiModeFixture, index: number): Promise<string> {
	const selected = `› ${FORK_MESSAGES[index]}`;
	const screen = await waitForScreen(tui, "Fork from Message", selected, `Message ${index + 1} of 20`);
	const rows = screen.split("\n");
	expect(rows[rows.indexOf(selected) + 1]).toBe(`  Message ${index + 1} of 20`);
	return screen;
}

/** How many messages `/fork` shows. */
function forkEntries(screen: string): number {
	return screen.match(/Message \d+ of 20/g)?.length ?? 0;
}

/** How many entries the list on `screen` shows: the rows between a blank one and its position. */
function listedEntries(screen: string, position: string): number {
	const rows = screen.split("\n");
	const end = rows.findIndex((row) => row.trim() === position);
	expect(end).toBeGreaterThan(0);
	return end - 1 - rows.lastIndexOf("", end - 1);
}

/** The other lists: how each opens on twenty entries or more, and what its entries show, in order. */
const LISTS: ReadonlyArray<{
	command: string;
	pointer: string;
	most: number;
	options?: TuiHarnessOptions;
	prepare?: (harness: TuiHarness) => Promise<void> | void;
	open?: (tui: TuiModeFixture) => Promise<void>;
	entries: (tui: TuiModeFixture) => Promise<string[]> | string[];
}> = [
	{
		command: "/model",
		pointer: "→",
		most: 10,
		options: { models: MODELS },
		entries: () => MODELS.map((model) => `${model.id} [faux]`),
	},
	{
		command: "/scoped-models",
		pointer: "→",
		most: 8,
		options: { models: MODELS },
		entries: () => MODELS.map((model) => `${model.id} [faux]`),
	},
	{
		command: "/login",
		pointer: "→",
		most: 8,
		open: (tui) => choose(tui, "Use an API key"),
		entries: async (tui) => {
			const { providers } = await tui.store.client.query("auth.providers");
			return providers
				.filter((provider) => provider.apiKey || provider.id === "amazon-bedrock")
				.map((provider) => provider.name);
		},
	},
	{
		command: "/logout",
		pointer: "→",
		most: 8,
		prepare: (harness) => {
			for (const name of numbered("stored", 20)) {
				harness.startup.session.modelRegistry.authStorage.set(name, { type: "api_key", key: "test-key" });
			}
		},
		entries: () => numbered("stored", 20),
	},
	{
		command: "/resume",
		pointer: "›",
		most: 10,
		// A session is listed once it has a message; the conversation the TUI shows has none.
		prepare: async (harness) => {
			for (const [index, content] of numbered("session", 20).entries()) {
				const manager = await SessionManager.create(harness.startup.cwd, harness.sessionDir);
				await manager.logWriter.appendMessage({ role: "user", content, timestamp: Date.UTC(2026, 0, 1, 0, index) });
				await manager.closePersistence();
			}
		},
		entries: async (tui) => {
			const { sessions } = await tui.store.client.query("sessions");
			return sessions
				.filter((session) => !session.current)
				.sort((left, right) => Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt))
				.map((session) => session.sessionName ?? session.firstMessage);
		},
	},
];

/** Open `list` at `size`: the TUI, and the entries it lists. */
async function openList(
	list: (typeof LISTS)[number],
	mode: Mode,
	size: Size,
): Promise<{ tui: TuiModeFixture; entries: string[] }> {
	const { tui } = await start(mode, size, {
		...list.options,
		...(list.prepare === undefined ? {} : { prepare: list.prepare }),
	});
	const entries = await list.entries(tui);
	expect(entries.length).toBeGreaterThanOrEqual(20);
	void tui.submit(list.command);
	await list.open?.(tui);
	return { tui, entries };
}

describe.each(MODES)("regression #1709: lists in a small terminal (%s)", (mode) => {
	it.each([
		{ columns: 80, rows: 16 },
		{ columns: 80, rows: 24 },
		{ columns: 100, rows: 30 },
	])("keeps the title and the selected message of /fork on the screen at $columns x $rows", async (size) => {
		const { tui } = await start(mode, size, { prepare: seedMessages });
		void tui.submit("/fork");
		await forkSelection(tui, 19);
		for (let index = 18; index >= -1; index--) {
			tui.terminal.sendInput(UP);
			// Up from the oldest message goes back to the newest.
			await forkSelection(tui, (index + 20) % 20);
		}
	});

	it("keeps the search row and the selected row of /model on the screen at 80 x 16", async () => {
		const { tui } = await start(mode, { columns: 80, rows: 16 }, { models: MODELS });
		void tui.submit("/model");
		for (const [index, model] of MODELS.entries()) {
			if (index > 0) tui.terminal.sendInput(DOWN);
			const screen = await waitForScreen(tui, MODEL_HINT, `→ ${model.id} [faux]`, `(${index + 1}/20)`);
			expect(screen).toMatch(/^>/m);
		}
	});

	it("shows in /model at 80 x 16 why models.json cannot be read, with the search row and the selected model", async () => {
		const { harness, tui } = await start(mode, { columns: 80, rows: 16 }, { models: MODELS });
		const modelsPath = join(harness.tempDir, "models.json");
		const valid = JSON.stringify({
			providers: {
				local: {
					baseUrl: "http://local.test/v1",
					api: harness.faux.api,
					apiKey: "local-key",
					models: [{ id: "local-one" }],
				},
			},
		});
		writeFileSync(modelsPath, valid);
		expect((await tui.store.client.query("models")).models).toHaveLength(21);
		writeFileSync(modelsPath, valid.slice(0, -1));

		void tui.submit("/model");
		const screen = await waitForScreen(tui, "Failed to parse models.json", "→ model-01 [faux]", "(1/21)");
		expect(screen).toMatch(/^>/m);
		// The path wraps.
		const joined = screen
			.split("\n")
			.map((row) => row.trim())
			.join("");
		expect(joined).toContain(modelsPath);
	});

	it.each(LISTS)("keeps the selected row of $command on the screen at 80 x 16", async (list) => {
		const { tui, entries } = await openList(list, mode, { columns: 80, rows: 16 });
		for (const [index, entry] of entries.slice(0, 20).entries()) {
			if (index > 0) tui.terminal.sendInput(DOWN);
			await waitForScreen(tui, `${list.pointer} ${entry}`, `(${index + 1}/${entries.length})`);
		}
	});

	it("fits /fork to the terminal when its size changes, without a key press", async () => {
		const { tui } = await start(mode, { columns: 100, rows: 50 }, { prepare: seedMessages });
		void tui.submit("/fork");
		expect(forkEntries(await forkSelection(tui, 19))).toBe(10);
		tui.terminal.resize(80, 16);
		expect(forkEntries(await forkSelection(tui, 19))).toBeLessThan(10);
		tui.terminal.resize(100, 50);
		// The ten newest messages, the oldest of them at the top.
		expect(forkEntries(await waitForScreen(tui, "Fork from Message", "Message 11 of 20", "› message 20"))).toBe(10);
	});

	it.each(LISTS)("shows as many entries of $command as before where they fit", async (list) => {
		const { tui, entries } = await openList(list, mode, { columns: 100, rows: 50 });
		const position = `(1/${entries.length})`;
		const screen = await waitForScreen(tui, `${list.pointer} ${entries[0]}`, position);
		expect(listedEntries(screen, position)).toBe(list.most);
	});

	it.each([
		{ columns: 100, rows: 50, page: 10 },
		{ columns: 80, rows: 16, page: 4 },
	])("moves the selection of /resume by the $page entries it shows at $columns x $rows", async ({ page, ...size }) => {
		const resume = LISTS.find((list) => list.command === "/resume")!;
		const { tui, entries } = await openList(resume, mode, size);
		expect(listedEntries(await waitForScreen(tui, `› ${entries[0]}`, "(1/20)"), "(1/20)")).toBe(page);
		tui.terminal.sendInput(PAGE_DOWN);
		await waitForScreen(tui, `› ${entries[page]}`, `(${page + 1}/20)`);
		tui.terminal.sendInput(PAGE_UP);
		await waitForScreen(tui, `› ${entries[0]}`, "(1/20)");
	});
});
