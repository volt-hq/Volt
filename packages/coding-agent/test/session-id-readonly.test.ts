import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	CURRENT_SESSION_SNAPSHOT_VERSION,
	CURRENT_SESSION_VERSION,
	getDefaultSessionDir,
	SessionManager,
} from "../src/core/session-manager.ts";
import { createCliDirs, runCli } from "./cli-process.ts";
import { createSessionManagerTestOwner } from "./session-manager-owner.ts";

const TEST_TIMEOUT_MS = 60_000;
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const managerOwner = createSessionManagerTestOwner();

beforeEach(() => managerOwner.start());

afterEach(() => managerOwner.drain());

async function hasSessionWithId(agentDir: string, sessionId: string): Promise<boolean> {
	const sessionDir = getDefaultSessionDir(agentDir);
	return (await SessionManager.findForResume(sessionDir, sessionId)) !== undefined;
}

async function writeSession(sessionDir: string, cwd: string, id: string): Promise<void> {
	await SessionManager.create(cwd, sessionDir, { id });
}

function writeSnapshot(path: string, cwd: string, id: string): void {
	const messageId = "snapshot-message";
	writeFileSync(
		path,
		`${[
			{
				type: "session",
				version: CURRENT_SESSION_VERSION,
				snapshotVersion: CURRENT_SESSION_SNAPSHOT_VERSION,
				id,
				timestamp: "2026-09-01T00:00:00.000Z",
				cwd,
			},
			{
				type: "message",
				id: messageId,
				parentId: null,
				ordinal: 1,
				timestamp: "2026-09-01T00:00:01.000Z",
				message: { role: "user", content: "snapshot message", timestamp: Date.parse("2026-09-01T00:00:01.000Z") },
			},
			{
				type: "leaf",
				id: "snapshot-leaf",
				parentId: messageId,
				ordinal: 2,
				timestamp: "2026-09-01T00:00:02.000Z",
				targetId: messageId,
			},
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n")}\n`,
	);
}

async function listSessionIds(sessionDir: string): Promise<string[]> {
	const sessions = await SessionManager.listAll(sessionDir, undefined, { includeMessageFreeDurable: true });
	return sessions.map((session) => session.id);
}

describe("--session-id read-only commands", { timeout: TEST_TIMEOUT_MS }, () => {
	it("does not reserve a session for --help", async () => {
		const result = await runCli(["--session-id", "read-only-help", "--help"]);

		expect(result.code).toBe(0);
		expect(await hasSessionWithId(result.agentDir, "read-only-help")).toBe(false);
	});

	it("does not reserve a session for --list-models", async () => {
		const result = await runCli(["--session-id", "read-only-models", "--list-models"]);

		expect(result.code).toBe(0);
		expect(await hasSessionWithId(result.agentDir, "read-only-models")).toBe(false);
	});

	it("rejects an empty session name before reserving a session", async () => {
		const result = await runCli(["--session-id", "empty-name", "--name", "   ", "-p", "hi"]);

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("--name requires a non-empty value");
		expect(await hasSessionWithId(result.agentDir, "empty-name")).toBe(false);
	});

	it("rejects an existing fork target session id", async () => {
		const dirs = createCliDirs();
		await writeSession(dirs.sessionDir, dirs.projectDir, "source-id");
		await writeSession(dirs.sessionDir, dirs.projectDir, "existing-id");
		const result = await runCli(
			["--session-dir", dirs.sessionDir, "--fork", "source-id", "--session-id", "existing-id", "-p", "hi"],
			{ dirs },
		);

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Session already exists with id 'existing-id'");
	});
});

describe("--fork path session identity", { timeout: TEST_TIMEOUT_MS }, () => {
	it("generates a fresh session id", async () => {
		const snapshotId = "snapshot-session-id";
		const dirs = createCliDirs();
		const snapshot = join(dirs.projectDir, "snapshot.jsonl");
		writeSnapshot(snapshot, dirs.projectDir, snapshotId);
		const result = await runCli(
			["--session-dir", dirs.sessionDir, "--fork", snapshot, "--model", "missing-model", "-p", "hi"],
			{ dirs },
		);

		expect(result.code).toBe(1);
		const sessionIds = await listSessionIds(result.sessionDir);
		expect(sessionIds).toHaveLength(1);
		expect(sessionIds[0]).toMatch(UUID_V7_RE);
		expect(sessionIds[0]).not.toBe(snapshotId);
	});

	it("preserves an explicitly requested session id", async () => {
		const dirs = createCliDirs();
		const snapshot = join(dirs.projectDir, "snapshot.jsonl");
		writeSnapshot(snapshot, dirs.projectDir, "snapshot-session-id");
		const result = await runCli(
			[
				"--session-dir",
				dirs.sessionDir,
				"--fork",
				snapshot,
				"--session-id",
				"requested-fork-id",
				"--model",
				"missing-model",
				"-p",
				"hi",
			],
			{ dirs },
		);

		expect(result.code).toBe(1);
		expect(await listSessionIds(result.sessionDir)).toEqual(["requested-fork-id"]);
	});
});

describe("--session-id validation", { timeout: TEST_TIMEOUT_MS }, () => {
	it("rejects ids invalid under SessionManager rules without stack traces", async () => {
		for (const id of ["-bad", "bad id"]) {
			const result = await runCli(["--session-id", id, "-p", "hi"]);

			expect(result.code).toBe(1);
			expect(result.stderr).toContain("Session id must be non-empty");
			expect(result.stderr).not.toContain("SessionManager.create");
		}
	});
});
