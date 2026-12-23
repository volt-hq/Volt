/**
 * Time and allocations of the JSONL reader for one large record in 64 KiB chunks (#1462).
 * Run: node packages/coding-agent/benchmarks/jsonl-line-reader.ts
 * Exits 1 when time or allocations grow faster than the record. The records are ASCII, which V8
 * stores in one byte per character. A string holding any character outside Latin-1 takes two, so
 * such a record can allocate more than the limit here while still growing in proportion to its size.
 */
import assert from "node:assert/strict";
import { type HeapProfiler, Session } from "node:inspector";
import { performance } from "node:perf_hooks";
import { Readable } from "node:stream";
import { attachJsonlLineReader } from "../src/core/protocol/transport/jsonl.ts";

const MIB = 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const TIME_ROUNDS = 5;
const ALLOCATION_ROUNDS = 3;
const MAX_TIME_RATIO = 6;
const MAX_ALLOCATION_RATIO = 3;

/** One JSON record of exactly `bytes` bytes and its line feed, cut into chunks. */
function recordChunks(bytes: number): Buffer[] {
	const envelope = JSON.stringify({ text: "" }).length;
	const framed = Buffer.from(`${JSON.stringify({ text: "x".repeat(bytes - envelope) })}\n`);
	assert.equal(framed.length, bytes + 1);
	return Array.from({ length: Math.ceil(framed.length / CHUNK_BYTES) }, (_, index) =>
		framed.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES),
	);
}

/** Emits the chunks synchronously, so that nothing but the reader runs. */
function readRecord(chunks: readonly Buffer[], bytes: number): void {
	const stream = new Readable({ read() {} });
	const lengths: number[] = [];
	const detach = attachJsonlLineReader(stream, (line) => lengths.push(line.length));
	for (const chunk of chunks) stream.emit("data", chunk);
	stream.emit("end");
	detach();
	assert.deepEqual(lengths, [bytes]);
}

function median(values: readonly number[]): number {
	return values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;
}

function allocatedBytes(session: Session, run: () => void): number {
	// @types/node does not list the two flags. They keep objects reclaimed during the run in the profile.
	const parameters = {
		samplingInterval: 1024,
		includeObjectsCollectedByMajorGC: true,
		includeObjectsCollectedByMinorGC: true,
	};
	session.post("HeapProfiler.startSampling", parameters, (error) => assert.ifError(error));
	run();
	let total: number | undefined;
	session.post("HeapProfiler.stopSampling", (error, { profile }) => {
		assert.ifError(error);
		const sum = (node: HeapProfiler.SamplingHeapProfileNode): number =>
			node.children.reduce((size, child) => size + sum(child), node.selfSize);
		total = sum(profile.head);
	});
	assert(total !== undefined, "the profiler answers in the same call");
	return total;
}

console.log(`node ${process.version} ${process.platform} ${process.arch}`);

const timed = [8, 32].map((mib) => ({ mib, chunks: recordChunks(mib * MIB), elapsedMs: [] as number[] }));
for (let round = 0; round <= TIME_ROUNDS; round++) {
	for (const { mib, chunks, elapsedMs } of timed) {
		const start = performance.now();
		readRecord(chunks, mib * MIB);
		const elapsed = performance.now() - start;
		// Round 0 warms up.
		if (round > 0) elapsedMs.push(elapsed);
	}
}
for (const { mib, elapsedMs } of timed) {
	console.log(`time ${mib} MiB: median ${median(elapsedMs).toFixed(2)} ms of ${TIME_ROUNDS}`);
}
const timeRatio = median(timed[1]!.elapsedMs) / median(timed[0]!.elapsedMs);
console.log(`time 32 MiB / 8 MiB: ${timeRatio.toFixed(2)} (limit ${MAX_TIME_RATIO})`);

const session = new Session();
session.connect();
const allocationRatios = [2, 4, 8].map((mib) => {
	const chunks = recordChunks(mib * MIB);
	const allocated = median(
		Array.from({ length: ALLOCATION_ROUNDS }, () => allocatedBytes(session, () => readRecord(chunks, mib * MIB))),
	);
	const ratio = allocated / (mib * MIB);
	console.log(
		`allocated ${mib} MiB: median ${(allocated / MIB).toFixed(1)} MiB of ${ALLOCATION_ROUNDS}, ${ratio.toFixed(2)} times the record (limit ${MAX_ALLOCATION_RATIO})`,
	);
	return ratio;
});
session.disconnect();

if (timeRatio > MAX_TIME_RATIO || allocationRatios.some((ratio) => ratio > MAX_ALLOCATION_RATIO)) process.exitCode = 1;
