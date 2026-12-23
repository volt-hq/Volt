import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { clientInputRecovery } from "@hansjm10/volt-agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CURRENT_SESSION_VERSION, SessionManager } from "../../src/core/session-manager.ts";
import {
	acquireSharedSQLiteSessionStore,
	SESSION_STORE_DATABASE_FILENAME,
	SESSION_STORE_SCHEMA_VERSION,
	type SQLiteSessionStoreLease,
} from "../../src/core/session-store/index.ts";
import { createHarness } from "../suite/harness.ts";
import { createDirectorySymlinkSync } from "../symlink-utils.ts";
import { seedReadTurns, seedSession } from "../utilities/seed-log.ts";

const roots: string[] = [];
const managers: SessionManager[] = [];
const storeLeases: SQLiteSessionStoreLease[] = [];

async function own(manager: Promise<SessionManager>): Promise<SessionManager> {
	const resolved = await manager;
	managers.push(resolved);
	return resolved;
}

function fixture(): { root: string; cwd: string; sessionDir: string } {
	const root = mkdtempSync(join(tmpdir(), "volt-session-manager-sqlite-"));
	roots.push(root);
	const cwd = join(root, "workspace");
	const sessionDir = join(root, "sessions");
	mkdirSync(cwd, { recursive: true });
	return { root, cwd, sessionDir };
}

function seedIncompatibleStore(sessionDirectory: string): void {
	mkdirSync(sessionDirectory, { recursive: true });
	const database = new DatabaseSync(join(sessionDirectory, SESSION_STORE_DATABASE_FILENAME));
	try {
		database.exec(`PRAGMA user_version = ${SESSION_STORE_SCHEMA_VERSION + 1}`);
	} finally {
		database.close();
	}
}

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.closePersistence();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const lease of storeLeases.splice(0)) await lease.release();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("SQLite-backed SessionManager", () => {
	it("keeps new sessions hidden until visible content and reopens by stable reference", async () => {
		const { cwd, sessionDir } = fixture();
		const manager = await own(SessionManager.create(cwd, sessionDir));
		const ref = manager.getSessionRef();
		expect(ref).toBeDefined();
		expect(await SessionManager.list(cwd, sessionDir)).toEqual([]);
		expect(await SessionManager.list(cwd, sessionDir, undefined, { includeMessageFreeDurable: true })).toHaveLength(
			1,
		);

		await manager.logWriter.appendMessage({ role: "user", content: "hello sqlite", timestamp: Date.now() });

		const listed = await SessionManager.list(cwd, sessionDir);
		expect(listed).toMatchObject([{ id: manager.getSessionId(), firstMessage: "hello sqlite", messageCount: 1 }]);
		expect(listed[0]?.ref).toEqual(ref);

		const reopened = await own(SessionManager.openReadOnly(ref!));
		expect(reopened.getConversationState().context.messages).toMatchObject([
			{ role: "user", content: "hello sqlite" },
		]);
	});

	it("rejects a non-boolean host-only column without poisoning healthy sessions", async () => {
		const { cwd, sessionDir } = fixture();
		const corrupted = await own(SessionManager.create(cwd, sessionDir, { id: "corrupted-envelope" }));
		await corrupted.logWriter.appendMessage({ role: "user", content: "corrupt me", timestamp: Date.now() });
		const corruptedRef = corrupted.getSessionRef();
		if (!corruptedRef) throw new Error("Expected a corrupted-session reference");
		const healthy = await own(SessionManager.create(cwd, sessionDir, { id: "healthy-envelope" }));
		await healthy.logWriter.appendMessage({ role: "user", content: "keep me", timestamp: Date.now() });
		const healthyRef = healthy.getSessionRef();
		if (!healthyRef) throw new Error("Expected a healthy-session reference");
		await Promise.all([corrupted.closePersistence(), healthy.closePersistence()]);

		const database = new DatabaseSync(join(sessionDir, SESSION_STORE_DATABASE_FILENAME));
		try {
			database.exec("PRAGMA ignore_check_constraints = ON");
			database
				.prepare("UPDATE entries SET is_host_only = 2 WHERE session_id = ? AND ordinal = 1")
				.run(corruptedRef.sessionId);
		} finally {
			database.close();
		}

		await expect(SessionManager.open(corruptedRef)).rejects.toMatchObject({
			code: "session_store_entry_integrity",
			message: "Session store canonical entries are invalid or inconsistent",
		});
		const reopened = await own(SessionManager.open(healthyRef));
		expect(reopened.getConversationState().context.messages).toMatchObject([{ role: "user", content: "keep me" }]);
	});

	it.each([
		{
			column: "entries.payload_json",
			append: "UPDATE entries SET payload_json = payload_json || ' ' WHERE session_id = ? AND ordinal = 1",
			code: "session_store_entry_integrity",
			message: "Session store canonical entries are invalid or inconsistent",
		},
		{
			column: "client_inputs.input_json",
			append: "UPDATE client_inputs SET input_json = input_json || ' ' WHERE session_id = ?",
			code: "session_store_projection_integrity",
			message: "Session store client_inputs projection does not match canonical entries",
		},
	])("rejects $column that holds the same value in a non-canonical form", async ({ append, code, message }) => {
		const { cwd, sessionDir } = fixture();
		const manager = await own(SessionManager.create(cwd, sessionDir));
		await seedSession(manager, (seed) =>
			seed.user("hello").clientInput("client-spaced", "prompt", { message: "pending" }),
		);
		const ref = manager.getSessionRef();
		if (!ref) throw new Error("Expected a session reference");
		await manager.closePersistence();

		const database = new DatabaseSync(join(sessionDir, SESSION_STORE_DATABASE_FILENAME));
		try {
			expect(database.prepare(append).run(ref.sessionId).changes).toBe(1);
		} finally {
			database.close();
		}

		await expect(SessionManager.open(ref)).rejects.toMatchObject({ code, message });
	});

	it.each([
		{
			component: "summary",
			corrupt(database: DatabaseSync, sessionId: string) {
				database.prepare("UPDATE sessions SET name = 'corrupt' WHERE id = ?").run(sessionId);
			},
		},
		{
			component: "client_inputs",
			corrupt(database: DatabaseSync, sessionId: string) {
				database.prepare("UPDATE client_inputs SET state = 'started' WHERE session_id = ?").run(sessionId);
			},
		},
		{
			component: "search_chunks",
			corrupt(database: DatabaseSync, sessionId: string) {
				database.prepare("UPDATE search_chunks SET text = 'corrupt' WHERE session_id = ?").run(sessionId);
			},
		},
	])("rejects $component projection drift without repairing it", async ({ component, corrupt }) => {
		const { cwd, sessionDir } = fixture();
		const corrupted = await own(SessionManager.create(cwd, sessionDir, { id: `drift-${component}` }));
		await corrupted.logWriter.appendMessage({ role: "user", content: "searchable", timestamp: Date.now() });
		await seedSession(corrupted, (seed) => seed.clientInput(`client-${component}`, "prompt", { message: "pending" }));
		const corruptedRef = corrupted.getSessionRef();
		if (!corruptedRef) throw new Error("Expected a corrupted projection reference");
		const healthy = await own(SessionManager.create(cwd, sessionDir, { id: `healthy-${component}` }));
		await healthy.logWriter.appendMessage({ role: "user", content: "healthy", timestamp: Date.now() });
		const healthyRef = healthy.getSessionRef();
		if (!healthyRef) throw new Error("Expected a healthy projection reference");
		await Promise.all([corrupted.closePersistence(), healthy.closePersistence()]);

		const database = new DatabaseSync(join(sessionDir, SESSION_STORE_DATABASE_FILENAME));
		try {
			corrupt(database, corruptedRef.sessionId);
		} finally {
			database.close();
		}

		await expect(SessionManager.open(corruptedRef)).rejects.toMatchObject({
			code: "session_store_projection_integrity",
			message: `Session store ${component} projection does not match canonical entries`,
		});
		const reopenedHealthy = await own(SessionManager.open(healthyRef));
		expect(reopenedHealthy.getSessionId()).toBe(healthyRef.sessionId);

		const unchanged = new DatabaseSync(join(sessionDir, SESSION_STORE_DATABASE_FILENAME), { readOnly: true });
		try {
			if (component === "summary") {
				expect(unchanged.prepare("SELECT name FROM sessions WHERE id = ?").get(corruptedRef.sessionId)?.name).toBe(
					"corrupt",
				);
			} else if (component === "client_inputs") {
				expect(
					unchanged.prepare("SELECT state FROM client_inputs WHERE session_id = ?").get(corruptedRef.sessionId)
						?.state,
				).toBe("started");
			} else {
				expect(
					unchanged.prepare("SELECT text FROM search_chunks WHERE session_id = ?").get(corruptedRef.sessionId)
						?.text,
				).toBe("corrupt");
			}
		} finally {
			unchanged.close();
		}
	});

	it("reopens a session of 400 turns with the entries, branch and derived state its writer had", async () => {
		const { cwd, sessionDir } = fixture();
		const writer = await own(SessionManager.create(cwd, sessionDir));
		await seedSession(writer, (seed) => {
			seed.sessionName("Long session");
			seedReadTurns(seed, { turns: 400, resultBytes: 8 * 1024, keptTurns: 10 });
		});
		const ref = writer.getSessionRef();
		if (!ref) throw new Error("Expected a session reference");
		await writer.closePersistence();

		const reopened = await own(SessionManager.open(ref));

		// The name, four entries for each turn, and the compaction.
		expect(reopened.getEntries()).toHaveLength(1 + 1_601);
		expect(reopened.getEntries()).toEqual(writer.getEntries());
		expect(reopened.getLeafId()).toBe(writer.getLeafId());
		expect(reopened.getBranch()).toEqual(writer.getBranch());
		expect(reopened.getSessionEntrySummary()).toEqual(writer.getSessionEntrySummary());
		expect(reopened.getSessionName()).toBe("Long session");
		const { context, branch, work } = reopened.getConversationState();
		const written = writer.getConversationState();
		expect(context).toEqual(written.context);
		expect(branch).toEqual(written.branch);
		expect(work).toEqual(written.work);
	}, 120_000);

	it("continues a WAL-only accepted receipt for an exact client retry", async () => {
		const { cwd, sessionDir } = fixture();
		const manager = await own(SessionManager.create(cwd, sessionDir, { id: "accepted-only-continuation" }));
		await seedSession(manager, (seed) => seed.clientInput("accepted-retry", "prompt", { message: "retry me" }));

		expect(await SessionManager.list(cwd, sessionDir)).toEqual([]);
		// Continuing opens the session for writing, so its first writer closes first.
		await manager.closePersistence();
		const continued = await own(SessionManager.continueRecent(cwd, sessionDir));
		expect(continued.getSessionRef()).toEqual(manager.getSessionRef());
		expect(continued.getClientInput("accepted-retry")).toMatchObject({
			state: "accepted",
			input: { message: "retry me" },
		});
	});

	it("continues newer queued WAL activity ahead of stale message recency", async () => {
		const { cwd, sessionDir } = fixture();
		const now = Date.now();
		const pending = await own(SessionManager.create(cwd, sessionDir, { id: "queued-continuation" }));
		await pending.logWriter.appendMessage({ role: "user", content: "older conversation", timestamp: now - 120_000 });
		await seedSession(
			pending,
			(seed) => seed.clientInput("queued-recovery", "steer", { message: "recover me" }, { queued: "steer" }),
			{ at: now },
		);

		const visible = await own(SessionManager.create(cwd, sessionDir, { id: "newer-visible-conversation" }));
		await visible.logWriter.appendMessage({ role: "user", content: "newer visible", timestamp: now - 60_000 });

		expect((await SessionManager.list(cwd, sessionDir)).map((session) => session.id)).toEqual([
			"newer-visible-conversation",
			"queued-continuation",
		]);
		// Continuing opens the session for writing, so its first writer closes first.
		await pending.closePersistence();
		const continued = await own(SessionManager.continueRecent(cwd, sessionDir));
		expect(continued.getSessionRef()).toEqual(pending.getSessionRef());
		expect(clientInputRecovery(continued.getConversationState())).toMatchObject({
			kind: "replay",
			records: [{ clientMessageId: "queued-recovery", state: "accepted" }],
		});
	});

	it("continues a WAL-only started input so its ambiguity fence remains authoritative", async () => {
		const { cwd, sessionDir } = fixture();
		const manager = await own(SessionManager.create(cwd, sessionDir, { id: "started-continuation" }));
		await seedSession(manager, (seed) =>
			seed.clientInput("started-recovery", "prompt", { message: "do not replay" }, { states: ["started"] }),
		);

		expect(await SessionManager.list(cwd, sessionDir)).toEqual([]);
		// Continuing opens the session for writing, so its first writer closes first.
		await manager.closePersistence();
		const continued = await own(SessionManager.continueRecent(cwd, sessionDir));
		expect(continued.getSessionRef()).toEqual(manager.getSessionRef());
		expect(clientInputRecovery(continued.getConversationState())).toMatchObject({
			kind: "blocked",
			blocker: { clientMessageId: "started-recovery", state: "started" },
		});
	});

	it("matches custom-store sessions across equivalent cwd symlink or junction aliases", async (context) => {
		const { root, cwd, sessionDir } = fixture();
		const cwdAlias = join(root, "workspace-alias");
		try {
			createDirectorySymlinkSync(cwd, cwdAlias);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EPERM") {
				context.skip("directory symlink or junction creation is not permitted");
				return;
			}
			throw error;
		}
		expect(realpathSync(cwdAlias)).toBe(realpathSync(cwd));

		const manager = await own(SessionManager.create(cwdAlias, sessionDir, { id: "filesystem-alias" }));
		await manager.logWriter.appendMessage({
			role: "user",
			content: "filesystem-alias-needle",
			timestamp: Date.now(),
		});
		expect(manager.getCwd()).toBe(cwdAlias);

		const listed = await SessionManager.list(cwd, sessionDir);
		const searched = await SessionManager.search(cwd, "filesystem-alias-needle", sessionDir);
		// Continuing opens the session for writing, so its first writer closes first.
		await manager.closePersistence();
		const continued = await own(SessionManager.continueRecent(cwd, sessionDir));

		expect(listed).toMatchObject([{ id: "filesystem-alias", cwd: cwdAlias }]);
		expect(searched).toMatchObject([{ id: "filesystem-alias", cwd: cwdAlias }]);
		expect(continued.getSessionRef()).toEqual(manager.getSessionRef());
		expect(
			(await SessionManager.listAll(sessionDir, undefined, { includeMessageFreeDurable: true })).map(
				(session) => session.id,
			),
		).toEqual(["filesystem-alias"]);
	});

	it("publishes absolute custom session directories that survive caller cwd changes", async () => {
		const { root, cwd } = fixture();
		const originalCwd = process.cwd();
		const creatorCwd = join(root, "caller-a");
		const consumerCwd = join(root, "caller-b");
		const relativeSessionDir = "relative-sessions";
		mkdirSync(creatorCwd, { recursive: true });
		mkdirSync(consumerCwd, { recursive: true });

		try {
			process.chdir(creatorCwd);
			const absoluteSessionDir = join(process.cwd(), relativeSessionDir);
			const manager = await own(SessionManager.create(cwd, relativeSessionDir, { id: "portable-session" }));
			await manager.logWriter.appendMessage({ role: "user", content: "portableneedle", timestamp: Date.now() });
			const createdRef = manager.getSessionRef();
			if (!createdRef) throw new Error("Expected a persisted session reference");
			// Each writer below closes before the next opens the session.
			await manager.closePersistence();

			const opened = await own(
				SessionManager.open({
					...createdRef,
					sessionDirectory: relativeSessionDir,
				}),
			);
			await opened.closePersistence();
			const continued = await own(SessionManager.continueRecent(cwd, relativeSessionDir));
			await continued.closePersistence();
			const listedRef = (await SessionManager.list(cwd, relativeSessionDir)).find(
				(session) => session.id === createdRef.sessionId,
			)?.ref;
			const searchedRef = (await SessionManager.search(cwd, "portableneedle", relativeSessionDir)).find(
				(session) => session.id === createdRef.sessionId,
			)?.ref;
			const searchedAllRef = (await SessionManager.searchAll("portableneedle", relativeSessionDir)).find(
				(session) => session.id === createdRef.sessionId,
			)?.ref;
			const listedAllRef = (await SessionManager.listAll(relativeSessionDir)).find(
				(session) => session.id === createdRef.sessionId,
			)?.ref;
			const references = {
				create: createdRef,
				open: opened.getSessionRef(),
				continueRecent: continued.getSessionRef(),
				findForResume: await SessionManager.findForResume(relativeSessionDir, createdRef.sessionId),
				list: listedRef,
				search: searchedRef,
				searchAll: searchedAllRef,
				listAll: listedAllRef,
			};
			for (const ref of Object.values(references)) {
				expect(ref).toBeDefined();
				expect(ref?.sessionDirectory).toBe(absoluteSessionDir);
			}
			expect(manager.getSessionDir()).toBe(absoluteSessionDir);

			process.chdir(consumerCwd);
			const reopened = await own(SessionManager.open(createdRef));
			expect(reopened.getSessionId()).toBe(createdRef.sessionId);
			expect(reopened.getSessionDir()).toBe(absoluteSessionDir);
		} finally {
			process.chdir(originalCwd);
		}
	});

	it("lists valid sessions without auditing unrelated foreign-key violations", async () => {
		const { cwd, sessionDir } = fixture();
		const manager = await own(SessionManager.create(cwd, sessionDir));
		await manager.logWriter.appendMessage({ role: "user", content: "valid session", timestamp: Date.now() });
		const sessionId = manager.getSessionId();
		await manager.closePersistence();

		const db = new DatabaseSync(join(sessionDir, SESSION_STORE_DATABASE_FILENAME));
		try {
			db.exec("PRAGMA foreign_keys = OFF");
			db.prepare(
				`INSERT INTO entries (
					session_id, entry_id, ordinal, parent_entry_id, entry_type, timestamp, is_host_only, payload_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			).run("missing-session", "orphan-entry", 1, null, "message", "2026-09-02T00:00:00.000Z", 0, "{}");
		} finally {
			db.close();
		}

		expect((await SessionManager.list(cwd, sessionDir)).map((session) => session.id)).toEqual([sessionId]);
		const auditLease = await acquireSharedSQLiteSessionStore(sessionDir);
		storeLeases.push(auditLease);
		const audit = await auditLease.client.verifyForeignKeys();
		expect(audit).toMatchObject({
			status: "violation",
			table: "entries",
			rowId: null,
			parentTable: "sessions",
		});
		if (audit.status !== "violation") throw new Error("Expected a foreign-key violation");
		expect(Number.isSafeInteger(audit.constraintIndex)).toBe(true);
	});

	it("searches indexed history beyond the first message without loading transcript payloads", async () => {
		const { cwd, sessionDir } = fixture();
		const manager = await own(SessionManager.create(cwd, sessionDir));
		await manager.logWriter.appendMessage({ role: "user", content: "first message", timestamp: Date.now() });
		await manager.logWriter.appendCustomEntry("large-private-payload", { payload: "x".repeat(128 * 1024) });
		await manager.logWriter.appendMessage({ role: "user", content: "deep-only-needle", timestamp: Date.now() + 1 });

		const matches = await SessionManager.search(cwd, "deep-only-needle", sessionDir);
		expect(matches).toMatchObject([{ id: manager.getSessionId(), firstMessage: "first message" }]);
	});

	it("globally ranks deep-text matches across session stores", async () => {
		const root = mkdtempSync(join(tmpdir(), "volt-session-search-all-"));
		roots.push(root);
		const olderCwd = join(root, "work-a");
		const newerCwd = join(root, "work-b");
		mkdirSync(olderCwd, { recursive: true });
		mkdirSync(newerCwd, { recursive: true });
		vi.stubEnv("VOLT_CODING_AGENT_DIR", join(root, "agent"));

		const older = await own(SessionManager.create(olderCwd, undefined, { id: "rank-old" }));
		await older.logWriter.appendMessage({ role: "user", content: "summary a", timestamp: 1_700_000_000_000 });
		await older.logWriter.appendMessage({ role: "user", content: "rankneedle tail", timestamp: 1_700_000_000_001 });

		const newer = await own(SessionManager.create(newerCwd, undefined, { id: "rank-new" }));
		await newer.logWriter.appendMessage({ role: "user", content: "summary b", timestamp: 1_700_000_001_000 });
		await newer.logWriter.appendMessage({ role: "user", content: "xxxx rankneedle", timestamp: 1_700_000_001_001 });

		const matches = await SessionManager.searchAll('"rankneedle"');
		expect(matches.map((session) => session.id)).toEqual(["rank-old", "rank-new"]);
		expect(matches.map((session) => session.firstMessage)).toEqual(["summary a", "summary b"]);
	});

	it("lists and searches every directory's sessions from the default store, never an old per-directory one", async () => {
		const { root } = fixture();
		const agentDir = join(root, "agent");
		const olderCwd = join(root, "work-a");
		const newerCwd = join(root, "work-b");
		mkdirSync(olderCwd, { recursive: true });
		mkdirSync(newerCwd, { recursive: true });
		vi.stubEnv("VOLT_CODING_AGENT_DIR", agentDir);

		const older = await own(SessionManager.create(olderCwd, undefined, { id: "isolation-old" }));
		await older.logWriter.appendMessage({ role: "user", content: "summary a", timestamp: 1_700_000_000_000 });
		await older.logWriter.appendMessage({
			role: "user",
			content: "isolationneedle tail",
			timestamp: 1_700_000_000_001,
		});

		const newer = await own(SessionManager.create(newerCwd, undefined, { id: "isolation-new" }));
		await newer.logWriter.appendMessage({ role: "user", content: "summary b", timestamp: 1_700_000_001_000 });
		await newer.logWriter.appendMessage({
			role: "user",
			content: "xxxx isolationneedle",
			timestamp: 1_700_000_001_001,
		});

		// A store left under the sessions root by an older layout is not read.
		const incompatibleStore = join(
			agentDir,
			"sessions",
			`--${olderCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`,
		);
		seedIncompatibleStore(incompatibleStore);

		const progress = vi.fn();
		const listed = await SessionManager.listAll(progress);
		expect(listed.map((session) => session.id)).toEqual(["isolation-new", "isolation-old"]);
		expect(listed.every((session) => session.ref.sessionDirectory === join(agentDir, "sessions"))).toBe(true);
		expect(progress.mock.calls).toEqual([[2, 2]]);
		// Current Folder is the exact directory.
		expect((await SessionManager.list(olderCwd)).map((session) => session.id)).toEqual(["isolation-old"]);

		const matches = await SessionManager.searchAll('"isolationneedle"');
		expect(matches.map((session) => session.id)).toEqual(["isolation-old", "isolation-new"]);

		await expect(SessionManager.listAll(incompatibleStore)).rejects.toMatchObject({
			code: "store_schema_mismatch",
		});
		await expect(SessionManager.searchAll("isolationneedle", incompatibleStore)).rejects.toMatchObject({
			code: "store_schema_mismatch",
		});
	});

	it("fails global enumeration when the default store is incompatible", async () => {
		const { root } = fixture();
		const agentDir = join(root, "agent");
		vi.stubEnv("VOLT_CODING_AGENT_DIR", agentDir);
		seedIncompatibleStore(join(agentDir, "sessions"));

		await expect(SessionManager.listAll()).rejects.toMatchObject({ code: "store_schema_mismatch" });
		await expect(SessionManager.searchAll("needle")).rejects.toMatchObject({ code: "store_schema_mismatch" });
	});

	it("loses the log of a writer whose session was deleted under it", async () => {
		const { cwd, sessionDir } = fixture();
		const original = await own(SessionManager.create(cwd, sessionDir, { id: "deleted-id" }));
		await original.logWriter.appendMessage({ role: "user", content: "original", timestamp: Date.now() });
		const originalRef = original.getSessionRef()!;
		// The store does not enforce the lock: a host that ignores it deletes the session under the writer.
		const lease = await acquireSharedSQLiteSessionStore(sessionDir);
		storeLeases.push(lease);
		await expect(
			lease.client.deleteSession({
				sessionId: originalRef.sessionId,
				sessionGeneration: originalRef.sessionGeneration,
				expectedOrdinal: 1,
			}),
		).resolves.toMatchObject({ status: "deleted" });

		await expect(original.logWriter.appendSessionInfo("stale write")).rejects.toThrow(
			'Session "deleted-id" no longer exists',
		);
		await expect(original.lost).resolves.toMatchObject({ reason: "storage" });
	});

	it("preserves complete parent references across stores, and imports a snapshot as lineage", async () => {
		const first = fixture();
		const second = fixture();
		const parent = await own(SessionManager.create(first.cwd, first.sessionDir));
		const messageId = await parent.logWriter.appendMessage({
			role: "user",
			content: "parent",
			timestamp: Date.now(),
		});
		const child = await own(SessionManager.forkFrom(parent.getSessionRef()!, second.cwd, second.sessionDir));
		const childInfo = (await SessionManager.list(second.cwd, second.sessionDir))[0]!;
		expect(childInfo.parentSessionRef).toEqual(parent.getSessionRef());
		const reopenedParent = await own(SessionManager.openReadOnly(childInfo.parentSessionRef!));
		expect(reopenedParent).toBeInstanceOf(SessionManager);
		expect(child.getSessionId()).toBe(childInfo.id);
		// Deleting takes the session's lock, so the child's writer closes first.
		await child.closePersistence();

		const snapshotPath = join(second.root, "child-snapshot.jsonl");
		const snapshot = await SessionManager.exportJsonlSnapshot(childInfo.ref, snapshotPath);
		expect(await SessionManager.delete(childInfo.ref, snapshot.lastOrdinal)).toBe(true);
		const restored = await own(SessionManager.importFromJsonl(snapshotPath, second.cwd, second.sessionDir));
		// The snapshot's parent locator is not carried: the import's lineage is the snapshot itself.
		expect(restored.getHeader()?.parentSession).toBeUndefined();
		expect(restored.getSessionId()).not.toBe(childInfo.id);
		expect(restored.getForkedFrom()).toEqual({ sessionId: childInfo.id, entryId: messageId });
	});

	it("keeps another session's manager usable when reconciliation replaces a same-store lease", async () => {
		const { cwd, sessionDir } = fixture();
		const first = await own(SessionManager.create(cwd, sessionDir));
		const second = await own(SessionManager.create(cwd, sessionDir));
		const faultLease = await acquireSharedSQLiteSessionStore(sessionDir);
		storeLeases.push(faultLease);
		vi.spyOn(faultLease.client, "applyTransaction").mockRejectedValueOnce(
			new Error("injected pre-commit response failure"),
		);

		await expect(first.logWriter.appendSessionInfo("rolled back")).rejects.toThrow("Session commit was rolled back");
		await second.logWriter.appendSessionInfo("surviving owner");
		expect(second.getSessionName()).toBe("surviving owner");
	});

	it("releases a replacement lease installed while shutdown awaits reconciliation", async () => {
		const { cwd, sessionDir } = fixture();
		const manager = await own(SessionManager.create(cwd, sessionDir));
		const faultLease = await acquireSharedSQLiteSessionStore(sessionDir);
		storeLeases.push(faultLease);
		const close = vi.spyOn(faultLease.client, "close");
		vi.spyOn(faultLease.client, "applyTransaction").mockRejectedValueOnce(
			new Error("injected pre-commit response failure"),
		);

		const write = manager.logWriter.appendSessionInfo("rolled back during shutdown");
		// The write reports its own rollback; closing waits for it and still releases the lease.
		await expect(manager.closePersistence()).resolves.toBeUndefined();
		await expect(write).rejects.toThrow("Session commit was rolled back");
		await faultLease.release();
		expect(close).toHaveBeenCalledOnce();
	});

	it("shares one idempotent close and seals writes synchronously", async () => {
		const { cwd, sessionDir } = fixture();
		const manager = await own(SessionManager.create(cwd, sessionDir));
		await manager.logWriter.appendSessionInfo("before close");

		const firstClose = manager.closePersistence();
		expect(manager.closePersistence()).toBe(firstClose);
		await expect(manager.logWriter.appendSessionInfo("after close")).rejects.toThrow("Session persistence is closed");
		await expect(firstClose).resolves.toBeUndefined();
	});

	it("preserves a session when explicit deletion uses a stale ordinal", async () => {
		const { cwd, sessionDir } = fixture();
		const writer = await own(SessionManager.create(cwd, sessionDir));
		await writer.logWriter.appendPlanningState({ mode: "plan", plan: null });
		const ref = writer.getSessionRef();
		expect(ref).toBeDefined();
		await writer.logWriter.appendSessionInfo("advanced owner");
		// Deleting takes the session's lock, so the writer closes first.
		await writer.closePersistence();

		await expect(SessionManager.delete(ref!, 1)).rejects.toThrow("Session changed before deletion (ordinal 2)");
		const reopened = await own(SessionManager.open(ref!));
		expect(reopened.getSessionRef()).toEqual(ref);
		expect(reopened.getSessionName()).toBe("advanced owner");
	});

	it("keeps another session's manager usable and permits immediate deletion after the final close", async () => {
		const { root, cwd, sessionDir } = fixture();
		const first = await own(SessionManager.create(cwd, sessionDir));
		await first.logWriter.appendMessage({ role: "user", content: "shared store", timestamp: Date.now() });
		const second = await own(SessionManager.create(cwd, sessionDir));

		await first.closePersistence();
		await second.logWriter.appendSessionInfo("still open");
		await second.closePersistence();

		rmSync(root, { recursive: true });
		roots.splice(roots.indexOf(root), 1);
	});

	it("releases the final manager when awaited AgentSession shutdown completes", async () => {
		const { root, cwd, sessionDir } = fixture();
		const manager = await own(SessionManager.create(cwd, sessionDir));
		const harness = await createHarness({ sessionManager: manager });

		await harness.cleanup();
		rmSync(root, { recursive: true });
		roots.splice(roots.indexOf(root), 1);
	});

	it("rejects invalid imported parent ordering without retaining a hidden row", async () => {
		const { cwd, sessionDir, root } = fixture();
		const jsonl = join(root, "cycle.jsonl");
		const timestamp = "2026-08-31T12:00:00.000Z";
		writeFileSync(
			jsonl,
			`${[
				{
					type: "session",
					version: CURRENT_SESSION_VERSION,
					snapshotVersion: 1,
					id: "cycle",
					timestamp,
					cwd,
				},
				{
					type: "message",
					id: "a",
					parentId: "b",
					ordinal: 1,
					timestamp,
					message: { role: "user", content: "first", timestamp: Date.now() },
				},
				{
					type: "message",
					id: "b",
					parentId: "a",
					ordinal: 2,
					timestamp,
					message: { role: "user", content: "second", timestamp: Date.now() },
				},
				{ type: "leaf", id: "leaf", parentId: "b", ordinal: 3, timestamp, targetId: "b" },
			]
				.map((entry) => JSON.stringify(entry))
				.join("\n")}\n`,
		);
		await expect(SessionManager.importFromJsonl(jsonl, cwd, sessionDir)).rejects.toThrow(/invalid or forward parent/);
		expect(await SessionManager.list(cwd, sessionDir, undefined, { includeMessageFreeDurable: true })).toEqual([]);
	});

	it("ignores unmarked JSONL beside the store and rejects it as an explicit snapshot", async () => {
		const { cwd, sessionDir } = fixture();
		mkdirSync(sessionDir, { recursive: true });
		const jsonl = join(sessionDir, "unmarked.jsonl");
		const timestamp = "2026-08-31T12:00:00.000Z";
		writeFileSync(
			jsonl,
			`${JSON.stringify({
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "unmarked",
				timestamp,
				cwd,
			})}\n`,
		);

		expect(await SessionManager.list(cwd, sessionDir)).toEqual([]);
		expect(existsSync(jsonl)).toBe(true);
		await expect(SessionManager.importFromJsonl(jsonl, cwd, sessionDir)).rejects.toThrow(
			"Session snapshot version must be 1",
		);
	});
});
