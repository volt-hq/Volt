import { writeFileSync } from "node:fs";
import { join } from "node:path";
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
	it.each([
		{ id: "new-session", expectedFast: [true] },
		{ id: "existing-session", expectedFast: [] },
	])("applies the Fast default only to a new session with --name ($id)", async ({ id, expectedFast }) => {
		const dirs = await setup();
		writeFileSync(join(dirs.agentDir, "settings.json"), JSON.stringify({ defaultFastMode: true }));
		// No prompt: inspect the startup policy without sending a model request.
		const result = await runCli(
			["-p", "--session-dir", dirs.sessionDir, "--session-id", id, "--name", "demo", "--model", "openai/gpt-5.4"],
			{ dirs },
		);
		expect(result.code, result.stderr).toBe(0);
		const ref = await SessionManager.findForResume(dirs.sessionDir, id);
		if (!ref) throw new Error(`Missing session ${id}`);
		const manager = await SessionManager.openReadOnly(ref);
		expect(manager.getSessionName()).toBe("demo");
		expect(
			manager
				.getEntries()
				.filter((entry) => entry.type === "fast_mode_change")
				.map((entry) => entry.enabled),
		).toEqual(expectedFast);
	});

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
