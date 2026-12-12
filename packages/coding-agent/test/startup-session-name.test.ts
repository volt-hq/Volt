import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionManager, type SessionReference } from "../src/core/session-manager.ts";
import { createCliDirs, runCli } from "./cli-process.ts";
import { createSessionManagerTestOwner } from "./session-manager-owner.ts";

const managerOwner = createSessionManagerTestOwner();

beforeEach(() => managerOwner.start());

afterEach(() => managerOwner.drain());

async function readSessionInfoNames(sessionRef: SessionReference): Promise<string[]> {
	const manager = await SessionManager.openReadOnly(sessionRef);
	return manager
		.getEntries()
		.filter((entry) => entry.type === "session_info")
		.map((entry) => entry.name ?? "");
}

async function setup() {
	const dirs = createCliDirs();
	const manager = await SessionManager.create(dirs.projectDir, dirs.sessionDir, { id: "existing-session" });
	await manager.logWriter.appendMessage({ role: "user", content: "existing session", timestamp: 1 });
	await manager.logWriter.appendCustomMessageEntry("test.persist", "persist existing session", false);
	const sessionRef = manager.getSessionRef();
	if (!sessionRef) throw new Error("expected persisted startup session reference");
	// The CLI process under test opens the session for writing.
	await manager.closePersistence();
	return { ...dirs, sessionRef };
}

describe("startup session name", () => {
	it("sets --name on the selected session before runtime model validation", async () => {
		const dirs = await setup();
		const result = await runCli(
			[
				"--session-dir",
				dirs.sessionDir,
				"--session",
				dirs.sessionRef.sessionId,
				"--name",
				"  CLI Named Session  ",
				"--model",
				"missing-model",
				"-p",
				"hi",
			],
			{ dirs, timeoutMs: 30_000 },
		);

		expect(result.code).toBe(1);
		expect(result.signal).toBeNull();
		expect(await readSessionInfoNames(dirs.sessionRef)).toEqual(["CLI Named Session"]);
	});

	it("rejects empty --name values without appending session metadata", async () => {
		const dirs = await setup();
		const result = await runCli(
			[
				"--session-dir",
				dirs.sessionDir,
				"--session",
				dirs.sessionRef.sessionId,
				"--name",
				"   ",
				"--model",
				"missing-model",
				"-p",
				"hi",
			],
			{ dirs, timeoutMs: 30_000 },
		);

		expect(result.code).toBe(1);
		expect(result.signal).toBeNull();
		expect(result.stderr).toContain("--name requires a non-empty value");
		expect(await readSessionInfoNames(dirs.sessionRef)).toEqual([]);
	});
});
