import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteStoredSession } from "../src/core/session-delete.ts";
import { SessionManager, type SessionReference } from "../src/core/session-manager.ts";
import {
	getScratchDirectoryName,
	getScratchSessionsDirectory,
	removeSessionScratch,
	SessionScratch,
	sweepScratchDirectories,
	VOLT_SYSTEM_TEMP_DIR_ENV,
	withoutSessionScratchEnv,
} from "../src/core/session-scratch.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const sessionsName = process.platform === "win32" ? "volt" : `volt-${process.getuid?.()}`;

describe("session scratch directories", () => {
	const roots: string[] = [];
	const open: SessionScratch[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		for (const scratch of open.splice(0)) scratch.release();
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	function createRoot(): string {
		const root = mkdtempSync(join(tmpdir(), "volt-scratch-"));
		roots.push(root);
		return root;
	}

	function openScratch(options: Parameters<typeof SessionScratch.open>[0]): SessionScratch {
		const scratch = SessionScratch.open(options);
		open.push(scratch);
		return scratch;
	}

	it("defaults to the system temp directory with short names resolved", () => {
		vi.stubEnv(VOLT_SYSTEM_TEMP_DIR_ENV, undefined);
		expect(getScratchSessionsDirectory()).toBe(join(realpathSync.native(tmpdir()), sessionsName));
	});

	it("keeps a Volt process a session's bash runs on the shared root, not inside that session's scratch", () => {
		const systemTemp = createRoot();
		vi.stubEnv(VOLT_SYSTEM_TEMP_DIR_ENV, undefined);
		for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, systemTemp);
		const outer = openScratch({ sessionId: "outer", ephemeral: true });

		// The environment the bash tool gives the commands of session "outer".
		vi.stubEnv(VOLT_SYSTEM_TEMP_DIR_ENV, systemTemp);
		for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, outer.scratchDirectory);
		expect(realpathSync.native(tmpdir())).toBe(realpathSync.native(outer.scratchDirectory));
		const inner = openScratch({ sessionId: "inner" });

		expect(inner.sessionsDirectory).toBe(outer.sessionsDirectory);
		outer.release();
		expect(existsSync(inner.scratchDirectory)).toBe(true);
	});

	it("ignores a relative VOLT_SYSTEM_TEMP_DIR", () => {
		vi.stubEnv(VOLT_SYSTEM_TEMP_DIR_ENV, "relative");
		expect(getScratchSessionsDirectory()).toBe(join(realpathSync.native(tmpdir()), sessionsName));
	});

	it("gives a process that outlives the session the system temp directory back", () => {
		const systemTemp = createRoot();
		const scratchDirectory = join(systemTemp, "session", "scratch");
		mkdirSync(scratchDirectory, { recursive: true });
		const env = withoutSessionScratchEnv({
			PATH: "/bin",
			VOLT_SCRATCH_DIR: scratchDirectory,
			[VOLT_SYSTEM_TEMP_DIR_ENV]: systemTemp,
			TMPDIR: scratchDirectory,
			TMP: scratchDirectory,
			TEMP: scratchDirectory,
		});

		expect(env).toEqual({
			PATH: "/bin",
			[VOLT_SYSTEM_TEMP_DIR_ENV]: systemTemp,
			TMPDIR: systemTemp,
			TMP: systemTemp,
			TEMP: systemTemp,
		});
		expect(withoutSessionScratchEnv({ PATH: "/bin", TMPDIR: "/var/tmp" })).toEqual({
			PATH: "/bin",
			TMPDIR: "/var/tmp",
		});
	});

	it("creates scratch and output directories under the session's directory", () => {
		const root = createRoot();
		const scratch = openScratch({ root, sessionId: "session-a" });

		const sessionDirectory = join(realpathSync.native(root), sessionsName, getScratchDirectoryName("session-a"));
		expect(scratch.directory).toBe(sessionDirectory);
		expect(scratch.scratchDirectory).toBe(join(sessionDirectory, "scratch"));
		expect(scratch.outputDirectory).toBe(join(sessionDirectory, "output"));
		expect(existsSync(scratch.scratchDirectory)).toBe(true);
		expect(existsSync(scratch.outputDirectory)).toBe(true);
	});

	it("nests a subagent's directory under its parent's", () => {
		const root = createRoot();
		const parent = openScratch({ root, sessionId: "parent" });
		const child = openScratch({ root, sessionId: "child", parent });

		expect(child.directory).toBe(join(parent.directory, getScratchDirectoryName("child")));
		expect(child.rootDirectoryName).toBe(getScratchDirectoryName("parent"));
		expect(existsSync(child.scratchDirectory)).toBe(true);
	});

	it("names directories by a short hash of the session id, so nested scratch paths stay short", () => {
		const root = createRoot();
		const sessionId = "019a0000-0000-7000-8000-000000000000";
		const parent = openScratch({ root, sessionId });
		const child = openScratch({ root, sessionId: "019a0000-0000-7000-8000-000000000001", parent });

		expect(getScratchDirectoryName(sessionId)).toMatch(/^[0-9a-f]{16}$/);
		expect(getScratchDirectoryName(sessionId)).toBe(getScratchDirectoryName(sessionId));
		expect(getScratchDirectoryName(sessionId)).not.toBe(getScratchDirectoryName(`${sessionId}1`));
		// Each nesting level adds 17 bytes, not a full session id.
		expect(child.scratchDirectory.length - parent.scratchDirectory.length).toBe(17);
	});

	it("keeps a resumable session's files and removes an ephemeral session's when it closes", () => {
		const root = createRoot();
		const kept = openScratch({ root, sessionId: "kept" });
		const ephemeral = openScratch({ root, sessionId: "ephemeral", ephemeral: true });

		kept.release();
		ephemeral.release();

		expect(existsSync(kept.scratchDirectory)).toBe(true);
		expect(existsSync(ephemeral.directory)).toBe(false);
	});

	it("rejects session ids that are not path-safe", () => {
		expect(() => SessionScratch.open({ root: createRoot(), sessionId: "../escape" })).toThrow("Invalid session id");
	});

	describe("sweep", () => {
		it("removes directories unused longer than the retention that no session leases", async () => {
			const root = createRoot();
			const closed = openScratch({ root, sessionId: "closed" });
			writeFileSync(join(closed.scratchDirectory, "notes.txt"), "old");
			closed.release();
			const live = openScratch({ root, sessionId: "live" });

			const removed = await sweepScratchDirectories({ root, retentionDays: 30, now: Date.now() + 31 * DAY_MS });

			expect(removed).toEqual([getScratchDirectoryName("closed")]);
			expect(existsSync(closed.directory)).toBe(false);
			expect(existsSync(live.scratchDirectory)).toBe(true);
		});

		it("keeps directories used within the retention", async () => {
			const root = createRoot();
			openScratch({ root, sessionId: "recent" }).release();

			expect(await sweepScratchDirectories({ root, retentionDays: 30, now: Date.now() + 29 * DAY_MS })).toEqual([]);
			expect(await sweepScratchDirectories({ root, retentionDays: 0, now: Date.now() + 365 * DAY_MS })).toEqual([]);
			expect(readdirSync(getScratchSessionsDirectory(root))).toContain(getScratchDirectoryName("recent"));
		});

		it("keeps a closed parent's directory while its subagent is live", async () => {
			const root = createRoot();
			const parent = openScratch({ root, sessionId: "parent" });
			const child = openScratch({ root, sessionId: "child", parent });
			parent.release();

			expect(await sweepScratchDirectories({ root, retentionDays: 1, now: Date.now() + 2 * DAY_MS })).toEqual([]);
			expect(existsSync(child.scratchDirectory)).toBe(true);
		});

		it("gives a resumed session whose directory was swept a new empty one", async () => {
			const root = createRoot();
			const first = openScratch({ root, sessionId: "resumed" });
			writeFileSync(join(first.scratchDirectory, "notes.txt"), "old");
			first.release();
			await sweepScratchDirectories({ root, retentionDays: 1, now: Date.now() + 2 * DAY_MS });

			const resumed = openScratch({ root, sessionId: "resumed" });

			expect(readdirSync(resumed.scratchDirectory)).toEqual([]);
		});
	});

	describe("session deletion", () => {
		it("removes a closed session's directory", async () => {
			const root = createRoot();
			const ref = { sessionId: "deleted", storeId: "one" };
			const scratch = openScratch({ root, ...ref });
			scratch.release();

			expect(await removeSessionScratch(ref, root)).toBe(true);
			expect(existsSync(scratch.directory)).toBe(false);
		});

		it("keeps the directory while a session holds its lease", async () => {
			const root = createRoot();
			const ref = { sessionId: "open", storeId: "one" };
			const scratch = openScratch({ root, ...ref });

			expect(await removeSessionScratch(ref, root)).toBe(false);
			expect(existsSync(scratch.scratchDirectory)).toBe(true);
		});

		/** A stored session in a new session directory, and its released scratch directory under `root`. */
		async function storedSessionWithScratch(
			root: string,
		): Promise<{ ref: SessionReference; scratch: SessionScratch }> {
			const cwd = createRoot();
			const sessionDir = join(cwd, "sessions");
			const manager = await SessionManager.create(cwd, sessionDir, { id: "same-id" });
			const sessionId = manager.getSessionId();
			try {
				await manager.logWriter.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
			} finally {
				await manager.closePersistence();
			}
			const ref = await SessionManager.findForResume(sessionDir, sessionId);
			if (!ref) throw new Error("Expected the stored session");
			const scratch = openScratch({ root, sessionId, storeId: ref.storeId });
			scratch.release();
			return { ref, scratch };
		}

		it("only removes the deleted store's files when two stores use the same session id", async () => {
			const root = createRoot();
			const { ref, scratch } = await storedSessionWithScratch(root);
			const other = await storedSessionWithScratch(root);
			expect(other.scratch.directory).not.toBe(scratch.directory);
			writeFileSync(join(other.scratch.outputDirectory, "saved"), "other");

			expect(await deleteStoredSession(ref, root)).toMatchObject({ deleted: true });
			expect(existsSync(scratch.directory)).toBe(false);
			const resumed = openScratch({ root, ...other.ref });
			expect(existsSync(join(resumed.outputDirectory, "saved"))).toBe(true);
		});

		/** Put a `trash` command that runs `script` first on PATH. */
		function stubTrash(script: string): void {
			const bin = createRoot();
			writeFileSync(join(bin, "trash"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
			vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
		}

		// Windows starts no shell script by the name `trash`.
		it.skipIf(process.platform === "win32")("deletes a session whose snapshot the trash command takes", async () => {
			const root = createRoot();
			const { ref } = await storedSessionWithScratch(root);
			const trash = createRoot();
			stubTrash(`mv "$1" "${trash}"`);

			expect(await deleteStoredSession(ref, root)).toEqual({ deleted: true, trashed: true });
			expect(readdirSync(join(ref.sessionDirectory, "deleted-session-snapshots"))).toEqual([]);
			expect(readdirSync(trash)).toEqual([expect.stringContaining(ref.sessionId)]);
			expect(await SessionManager.findForResume(ref.sessionDirectory, ref.sessionId)).toBeUndefined();
		});

		it("deletes a session and keeps its snapshot when the trash command refuses", async () => {
			const root = createRoot();
			const { ref } = await storedSessionWithScratch(root);
			stubTrash("exit 1");

			expect(await deleteStoredSession(ref, root)).toEqual({ deleted: true, trashed: false });
			expect(readdirSync(join(ref.sessionDirectory, "deleted-session-snapshots"))).toEqual([
				expect.stringContaining(ref.sessionId),
			]);
			expect(await SessionManager.findForResume(ref.sessionDirectory, ref.sessionId)).toBeUndefined();
		});

		it("keeps the directory when the stored session is not deleted", async () => {
			const root = createRoot();
			const { ref, scratch } = await storedSessionWithScratch(root);
			// The session went away between the snapshot and the delete.
			vi.spyOn(SessionManager, "delete").mockResolvedValue(false);

			expect(await deleteStoredSession(ref, root)).toMatchObject({ deleted: false });
			expect(existsSync(scratch.scratchDirectory)).toBe(true);
		});
	});
});
