/**
 * What opening a long saved session allocates on the main thread and on the
 * session store's worker thread, and how much of it is canonicalizing JSON.
 *
 * Run from the repository root, after npm run setup:
 * node --experimental-strip-types --conditions volt-source packages/coding-agent/benchmarks/session-open-allocations.ts
 *
 * The session has 400 turns that each read 8 KiB, and a compaction that keeps
 * the last 10. The store is open already, so startup is not measured. V8's
 * sampling heap profiler counts what the garbage collector took back, too; its
 * figures are estimates and vary a little between runs.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { HeapProfiler, NodeWorker } from "node:inspector";
import { Session } from "node:inspector/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { getDefaultSessionDir, SessionManager } from "../src/core/session-manager.ts";
import { acquireSharedSQLiteSessionStore } from "../src/core/session-store/index.ts";
import { seedReadTurns, seedSession } from "../test/utilities/seed-log.ts";

const SCENARIO = { turns: 400, resultBytes: 8 * 1024, keptTurns: 10 };
const REPETITIONS = 5;
const SAMPLING = {
	samplingInterval: 16 * 1024,
	includeObjectsCollectedByMajorGC: true,
	includeObjectsCollectedByMinorGC: true,
};

interface AllocatedBytes {
	readonly total: number;
	readonly canonicalize: number;
}

interface ThreadProfiler {
	start(): Promise<void>;
	stop(): Promise<HeapProfiler.SamplingHeapProfile>;
}

function subtreeBytes(node: HeapProfiler.SamplingHeapProfileNode): number {
	return node.children.reduce((bytes, child) => bytes + subtreeBytes(child), node.selfSize);
}

/** The bytes below the outermost `canonicalize` frames; its recursive calls are part of those subtrees. */
function canonicalizeBytes(node: HeapProfiler.SamplingHeapProfileNode): number {
	const { functionName, url } = node.callFrame;
	if (functionName === "canonicalize" && url.endsWith("/session-store/canonical-json.ts")) return subtreeBytes(node);
	return node.children.reduce((bytes, child) => bytes + canonicalizeBytes(child), 0);
}

function mainThreadProfiler(session: Session): ThreadProfiler {
	return {
		start: () => session.post("HeapProfiler.startSampling", SAMPLING),
		stop: async () => (await session.post("HeapProfiler.stopSampling")).profile,
	};
}

/** Profiles the running store worker, whose inspector is reached with messages through the main thread's. */
async function storeThreadProfiler(session: Session): Promise<ThreadProfiler> {
	const attached = Promise.withResolvers<NodeWorker.SessionID>();
	session.on("NodeWorker.attachedToWorker", ({ params }) => {
		if (params.workerInfo.url.endsWith("/session-store/worker.ts")) attached.resolve(params.sessionId);
	});
	const pending = new Map<number, PromiseWithResolvers<unknown>>();
	session.on("NodeWorker.receivedMessageFromWorker", ({ params }) => {
		const response = JSON.parse(params.message) as { id?: number; result?: unknown; error?: { message: string } };
		if (response.id === undefined) return;
		const request = pending.get(response.id);
		pending.delete(response.id);
		if (response.error) request?.reject(new Error(response.error.message));
		else request?.resolve(response.result);
	});
	await session.post("NodeWorker.enable", { waitForDebuggerOnStart: false });
	const sessionId = await attached.promise;
	let nextId = 1;
	const post = async (method: string, params: object = {}): Promise<unknown> => {
		const id = nextId++;
		const request = Promise.withResolvers<unknown>();
		pending.set(id, request);
		await session.post("NodeWorker.sendMessageToWorker", {
			sessionId,
			message: JSON.stringify({ id, method, params }),
		});
		return request.promise;
	};
	return {
		start: async () => {
			await post("HeapProfiler.startSampling", SAMPLING);
		},
		stop: async () => ((await post("HeapProfiler.stopSampling")) as HeapProfiler.StopSamplingReturnType).profile,
	};
}

async function measureOpen(
	profilers: readonly ThreadProfiler[],
	open: () => Promise<SessionManager>,
): Promise<AllocatedBytes[]> {
	await Promise.all(profilers.map((profiler) => profiler.start()));
	const manager = await open();
	const profiles = await Promise.all(profilers.map((profiler) => profiler.stop()));
	await manager.closePersistence();
	return profiles.map(({ head }) => ({ total: subtreeBytes(head), canonicalize: canonicalizeBytes(head) }));
}

function medianMiB(values: readonly number[]): number {
	const median = values.toSorted((left, right) => left - right)[Math.floor(values.length / 2)]!;
	return Number((median / 1024 / 1024).toFixed(1));
}

const root = mkdtempSync(join(tmpdir(), "volt-session-open-allocations-"));
const agentDir = join(root, "agent");
const previousAgentDir = process.env[ENV_AGENT_DIR];
process.env[ENV_AGENT_DIR] = agentDir;
// The store unrefs its idle worker, and an inspector request to that worker does not keep the process running.
const keepAlive = setInterval(() => {}, 60_000);
const session = new Session();
try {
	const cwd = join(root, "workspace");
	mkdirSync(cwd);
	const sessionDir = getDefaultSessionDir(agentDir);
	const lease = await acquireSharedSQLiteSessionStore(sessionDir);
	try {
		const writer = await SessionManager.create(cwd, sessionDir);
		await seedSession(writer, (seed) => seedReadTurns(seed, SCENARIO));
		const ref = writer.getSessionRef();
		if (!ref) throw new Error("The benchmark session is not stored");
		await writer.closePersistence();

		session.connect();
		const profilers = [mainThreadProfiler(session), await storeThreadProfiler(session)];
		const runs: AllocatedBytes[][] = [];
		for (let repetition = 0; repetition < REPETITIONS; repetition += 1) {
			runs.push(await measureOpen(profilers, () => SessionManager.open(ref)));
		}
		const threadMiB = (thread: number) => ({
			total: medianMiB(runs.map((run) => run[thread]!.total)),
			canonicalize: medianMiB(runs.map((run) => run[thread]!.canonicalize)),
		});
		console.log(
			JSON.stringify(
				{
					node: process.version,
					...SCENARIO,
					repetitions: REPETITIONS,
					medianMiB: { mainThread: threadMiB(0), storeThread: threadMiB(1) },
				},
				null,
				2,
			),
		);
	} finally {
		session.disconnect();
		await lease.release();
	}
} finally {
	clearInterval(keepAlive);
	if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = previousAgentDir;
	rmSync(root, { recursive: true, force: true });
}
