import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	getScratchSessionsDirectory,
	removeSessionScratch,
	SessionScratch,
	sweepScratchDirectories,
} from "../src/core/session-scratch.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const sessionsName = process.platform === "win32" ? "volt" : `volt-${process.getuid?.()}`;

describe("session scratch directories", () => {
	const roots: string[] = [];
	const open: SessionScratch[] = [];

	afterEach(() => {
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
		expect(getScratchSessionsDirectory()).toBe(join(realpathSync.native(tmpdir()), sessionsName));
	});

	it("creates scratch and output directories under the session's directory", () => {
		const root = createRoot();
		const scratch = openScratch({ root, sessionId: "session-a" });

		const sessionDirectory = join(realpathSync.native(root), sessionsName, "session-a");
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

		expect(child.directory).toBe(join(parent.directory, "child"));
		expect(child.rootSessionId).toBe("parent");
		expect(existsSync(child.scratchDirectory)).toBe(true);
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

			expect(removed).toEqual(["closed"]);
			expect(existsSync(closed.directory)).toBe(false);
			expect(existsSync(live.scratchDirectory)).toBe(true);
		});

		it("keeps directories used within the retention", async () => {
			const root = createRoot();
			openScratch({ root, sessionId: "recent" }).release();

			expect(await sweepScratchDirectories({ root, retentionDays: 30, now: Date.now() + 29 * DAY_MS })).toEqual([]);
			expect(await sweepScratchDirectories({ root, retentionDays: 0, now: Date.now() + 365 * DAY_MS })).toEqual([]);
			expect(readdirSync(getScratchSessionsDirectory(root))).toContain("recent");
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
			const scratch = openScratch({ root, sessionId: "deleted" });
			scratch.release();

			expect(await removeSessionScratch("deleted", root)).toBe(true);
			expect(existsSync(scratch.directory)).toBe(false);
		});

		it("keeps the directory while a session holds its lease", async () => {
			const root = createRoot();
			const scratch = openScratch({ root, sessionId: "open" });

			expect(await removeSessionScratch("open", root)).toBe(false);
			expect(existsSync(scratch.scratchDirectory)).toBe(true);
		});
	});
});
