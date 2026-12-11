import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { ConversationLogAppend, ConversationLogEntryDraft } from "@hansjm10/volt-agent-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SqliteConversationLog } from "../../../src/core/conversation-log/sqlite-conversation-log.ts";
import {
	acquireSharedSQLiteSessionStore,
	type SQLiteSessionStoreLease,
} from "../../../src/core/session-store/index.ts";

const MEBIBYTE = 1024 * 1024;

function garbageCollector(): () => void {
	setFlagsFromString("--expose-gc");
	const collect: unknown = runInNewContext("gc");
	if (typeof collect !== "function") throw new Error("The garbage collector is not exposed");
	return () => {
		collect();
	};
}

/** A product entry whose payload is `bytes` of data the session projections do not index. */
function customDraft(id: string, parentId: string | null, bytes = 0): ConversationLogEntryDraft {
	return {
		id,
		parentId,
		type: "custom",
		timestamp: "2026-01-01T00:00:00.000Z",
		visibility: "public",
		payload: { customType: "test", data: { blob: "x".repeat(bytes) } },
	};
}

describe("issue #1266 conversation log commit retention", () => {
	let root: string;
	let sessionDirectory: string;
	/** Keeps one store worker alive across tests so each log does not start its own. */
	let storeLease: SQLiteSessionStoreLease;
	const logs: SqliteConversationLog[] = [];

	beforeAll(async () => {
		root = mkdtempSync(join(tmpdir(), "volt-log-retention-"));
		sessionDirectory = join(root, "sessions");
		storeLease = await acquireSharedSQLiteSessionStore(sessionDirectory);
	});

	afterEach(async () => {
		for (const log of logs.splice(0)) await log.close();
	});

	afterAll(async () => {
		await storeLease.release();
		rmSync(root, { recursive: true, force: true });
	});

	async function createLog(): Promise<SqliteConversationLog> {
		const log = await SqliteConversationLog.create({ sessionDirectory, cwd: "/workspace/project" });
		logs.push(log);
		return log;
	}

	/** Commit one single-entry batch under `parentId`, carrying `bytes` of payload. */
	async function appendOne(
		log: SqliteConversationLog,
		id: string,
		parentId: string | null,
		bytes: number,
	): Promise<ConversationLogAppend> {
		const head = log.head();
		const batch: ConversationLogAppend = {
			expectedOrdinal: head,
			commitId: `${log.conversationId}:${id}`,
			entries: [customDraft(id, parentId, bytes)],
		};
		expect(await log.append(batch)).toEqual({ status: "committed", first: head + 1, last: head + 1 });
		return batch;
	}

	/** Commit `count` chained single-entry batches without keeping a reference to any of them. */
	async function appendChain(
		log: SqliteConversationLog,
		prefix: string,
		count: number,
		bytes: number,
		parentId: string | null,
	): Promise<void> {
		let parent = parentId;
		for (let index = 0; index < count; index += 1) {
			const id = `${prefix}-${index}`;
			await appendOne(log, id, parent, bytes);
			parent = id;
		}
	}

	it("does not keep the appended entries in memory after they commit", async () => {
		const collectGarbage = garbageCollector();
		const log = await createLog();
		// The first appends allocate lazily initialised state that is not per-batch.
		await appendChain(log, "warm", 2, MEBIBYTE, null);
		collectGarbage();
		const before = process.memoryUsage().heapUsed;

		const batchCount = 24;
		// The test keeps none of these batches, so only the log can still hold their entries.
		await appendChain(log, "large", batchCount, MEBIBYTE, "warm-1");

		collectGarbage();
		const retained = process.memoryUsage().heapUsed - before;
		// 24 MiB was appended. A log that keeps a copy of each batch retains all of it.
		expect(retained).toBeLessThan((batchCount * MEBIBYTE) / 3);
	});

	it("still answers a retry of an earlier commit with its original result", async () => {
		const log = await createLog();
		const first = await appendOne(log, "entry-0", null, 16);
		await appendChain(log, "later", 2, 16, "entry-0");

		expect(await log.append(structuredClone(first))).toEqual({ status: "committed", first: 1, last: 1 });
		expect(log.head()).toBe(3);
	});

	it("rolls back an earlier commit id retried at its fence with different entries", async () => {
		const log = await createLog();
		const first = await appendOne(log, "entry-0", null, 16);
		await appendChain(log, "later", 2, 16, "entry-0");

		const different = await log.append({ ...first, entries: [customDraft("entry-0", null, 32)] });
		expect(different.status).toBe("rolled_back");
		const longer = await log.append({
			...first,
			entries: [customDraft("entry-0", null, 16), customDraft("extra", "entry-0", 16)],
		});
		expect(longer.status).toBe("rolled_back");
		expect(log.head()).toBe(3);
		// The log stays writable.
		await appendOne(log, "after-retries", "later-1", 16);
		expect(log.head()).toBe(4);
	});
});
