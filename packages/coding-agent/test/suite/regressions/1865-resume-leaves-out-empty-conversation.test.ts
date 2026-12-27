/**
 * `/resume` leaves out the conversation the TUI is in while it has no messages
 * (#1865): under Current Folder and All the first row is a conversation the
 * user can go back to, and a folder without one says so.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import {
	createTuiHarness,
	type TuiHarness,
	type TuiHarnessOptions,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
};
const ENTER = "\r";
const TAB = "\t";

/** What the header shows once the list of a scope is loaded. */
const CURRENT_FOLDER = "◉ Current Folder";
const ALL = "◉ All";
const NO_SESSIONS = "  No sessions in current folder. Press Tab to view all.";

let harness: TuiHarness | undefined;
afterEach(async () => {
	await harness?.cleanup();
	harness = undefined;
});

/** Store a conversation of `cwd` with one message, sent on that day of January 2026; resolves its id. */
async function store(cwd: string, content: string, day: number): Promise<string> {
	const manager = await SessionManager.create(cwd, harness!.sessionDir);
	await manager.logWriter.appendMessage({ role: "user", content, timestamp: Date.UTC(2026, 0, day) });
	await manager.closePersistence();
	return manager.getSessionId();
}

/** Store a conversation of another folder, older than the ones of this folder. */
async function storeElsewhere(): Promise<void> {
	const elsewhere = join(harness!.startup.cwd, "elsewhere");
	mkdirSync(elsewhere);
	await store(elsewhere, "elsewhere", 1);
}

async function start(options: TuiHarnessOptions = {}): Promise<TuiHarness> {
	harness = await createTuiHarness({ globalSettings: SETTINGS, ...options });
	return harness;
}

function submit(tui: TuiModeFixture, text: string): void {
	tui.terminal.sendInput(text);
	tui.terminal.sendInput(ENTER);
}

/** The rows of the picker's list once `scope` is loaded: those between its search row and its lower border. */
async function listRows(tui: TuiModeFixture, scope: string): Promise<string[]> {
	const rows = (await waitForScreen(tui, "Resume Session (", scope)).split("\n").map((row) => row.trimEnd());
	const header = rows.findIndex((row) => row.includes("Resume Session ("));
	const search = rows.findIndex((row, index) => index > header && row.startsWith(">"));
	const border = rows.findIndex((row, index) => index > search && /^─+$/.test(row));
	expect(search).toBeGreaterThan(header);
	expect(border).toBeGreaterThan(search);
	return rows.slice(search + 1, border).filter((row) => row !== "");
}

/** The cursor and the title of each row the list shows once `scope` is loaded. */
async function listed(tui: TuiModeFixture, scope: string): Promise<string[]> {
	return (await listRows(tui, scope)).map((row) => /^([› ] .+?) {2,}/.exec(row)?.[1] ?? row);
}

/** What leaves the open conversation without a message. */
const EMPTY = [
	{ open: "untouched", prepare: async () => {} },
	{
		open: "named",
		prepare: async (tui: TuiModeFixture) => {
			submit(tui, "/name Empty one");
			await vi.waitFor(() => expect(tui.store.state.name).toBe("Empty one"));
		},
	},
	{
		// The store lists a conversation in Plan mode, under All too.
		open: "in Plan mode",
		prepare: async (tui: TuiModeFixture) => {
			submit(tui, "/plan");
			await vi.waitFor(() => expect(tui.store.state.planning?.mode).toBe("plan"));
		},
	},
];

describe.each(["regular", "fullscreen"] as const)("/resume from a conversation without messages (%s)", (tuiMode) => {
	it.each(EMPTY)("lists only the stored conversations while the open one is $open", async ({ prepare }) => {
		const { startup, startMode } = await start();
		await storeElsewhere();
		await store(startup.cwd, "older", 2);
		const newest = await store(startup.cwd, "newest", 3);
		const tui = await startMode({ tuiMode });
		await prepare(tui);

		submit(tui, "/resume");
		expect(await listed(tui, CURRENT_FOLDER)).toEqual(["› newest", "  older"]);
		tui.terminal.sendInput(TAB);
		expect(await listed(tui, ALL)).toEqual(["› newest", "  older", "  elsewhere"]);

		tui.terminal.sendInput(TAB);
		await waitForScreen(tui, CURRENT_FOLDER);
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, "Resumed session");
		expect(tui.store.conversation).toBe(newest);
	});

	it("says that the folder has no conversations when none is stored", async () => {
		const { startMode } = await start();
		await storeElsewhere();
		const tui = await startMode({ tuiMode });

		submit(tui, "/resume");
		expect(await listRows(tui, CURRENT_FOLDER)).toEqual([NO_SESSIONS]);
		tui.terminal.sendInput(TAB);
		expect(await listed(tui, ALL)).toEqual(["› elsewhere"]);
	});
});

it.each([
	{ sent: "a message", role: "assistant", title: "a message" },
	// A command counts as a message, and gives the row no title.
	{ sent: "!echo hi", role: "bashExecution", title: "(no messages)" },
])("lists the open conversation in /resume after $sent", async ({ sent, role, title }) => {
	const { startup, startMode } = await start({ responses: ["a reply"] });
	await store(startup.cwd, "stored", 2);
	const tui = await startMode();
	submit(tui, sent);
	await vi.waitFor(() =>
		expect(
			tui.store.transcript().map((entry) => (entry.type === "message" ? entry.payload?.message.role : entry.type)),
		).toContain(role),
	);

	submit(tui, "/resume");
	expect(await listed(tui, CURRENT_FOLDER)).toEqual([`› ${title}`, "  stored"]);
	tui.terminal.sendInput(TAB);
	expect(await listed(tui, ALL)).toEqual([`› ${title}`, "  stored"]);
});
