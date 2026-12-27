/**
 * Regression #1842: the picker of `volt -r` does what `/resume` does. It
 * renames, refuses to delete a conversation of another folder, and fits a
 * short terminal.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeybindings } from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { selectSession } from "../../../src/cli/session-picker.ts";
import { ENV_AGENT_DIR } from "../../../src/config.ts";
import { CONVERSATION_STILL_OPEN, ConversationLock } from "../../../src/core/conversation-log/conversation-lock.ts";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import { findSessionInfoById, SessionManager, type SessionReference } from "../../../src/core/session-manager.ts";
import { initTheme } from "../../../src/core/theme/runtime.ts";
import { views } from "../../../src/modes/interactive/terminal-view.ts";

const ENTER = "\r";
const ESCAPE = "\x1b";
const TAB = "\t";
const DOWN = "\x1b[B";
const CTRL_D = "\x04";
const CTRL_R = "\x1b[114;5u";

const cleanups: Array<() => void> = [];
let root = "";
let sessionDir = "";
/** When the last stored session was written, in the picker's order: a later one is listed above it. */
let storedAt = 0;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "volt-1842-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	sessionDir = join(root, "sessions");
	storedAt = Date.now() - 60 * 60_000;
	vi.stubEnv(ENV_AGENT_DIR, join(root, "agent"));
	// No `trash` command is found: every copy of a deleted session stays among the snapshots.
	vi.stubEnv("PATH", folder("empty"));
	initTheme("dark");
	cleanups.push(() => setKeybindings(new KeybindingsManager()));
});

afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	vi.unstubAllEnvs();
});

function folder(name: string): string {
	const path = join(root, name);
	mkdirSync(path);
	return path;
}

/** Store a session of `cwd` that starts with `message`, and close it. */
async function storeSession(cwd: string, message: string, name?: string): Promise<SessionReference> {
	storedAt += 60_000;
	const manager = await SessionManager.create(cwd, sessionDir);
	await manager.logWriter.appendMessage({ role: "user", content: message, timestamp: storedAt });
	if (name !== undefined) await manager.logWriter.appendSessionInfo(name);
	const ref = manager.getSessionRef();
	if (!ref) throw new Error("The session is not stored");
	await manager.closePersistence();
	return ref;
}

async function storedName(ref: SessionReference): Promise<string | undefined> {
	return (await findSessionInfoById(ref.sessionDirectory, ref.sessionId))?.name;
}

async function isStored(ref: SessionReference): Promise<boolean> {
	return (await SessionManager.findForResume(ref.sessionDirectory, ref.sessionId)) !== undefined;
}

function snapshots(): string[] {
	const directory = join(sessionDir, "deleted-session-snapshots");
	return existsSync(directory) ? readdirSync(directory) : [];
}

/** The picker of `volt -r` started in `cwd`, in a terminal of 80 columns. */
function openPicker(cwd: string, rows = 24) {
	const terminal = new VirtualTerminal(80, rows);
	const view = {
		terminal,
		env: process.env,
		disconnected: new AbortController().signal,
		finished: Promise.resolve(),
		finish: () => {},
		foreground: async () => "not started" as const,
	};
	const picked = views.run(view, () =>
		selectSession(
			() => SessionManager.list(cwd, sessionDir),
			() => SessionManager.listAll(sessionDir),
			root,
			cwd,
		),
	);
	return {
		picked,
		press: (...keys: string[]) => {
			for (const key of keys) terminal.sendInput(key);
		},
		/** Wait for a screen with all `texts` on it and none of `gone`; its rows. */
		screen: async (texts: readonly string[], gone: readonly string[] = []): Promise<string[]> => {
			let shown: string[] = [];
			await vi.waitFor(
				async () => {
					shown = (await terminal.flushAndGetViewport()).map((row) => row.trimEnd());
					for (const text of texts) expect(shown.join("\n")).toContain(text);
					for (const text of gone) expect(shown.join("\n")).not.toContain(text);
				},
				{ timeout: 5_000 },
			);
			return shown;
		},
	};
}

describe("regression #1842: the picker of volt -r matches /resume", () => {
	it("renames a conversation, which opens under its new name and keeps it", async () => {
		const ref = await storeSession(root, "first question");
		const picker = openPicker(root);
		await picker.screen(["Resume Session", "› first question", "ctrl+r rename"]);

		picker.press(CTRL_R);
		await picker.screen(["Rename Session"], ["Resume Session"]);
		picker.press(..."draft");
		await picker.screen(["Rename Session", "draft"]);
		picker.press(ESCAPE);
		await picker.screen(["Resume Session", "› first question"], ["draft"]);
		expect(await storedName(ref)).toBeUndefined();

		picker.press(CTRL_R);
		await picker.screen(["Rename Session"], ["draft"]);
		picker.press(..."better name", ENTER);
		await picker.screen(["Resume Session", "› better name"], ["first question"]);
		picker.press(ENTER);
		const picked = await picker.picked;
		expect(picked).toEqual(ref);
		const opened = await SessionManager.open(picked!);
		expect(opened.getSessionName()).toBe("better name");
		await opened.closePersistence();

		const again = openPicker(root);
		await again.screen(["Resume Session", "› better name"]);
		again.press(ESCAPE);
		await expect(again.picked).resolves.toBeNull();
	});

	it("renames once when Enter is pressed again while the name is being saved", async () => {
		const ref = await storeSession(root, "first question");
		const picker = openPicker(root);
		await picker.screen(["Resume Session", "› first question"]);

		picker.press(CTRL_R);
		await picker.screen(["Rename Session"]);
		picker.press(..."better name", ENTER, ENTER);
		// Read from the first screen with the new name: a failure would leave it again after a while.
		const rows = await picker.screen(["Resume Session", "› better name"]);
		expect(rows.join("\n")).not.toContain("Failed to rename");
		expect(await storedName(ref)).toBe("better name");

		// The second Enter picked nothing: the picker still takes keys, and Escape ends it.
		picker.press(CTRL_R);
		await picker.screen(["Rename Session"]);
		picker.press(ESCAPE);
		await picker.screen(["Resume Session", "› better name"], ["Failed to rename"]);
		picker.press(ESCAPE);
		await expect(picker.picked).resolves.toBeNull();
	});

	it("deletes conversations of its folder in both scopes, and refuses one of another folder", async () => {
		const here = folder("here");
		const link = join(root, "link");
		symlinkSync(here, link, "junction");
		// Under All, a long folder leaves a conversation ten columns.
		const older = await storeSession(here, "near old");
		const newer = await storeSession(here, "near new");
		const elsewhere = await storeSession(folder("elsewhere"), "far away");
		// The folder is reached through a link: its conversations are still its own.
		const picker = openPicker(link);
		await picker.screen(["Resume Session", "› near new", "near old"]);

		picker.press(TAB);
		await picker.screen(["Resume Session (All)", "› far away", "near new", "near old"]);
		picker.press(CTRL_D);
		await picker.screen(["Only sessions of this folder can be deleted here", "› far away"], ["Delete session?"]);
		expect(await isStored(elsewhere)).toBe(true);
		expect(snapshots()).toEqual([]);

		picker.press(DOWN);
		await picker.screen(["› near new"]);
		picker.press(CTRL_D);
		await picker.screen(["Delete session?"]);
		picker.press(ENTER);
		await picker.screen(["Session deleted", "far away", "near old"], ["near new"]);
		expect(await isStored(newer)).toBe(false);
		expect(snapshots()).toEqual([expect.stringContaining(newer.sessionId)]);

		picker.press(TAB);
		await picker.screen(["› near old"], ["far away"]);
		picker.press(CTRL_D);
		await picker.screen(["Delete session?"]);
		picker.press(ENTER);
		await picker.screen(["Session deleted"], ["near old"]);
		expect(await isStored(older)).toBe(false);
		expect(snapshots()).toHaveLength(2);
		expect(snapshots()).toContainEqual(expect.stringContaining(older.sessionId));
		expect(await isStored(elsewhere)).toBe(true);

		picker.press(ESCAPE);
		await expect(picker.picked).resolves.toBeNull();
	});

	it("says why a conversation that is still open is not renamed, and goes on", async () => {
		const ref = await storeSession(root, "first question", "kept name");
		const lock = ConversationLock.acquire(ref.sessionDirectory, ref.sessionId);
		cleanups.push(() => lock.close());
		const picker = openPicker(root);
		await picker.screen(["Resume Session", "› kept name"]);

		picker.press(CTRL_R);
		await picker.screen(["Rename Session"]);
		picker.press(..."other", ENTER);
		const rows = await picker.screen(["Failed to rename: ", "› kept name"]);
		const title = rows.findIndex((row) => row.includes("Resume Session"));
		expect(rows.slice(title + 1, title + 3).join(" ")).toBe(`Failed to rename: ${CONVERSATION_STILL_OPEN}`);
		expect(await storedName(ref)).toBe("kept name");

		picker.press(ESCAPE);
		await expect(picker.picked).resolves.toBeNull();
	});

	it("shows its title, its keys and the delete question in a terminal of 16 rows", async () => {
		for (let index = 1; index <= 14; index++) await storeSession(root, `question ${index}`);
		const picker = openPicker(root, 16);
		await picker.screen(["Resume Session", "tab scope", "ctrl+r rename", "› question 14", "(1/14)"]);

		picker.press(CTRL_D);
		await picker.screen(["Resume Session", "Delete session?", "› question 14", "(1/14)"]);

		picker.press(ESCAPE);
		await picker.screen(["ctrl+r rename"], ["Delete session?"]);
		picker.press(ESCAPE);
		await expect(picker.picked).resolves.toBeNull();
	});
});
