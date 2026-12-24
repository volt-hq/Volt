/**
 * #1187: a new conversation's worker chooses its store once it decided the project's trust, so only that store
 * can tell that it has the requested id already. The open is then refused as `session_exists`, from a worker's
 * first conversation and from one routed into a running worker, and leaves the stored conversation as it was.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ConversationOpenRequest,
	DaemonConversationOpenError,
	openDaemonConversation,
} from "../../../src/client/daemon-conversation.ts";
import { ProtocolClient } from "../../../src/client/protocol-client.ts";
import {
	getDefaultSessionDirPath,
	type SessionEntry,
	SessionManager,
	type SessionReference,
} from "../../../src/core/session-manager.ts";
import { SESSION_STORE_DATABASE_FILENAME } from "../../../src/core/session-store/index.ts";
import type { DaemonClient } from "../../../src/daemon/control-client.ts";
import { createDaemonHarness, type DaemonHarness } from "../daemon-harness.ts";

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

async function startHarness(): Promise<{ readonly harness: DaemonHarness; readonly tui: DaemonClient }> {
	const harness = await createDaemonHarness();
	cleanups.push(() => harness.dispose());
	return { harness, tui: await harness.connect("tui") };
}

/** Open a new conversation as a TUI in the harness's workspace; every open has the same spawn options. */
function openNew(
	harness: DaemonHarness,
	tui: DaemonClient,
	target: Omit<Extract<ConversationOpenRequest["target"], { kind: "new" }>, "kind"> = {},
): ReturnType<typeof openDaemonConversation> {
	return openDaemonConversation(tui, {
		target: { kind: "new", ...target },
		spawn: { env: {}, config: {}, cwd: harness.workspacePath, persist: true, session: {} },
		clientKey: "tui-1",
	});
}

/** The code the daemon refuses `open` with. */
async function refusal(open: ReturnType<typeof openDaemonConversation>): Promise<string> {
	const error = await open.then(
		({ transport }) => {
			void transport.close();
			return undefined;
		},
		(reason: unknown) => reason,
	);
	if (!(error instanceof DaemonConversationOpenError)) throw new Error(`The open was not refused: ${String(error)}`);
	return error.code;
}

/** A conversation with one message in the default store, closed. */
async function storeConversation(harness: DaemonHarness): Promise<SessionReference> {
	const manager = await SessionManager.create(harness.workspacePath, getDefaultSessionDirPath(harness.agentDir));
	await manager.logWriter.appendMessage({ role: "user", content: "stored first", timestamp: Date.now() });
	const ref = manager.getSessionRef();
	await manager.closePersistence();
	if (ref === undefined) throw new Error("The stored conversation has no reference");
	return ref;
}

/** The entries of `ref`, opened for writing as its owner would: its log is there, unlocked, in the same generation. */
async function storedEntries(ref: SessionReference): Promise<SessionEntry[]> {
	const manager = await SessionManager.open(ref);
	try {
		return manager.getEntries();
	} finally {
		await manager.closePersistence();
	}
}

describe("regression #1187: a new conversation whose id its worker's store has", () => {
	it("is refused as session_exists by the worker spawned for it", async () => {
		const { harness, tui } = await startHarness();
		const ref = await storeConversation(harness);
		const before = await storedEntries(ref);
		expect(JSON.stringify(before)).toContain("stored first");

		expect(await refusal(openNew(harness, tui, { sessionId: ref.sessionId }))).toBe("session_exists");

		// The worker's store refused it, not a lookup of the daemon's.
		expect(harness.audit()).toContainEqual(
			expect.objectContaining({
				type: "worker_spawned",
				details: expect.objectContaining({ sessionId: ref.sessionId }),
			}),
		);
		await expect.poll(async () => (await harness.status()).workers, { timeout: 10_000 }).toEqual([]);
		expect(await storedEntries(ref)).toEqual(before);
	}, 60_000);

	it("is refused as session_exists by a running worker, whose other conversation goes on", async () => {
		const { harness, tui } = await startHarness();
		const ref = await storeConversation(harness);
		const before = await storedEntries(ref);
		const first = await openNew(harness, tui);
		const client = new ProtocolClient({ followMoves: "reconnect" });
		cleanups.push(() => client.stop());
		await client.connect(first.transport);
		const [worker] = (await harness.status()).workers;

		expect(await refusal(openNew(harness, tui, { sessionId: ref.sessionId }))).toBe("session_exists");

		// The open was routed into the running worker.
		await vi.waitFor(
			() =>
				expect(harness.audit()).toContainEqual(
					expect.objectContaining({
						type: "worker_open",
						success: false,
						error: "session_exists",
						details: expect.objectContaining({ workerId: worker?.workerId, sessionId: ref.sessionId }),
					}),
				),
			{ timeout: 10_000 },
		);
		expect(await storedEntries(ref)).toEqual(before);
		harness.faux.setResponses([fauxAssistantMessage("still here")]);
		await client.promptAndWait("still there?");
		expect(JSON.stringify(client.state.entries)).toContain("still here");
		expect((await harness.status()).workers).toEqual([
			expect.objectContaining({ workerId: worker?.workerId, sessionIds: [first.opened.sessionId] }),
		]);
	}, 60_000);

	it("leaves another failure of the store an open_failed", async () => {
		const { harness, tui } = await startHarness();
		const sessionDir = join(harness.workspacePath, "broken-sessions");
		mkdirSync(sessionDir);
		writeFileSync(join(sessionDir, SESSION_STORE_DATABASE_FILENAME), "not a database\n".repeat(512));

		expect(await refusal(openNew(harness, tui, { sessionDir }))).toBe("open_failed");
	}, 60_000);
});
