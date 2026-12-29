/**
 * Regression #1840: a delete refused because the conversation is still open
 * leaves no copy behind, and a refused delete or rename says that it is still
 * open and when to try again.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setKeybindings } from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { selectSession } from "../../../src/cli/session-picker.ts";
import { ProtocolRejectedError } from "../../../src/client/protocol-client.ts";
import { ENV_AGENT_DIR } from "../../../src/config.ts";
import { ConversationLock, ConversationLockedError } from "../../../src/core/conversation-log/conversation-lock.ts";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import { deleteStoredSession } from "../../../src/core/session-delete.ts";
import { SessionManager, type SessionReference } from "../../../src/core/session-manager.ts";
import { initTheme } from "../../../src/core/theme/runtime.ts";
import { SessionSelectorComponent } from "../../../src/modes/interactive/components/session-selector.ts";
import { views } from "../../../src/modes/interactive/terminal-view.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";
import { createTuiHarness, type TuiHarness, waitForScreen } from "../tui-harness.ts";

const STILL_OPEN =
	"It is still open. Volt closes it 30 minutes (by default) after everyone left and its work ended, a subagent's with its parent. Try again then.";
const NAME = "kept session";
const ENTER = "\r";
const ESCAPE = "\x1b";
const CTRL_D = "\x04";
const CTRL_R = "\x1b[114;5u";

const cleanups: Array<() => Promise<void> | void> = [];
/** Where the stubbed `trash` command puts what it takes. */
let trash = "";

beforeEach(() => {
	const root = temporaryDirectory();
	trash = join(root, "trash");
	const bin = join(root, "bin");
	mkdirSync(trash);
	mkdirSync(bin);
	// Windows starts no shell script by the name `trash`: there every copy stays among the snapshots.
	writeFileSync(join(bin, "trash"), `#!/bin/sh\nmv "$1" "${trash}"\n`, { mode: 0o755 });
	vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "volt-1840-"));
	cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

/** Store a named session of `cwd` with one message, and close it. */
async function storeSession(cwd: string, sessionDir: string): Promise<SessionReference> {
	const manager = await SessionManager.create(cwd, sessionDir);
	await manager.logWriter.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	await manager.logWriter.appendSessionInfo(NAME);
	const ref = manager.getSessionRef();
	if (!ref) throw new Error("The session is not stored");
	await manager.closePersistence();
	return ref;
}

/** Hold the session's lock, as the host that has it open does. */
function holdOpen(ref: SessionReference): ConversationLock {
	const lock = ConversationLock.acquire(ref.sessionDirectory, ref.sessionId);
	cleanups.push(() => lock.close());
	return lock;
}

/** Run `step` once the copy is written, before the session is deleted. */
function afterTheCopy(step: () => Promise<void> | void): void {
	const exportJsonlSnapshot = SessionManager.exportJsonlSnapshot;
	vi.spyOn(SessionManager, "exportJsonlSnapshot").mockImplementation(async (ref, outputPath) => {
		const snapshot = await exportJsonlSnapshot(ref, outputPath);
		expect(existsSync(outputPath)).toBe(true);
		await step();
		return snapshot;
	});
}

function snapshots(ref: SessionReference): string[] {
	const directory = join(ref.sessionDirectory, "deleted-session-snapshots");
	return existsSync(directory) ? readdirSync(directory) : [];
}

/** Every copy of a session, in the Trash or among the snapshots. */
function copies(ref: SessionReference): string[] {
	return [...readdirSync(trash), ...snapshots(ref)];
}

async function isStored(ref: SessionReference): Promise<boolean> {
	return (await SessionManager.findForResume(ref.sessionDirectory, ref.sessionId)) !== undefined;
}

/** The two rows under the picker's title. */
function statusRows(rows: readonly string[]): string[] {
	const title = rows.findIndex((row) => row.includes("Resume Session"));
	return rows.slice(title + 1, title + 3).map((row) => row.trimEnd());
}

/** The whole refusal as the picker shows it at 80 columns. */
function refusalRows(action: "delete" | "rename"): string[] {
	return [
		`Failed to ${action}: It is still open. Volt closes it 30 minutes (by default) after`,
		"everyone left and its work ended, a subagent's with its parent. Try again then.",
	];
}

async function startHarness(): Promise<{ harness: TuiHarness; ref: SessionReference }> {
	const harness = await createTuiHarness({
		globalSettings: { theme: "dark", quietStartup: true, lsp: { enabled: false } },
	});
	cleanups.push(() => harness.cleanup());
	return { harness, ref: await storeSession(harness.startup.cwd, harness.sessionDir) };
}

describe("regression #1840: deleting or renaming a conversation that is still open", () => {
	it("leaves no copy of a refused delete, however often it is tried, and one of the delete that works", async () => {
		const root = temporaryDirectory();
		const ref = await storeSession(root, join(root, "sessions"));
		const lock = holdOpen(ref);

		const errors: unknown[] = [];
		for (let tries = 0; tries < 3; tries++) {
			await deleteStoredSession(ref, root).catch((error: unknown) => errors.push(error));
		}
		expect(copies(ref)).toEqual([]);
		const refusal = {
			message: STILL_OPEN,
			code: "conversation_locked",
			sessionId: ref.sessionId,
			holder: "this_process",
		};
		expect(errors).toMatchObject([refusal, refusal, refusal]);
		expect(await isStored(ref)).toBe(true);

		lock.close();
		expect(await deleteStoredSession(ref, root)).toMatchObject({ deleted: true });
		expect(copies(ref)).toEqual([expect.stringContaining(ref.sessionId)]);
		expect(await isStored(ref)).toBe(false);
	});

	it("says in /resume at 80 columns why a delete and a rename are refused, and changes nothing", async () => {
		const { harness, ref } = await startHarness();
		holdOpen(ref);
		const tui = await harness.startMode({ columns: 80, rows: 24 });
		tui.terminal.sendInput("/resume");
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, "Resume Session", `› ${NAME}`);

		tui.terminal.sendInput(CTRL_R);
		await waitForScreen(tui, "Rename Session");
		tui.terminal.sendInput("other ");
		tui.terminal.sendInput(ENTER);
		const refusedRename = await waitForScreen(tui, "Failed to rename: ", `› ${NAME}`);
		expect(statusRows(refusedRename.split("\n"))).toEqual(refusalRows("rename"));

		tui.terminal.sendInput(CTRL_D);
		await waitForScreen(tui, "Delete session?");
		tui.terminal.sendInput(ENTER);
		const refusedDelete = await waitForScreen(tui, "Failed to delete: ", `› ${NAME}`);
		expect(statusRows(refusedDelete.split("\n"))).toEqual(refusalRows("delete"));

		expect(copies(ref)).toEqual([]);
		const { sessions } = await tui.store.client.query("sessions");
		expect(sessions.find((session) => session.sessionId === ref.sessionId)).toMatchObject({ sessionName: NAME });
	});

	it("says the same in volt -r at 80 columns, and leaves no copy", async () => {
		const root = temporaryDirectory();
		const sessionDir = join(root, "sessions");
		const ref = await storeSession(root, sessionDir);
		holdOpen(ref);
		vi.stubEnv(ENV_AGENT_DIR, root);
		initTheme("dark");
		cleanups.push(() => setKeybindings(new KeybindingsManager()));

		const terminal = new VirtualTerminal(80, 24);
		const view = {
			terminal,
			env: process.env,
			disconnected: new AbortController().signal,
			finished: Promise.resolve(),
			finish: () => {},
			foreground: async () => "not started" as const,
		};
		const list = () => SessionManager.list(root, sessionDir);
		const picked = views.run(view, () => selectSession(list, list, root, root));
		const shown = (text: string) =>
			vi.waitFor(async () => expect((await terminal.flushAndGetViewport()).join("\n")).toContain(text), {
				timeout: 5_000,
			});

		await shown(`› ${NAME}`);
		terminal.sendInput(CTRL_D);
		await shown("Delete session?");
		terminal.sendInput(ENTER);
		await shown("Failed to delete: ");
		expect(statusRows(terminal.getViewport())).toEqual(refusalRows("delete"));
		expect(copies(ref)).toEqual([]);
		expect(await isStored(ref)).toBe(true);

		terminal.sendInput(ESCAPE);
		await expect(picked).resolves.toBeNull();
	});

	it("removes the copy again when the conversation is opened between the check and the delete", async () => {
		const root = temporaryDirectory();
		const ref = await storeSession(root, join(root, "sessions"));
		afterTheCopy(() => {
			holdOpen(ref);
		});

		await expect(deleteStoredSession(ref, root)).rejects.toMatchObject({ message: STILL_OPEN });
		expect(copies(ref)).toEqual([]);
		expect(await isStored(ref)).toBe(true);
	});

	it("keeps the copy out of the Trash when the delete fails for another reason", async () => {
		const root = temporaryDirectory();
		const ref = await storeSession(root, join(root, "sessions"));
		afterTheCopy(async () => {
			const writer = await SessionManager.open(ref);
			await writer.logWriter.appendMessage({ role: "user", content: "one more", timestamp: Date.now() });
			await writer.closePersistence();
		});

		await expect(deleteStoredSession(ref, root)).rejects.toThrow("Session changed before deletion");
		expect(snapshots(ref)).toEqual([expect.stringContaining(ref.sessionId)]);
		expect(readdirSync(trash)).toEqual([]);
		expect(await isStored(ref)).toBe(true);
	});

	it("keeps the copy out of the Trash when somebody else deleted the conversation meanwhile", async () => {
		const root = temporaryDirectory();
		const ref = await storeSession(root, join(root, "sessions"));
		afterTheCopy(async () => {
			expect(await SessionManager.delete(ref)).toBe(true);
		});

		expect(await deleteStoredSession(ref, root)).toEqual({ deleted: false, trashed: false });
		expect(snapshots(ref)).toEqual([expect.stringContaining(ref.sessionId)]);
		expect(readdirSync(trash)).toEqual([]);
	});

	it.each([
		["the refusal", STILL_OPEN, refusalRows("delete"), 6000],
		["any other failure", "disk full", ["Failed to delete: disk full", ""], 3000],
	] as const)("shows %s for its time in the picker", async (_label, message, rows, duration) => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
		const session = { key: "a", id: "a", cwd: "", created: new Date(0), modified: new Date(0), messageCount: 1 };
		const selector = new SessionSelectorComponent(
			async () => [{ ...session, firstMessage: "hello" }],
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{
				// The message alone reaches the picker: the host's error crossed the protocol.
				deleteSession: async () => {
					throw new Error(message);
				},
				keybindings: new KeybindingsManager(),
			},
		);
		const status = () => statusRows(selector.render(80).lines.map(stripAnsi));
		await settle();
		const hints = status();

		selector.handleInput(CTRL_D);
		selector.handleInput(ENTER);
		await settle();
		expect(status()).toEqual(rows);
		vi.advanceTimersByTime(duration - 1);
		expect(status()).toEqual(rows);
		vi.advanceTimersByTime(1);
		expect(status()).toEqual(hints);
	});

	it("rejects both intents with the code locked, and keeps the general texts of a held lock", async () => {
		const { harness, ref } = await startHarness();
		holdOpen(ref);
		const client = await harness.connect();
		const rejection = async (intent: Promise<unknown>) => {
			const error = await intent.catch((reason: unknown) => reason);
			if (!(error instanceof ProtocolRejectedError)) throw new Error("The intent was not rejected");
			return error.reason;
		};

		const { sessionId } = ref;
		expect(await rejection(client.intent("delete_session", { sessionId }))).toMatchObject({
			code: "locked",
			message: STILL_OPEN,
		});
		expect(await rejection(client.intent("set_session_name", { sessionId, name: "other" }))).toMatchObject({
			code: "locked",
			message: STILL_OPEN,
		});

		await expect(SessionManager.open(ref)).rejects.toMatchObject({
			message: `Session ${sessionId} is already open for writing in this Volt process.`,
		});
		expect(new ConversationLockedError(sessionId, "another_process")).toMatchObject({
			code: "conversation_locked",
			holder: "another_process",
			sessionId,
			message:
				`Session ${sessionId} is open in another Volt process. Retry once that process closes the session. ` +
				`If this is an interactive conversation, run volt --session ${sessionId} to continue now, or select it in volt -r if listed. ` +
				"Use the session's original working directory and the same --session-dir if you set one. " +
				"Quitting or switching sessions only detaches your terminal. " +
				"By default, the worker keeps the session open for 30 minutes after everyone leaves and all work ends. " +
				"The lock does not prevent listing, searching, or exporting sessions.",
		});
	});
});
