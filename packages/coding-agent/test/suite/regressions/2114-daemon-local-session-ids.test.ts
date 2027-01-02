import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectThrough } from "../../../src/client/conversation-connector.ts";
import { getDefaultSessionDirPath, SessionManager, type SessionReference } from "../../../src/core/session-manager.ts";
import { openStoredWorkerSession } from "../../../src/daemon/session-target.ts";
import { probeDaemon } from "../../../src/daemon/spawn.ts";
import { DaemonConnector } from "../../../src/modes/interactive/daemon-connector.ts";
import { createDaemonHarness } from "../daemon-harness.ts";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
});

async function store(cwd: string, dir: string, id?: string) {
	const manager = await SessionManager.create(cwd, dir, { id });
	try {
		const ref = manager.getSessionRef();
		if (!ref) throw new Error("Expected a stored session");
		await manager.logWriter.appendMessage({
			role: "user",
			content: `saved in ${dir}: ${ref.sessionId}`,
			timestamp: 1,
		});
		return ref;
	} finally {
		await manager.closePersistence();
	}
}

describe("stored session IDs at worker open (#2114)", () => {
	it.each(["default", "custom"])(
		"resumes local IDs in the %s store at startup and across projects",
		async (storeKind) => {
			const harness = await createDaemonHarness();
			cleanups.push(() => harness.dispose());
			vi.stubEnv("VOLT_CODING_AGENT_DIR", harness.agentDir);
			const cwd = harness.workspacePath;
			const other = join(dirname(cwd), "other");
			mkdirSync(other);
			expect((await harness.control.request({ type: "workspace_register", name: "other", path: other })).type).toBe(
				"ok",
			);
			const sessionDir =
				storeKind === "custom" ? join(harness.agentDir, "custom") : getDefaultSessionDirPath(harness.agentDir);
			const first = await store(cwd, sessionDir, "PROJ-123");
			const connector = new DaemonConnector({
				agentDir: harness.agentDir,
				sessionDir,
				startup: { target: { kind: "session", sessionId: first.sessionId, sessionDir }, cwd },
				spawn: { env: {}, config: {}, cwd, persist: true, session: {} },
				daemon: {
					ensure: async () => ({ ...(await probeDaemon(harness.agentDir)), spawned: false }),
					probe: (agentDir) => probeDaemon(agentDir),
					waitForExit: async () => "exited",
					isServiceProcess: async () => false,
				},
			});
			cleanups.push(() => connector.dispose());
			const client = await connectThrough(connector);
			cleanups.push(() => client.stop());
			async function expectRestored(sessionId: string, expectedCwd: string) {
				await vi.waitFor(
					() => {
						expect(client.moving).toBeUndefined();
						expect(client.conversation).toBe(sessionId);
					},
					{ timeout: 10_000 },
				);
				await client.caughtUp();
				expect((await client.query("conversation_info")).cwd).toBe(expectedCwd);
				expect(client.state.entries).toContainEqual(
					expect.objectContaining({
						type: "message",
						payload: expect.objectContaining({
							message: expect.objectContaining({ content: `saved in ${sessionDir}: ${sessionId}` }),
						}),
					}),
				);
			}
			await expectRestored(first.sessionId, cwd);
			for (const [id, project] of [
				["v1.2", cwd],
				["task.jsonl", other],
				["x".repeat(128), other],
				["x".repeat(129), cwd],
				["x".repeat(512), other],
				[undefined, cwd],
			] as const) {
				const { sessionId } = await store(project, sessionDir, id);
				await client.intent("switch_session", { sessionId });
				await expectRestored(sessionId, project);
			}
		},
		60_000,
	);

	it("rejects invalid local IDs before opening and never substitutes a missing or stale reference", async () => {
		const harness = await createDaemonHarness();
		cleanups.push(() => harness.dispose());
		const workspace = { name: "ws", path: harness.workspacePath };
		const ref = await store(workspace.path, getDefaultSessionDirPath(harness.agentDir), "local.v1");
		const open = vi.fn((target: SessionReference) => SessionManager.open(target));
		for (const sessionId of ["bad/id", "x".repeat(513)]) {
			await expect(openStoredWorkerSession("tui", { ...ref, sessionId }, workspace, open)).rejects.toMatchObject({
				outcome: "session_unavailable",
			});
		}
		expect(open).not.toHaveBeenCalled();
		for (const target of [
			{ ...ref, sessionId: "absent" },
			{ ...ref, sessionGeneration: "stale" },
		]) {
			await expect(openStoredWorkerSession("tui", target, workspace, open)).rejects.toMatchObject({
				outcome: "session_unavailable",
			});
			expect(open).toHaveBeenLastCalledWith(target);
		}
	});

	it("keeps the phone worker's narrower ID rules", async () => {
		const harness = await createDaemonHarness();
		cleanups.push(() => harness.dispose());
		const dir = getDefaultSessionDirPath(harness.agentDir);
		for (const id of ["PROJ-123", "v1.2", "task.jsonl", "x".repeat(129), "x".repeat(512)]) {
			const ref = await store(harness.workspacePath, dir, id);
			await expect(harness.openWorker(ref)).rejects.toMatchObject({
				outcome: "session_unavailable",
				message: "session_unavailable: session not found in workspace",
			});
		}
		const allowed = await store(harness.workspacePath, dir, "x".repeat(128));
		const { release } = await harness.openWorker(allowed, { attach: "remote" });
		release();
	}, 60_000);
});
