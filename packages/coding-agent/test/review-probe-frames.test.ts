import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkProbeBase } from "../src/core/review-probe/compare.ts";
import {
	createProbeGuestReplyReader,
	createProbeGuestRequestReader,
	createProbeLivenessReader,
	createProbeReplyReader,
	createProbeRequestReader,
	encodeProbeGuestReply,
	encodeProbeGuestRequest,
	encodeProbeHeartbeat,
	encodeProbeReply,
	encodeProbeRequest,
	ProbeFrameError,
	type ProbeFrameErrorKind,
	type ProbeFrameReader,
	type ProbeGuestReply,
	type ProbeHelperReply,
	type ProbeHelperRequest,
	type ProbeHelperResult,
	type ProbeOpenRecord,
	type ProbeRequestIdentity,
	type ProbeSideRequest,
	probeResultObservation,
} from "../src/core/review-probe/frames.ts";
import { createProbeLayout, probePathComponents } from "../src/core/review-probe/layout.ts";
import { createProbePlan } from "../src/core/review-probe/plan.ts";
import type { ProbeRefusal } from "../src/core/review-probe/runner.ts";
import type { ReviewSnapshotSide } from "../src/core/review-snapshot.ts";

type Outcome = { decoded: unknown } | { error: ProbeFrameErrorKind };

interface Vector {
	name: string;
	hex: string;
	prefix?: string;
	decoded?: unknown;
	error?: ProbeFrameErrorKind;
}

interface Context {
	open?: ProbeOpenRecord;
	request?: ProbeRequestIdentity;
}

interface GeneratorSpec {
	name: string;
	header: Omit<ProbeSideRequest, "files">;
	files: { count: number; size: number }[];
	sha256: string;
	decoded?: { files: number; contentBytes: number };
	error?: ProbeFrameErrorKind;
}

interface VectorFile {
	context?: Context;
	vectors: Vector[];
	generators?: GeneratorSpec[];
}

function load(name: string): VectorFile {
	return JSON.parse(readFileSync(new URL(`./fixtures/review-probe/${name}`, import.meta.url), "utf8"));
}

/** Fixtures spell file contents as hex; the codec uses Buffers. */
function toJson(value: unknown): unknown {
	return JSON.parse(
		JSON.stringify(value, function (this: Record<string, unknown>, key, field: unknown) {
			const raw = this[key];
			return Buffer.isBuffer(raw) ? raw.toString("hex") : field;
		}),
	);
}

function fromJson<T>(value: unknown): T {
	return JSON.parse(JSON.stringify(value), (key, field: unknown) =>
		key === "content" && typeof field === "string" ? Buffer.from(field, "hex") : field,
	);
}

function decode<T>(reader: ProbeFrameReader<T>, chunks: Uint8Array[]): Outcome {
	try {
		const messages: T[] = [];
		for (const chunk of chunks) messages.push(...reader.push(chunk));
		reader.end();
		expect(messages).toHaveLength(1);
		return { decoded: toJson(messages[0]) };
	} catch (error) {
		if (error instanceof ProbeFrameError) return { error: error.kind };
		throw error;
	}
}

function kindOf(action: () => unknown): ProbeFrameErrorKind | undefined {
	try {
		action();
	} catch (error) {
		if (error instanceof ProbeFrameError) return error.kind;
		throw error;
	}
	return undefined;
}

function splits(bytes: Buffer): Uint8Array[][] {
	const cases: Uint8Array[][] = [[bytes]];
	for (let at = 0; at <= bytes.length; at++) cases.push([bytes.subarray(0, at), bytes.subarray(at)]);
	cases.push([...bytes].map((byte) => Uint8Array.of(byte)));
	return cases;
}

interface Channel {
	file: string;
	reader(vector: Vector, context: Context): ProbeFrameReader<unknown>;
	encode(decoded: unknown): Buffer;
}

function openFromPrefix(prefix: string | undefined): ProbeOpenRecord | undefined {
	if (prefix === undefined) return undefined;
	const reader = createProbeRequestReader({ single: true });
	const [message] = reader.push(Buffer.from(prefix, "hex"));
	reader.end();
	if (message?.type !== "open") throw new Error("A prefix must be one open message.");
	return message.record;
}

function required<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("Missing vector context.");
	return value;
}

const channels: Channel[] = [
	{
		file: "vrh1-request.json",
		reader: (vector) => createProbeRequestReader({ single: true, open: openFromPrefix(vector.prefix) }),
		encode: (decoded) => Buffer.concat(encodeProbeRequest(fromJson<ProbeHelperRequest>(decoded))),
	},
	{
		file: "vrh1-result.json",
		reader: (_vector, context) => createProbeReplyReader(required(context.open), { single: true }),
		encode: (decoded) => encodeProbeReply(fromJson<ProbeHelperReply>(decoded)),
	},
	{
		file: "vrh1-liveness.json",
		reader: () => createProbeLivenessReader({ single: true }),
		encode: () => encodeProbeHeartbeat(),
	},
	{
		file: "vrp1-request.json",
		reader: () => createProbeGuestRequestReader({ single: true }),
		encode: (decoded) => Buffer.concat(encodeProbeGuestRequest(fromJson<ProbeSideRequest>(decoded))),
	},
	{
		file: "vrp1-reply.json",
		reader: (_vector, context) => createProbeGuestReplyReader(required(context.request), { single: true }),
		encode: (decoded) => encodeProbeGuestReply(fromJson<ProbeGuestReply>(decoded)),
	},
];

describe.each(channels)("shared vectors: $file", (channel) => {
	const file = load(channel.file);
	const context = file.context ?? {};

	it.each(file.vectors)("$name", (vector) => {
		const bytes = Buffer.from(vector.hex, "hex");
		const expected: Outcome = vector.error ? { error: vector.error } : { decoded: vector.decoded };
		for (const chunks of splits(bytes)) expect(decode(channel.reader(vector, context), chunks)).toEqual(expected);
		if (!vector.error) expect(channel.encode(vector.decoded).toString("hex")).toBe(vector.hex);
	});
});

function uint(bytes: number, value: number): Buffer {
	const buffer = Buffer.alloc(bytes);
	buffer.writeUIntBE(value, 0, bytes);
	return buffer;
}

function short(text: string): Buffer {
	return Buffer.concat([uint(1, text.length), Buffer.from(text, "latin1")]);
}

/** The generator rules from the design doc, built without the codec. */
function generate(spec: GeneratorSpec): Buffer {
	const { header } = spec;
	const count = spec.files.reduce((sum, group) => sum + group.count, 0);
	const parts = [
		Buffer.from("VRP1", "latin1"),
		Buffer.from(header.nonce, "hex"),
		Buffer.from(header.planDigest, "hex"),
		uint(1, header.side === "head" ? 1 : 0),
		short(header.recipeId),
		short(header.fixtureSetId),
		short(header.subject),
		uint(4, header.range.startLine),
		uint(4, header.range.endLine),
		uint(2, count),
	];
	let index = 0;
	for (const { count: groupCount, size } of spec.files) {
		const content = Buffer.alloc(size, 0x61);
		const digest = createHash("sha256").update(content).digest();
		for (let n = 0; n < groupCount; n++) {
			const path = Buffer.from(`f${String(index++).padStart(4, "0")}.swift`, "latin1");
			parts.push(uint(2, path.length), path, uint(4, size), digest, content);
		}
	}
	const body = Buffer.concat(parts);
	return Buffer.concat([uint(4, body.length), body]);
}

/** Deterministic split points (mulberry32), so a failure reproduces. */
function randomSplits(bytes: Buffer, seed: number, count: number): Uint8Array[] {
	let state = seed;
	const next = () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const cuts = Array.from({ length: count }, () => Math.floor(next() * bytes.length)).sort((a, b) => a - b);
	const chunks: Uint8Array[] = [];
	let start = 0;
	for (const cut of [...cuts, bytes.length]) {
		chunks.push(bytes.subarray(start, cut));
		start = cut;
	}
	return chunks;
}

describe("shared boundary generators", () => {
	const { generators = [] } = load("vrp1-request.json");

	it("covers the 8 MiB file, 32 MiB total and 1,024-file boundaries on both sides", () => {
		const mib = 1024 * 1024;
		const shapes = generators.map((spec) => ({
			files: spec.files.reduce((sum, group) => sum + group.count, 0),
			largest: Math.max(...spec.files.map((group) => group.size)),
			total: spec.files.reduce((sum, group) => sum + group.count * group.size, 0),
			valid: spec.error === undefined,
		}));
		expect(shapes).toContainEqual(expect.objectContaining({ files: 1024, valid: true }));
		expect(shapes).toContainEqual(expect.objectContaining({ largest: 8 * mib, valid: true }));
		expect(shapes).toContainEqual(expect.objectContaining({ largest: 8 * mib + 1, valid: false }));
		expect(shapes).toContainEqual(expect.objectContaining({ total: 32 * mib, valid: true }));
		expect(shapes).toContainEqual(expect.objectContaining({ total: 32 * mib + 1, valid: false }));
	});

	it.each(generators)(
		"$name",
		(spec) => {
			const bytes = generate(spec);
			expect(createHash("sha256").update(bytes).digest("hex")).toBe(spec.sha256);
			const chunkings: Uint8Array[][] = [
				[bytes],
				Array.from({ length: Math.ceil(bytes.length / 65536) }, (_, i) =>
					bytes.subarray(i * 65536, (i + 1) * 65536),
				),
				randomSplits(bytes, 1337, 7),
			];
			for (const chunks of chunkings) {
				const reader = createProbeGuestRequestReader({ single: true });
				if (spec.error) {
					expect(
						kindOf(() => {
							for (const chunk of chunks) reader.push(chunk);
							reader.end();
						}),
					).toBe(spec.error);
					continue;
				}
				const messages: ProbeSideRequest[] = [];
				for (const chunk of chunks) messages.push(...reader.push(chunk));
				reader.end();
				expect(messages).toHaveLength(1);
				const [request] = messages;
				expect({
					files: request.files.length,
					contentBytes: request.files.reduce((sum, file) => sum + file.content.length, 0),
				}).toEqual(spec.decoded);
				expect(Buffer.concat(encodeProbeGuestRequest(request)).equals(bytes)).toBe(true);
			}
		},
		60_000,
	);
});

const sha256 = (content: Uint8Array) => createHash("sha256").update(content).digest("hex");
const hexOf = (bytes: number) =>
	fc.uint8Array({ minLength: bytes, maxLength: bytes }).map((value) => Buffer.from(value).toString("hex"));
const u32Arb = fc.tuple(fc.nat(0xffff), fc.nat(0xffff)).map(([high, low]) => high * 0x10000 + low);
const idArb = fc.stringMatching(/^[A-Za-z0-9_-]{1,12}$/);
const sideArb = fc.constantFrom<ReviewSnapshotSide>("base", "head");
const openArb: fc.Arbitrary<ProbeOpenRecord> = fc.record({
	principal: fc.oneof(
		u32Arb.filter((uid) => uid > 0 && uid < 0xffffffff).map((uid) => ({ uid })),
		fc.tuple(u32Arb, u32Arb, u32Arb, u32Arb).map((parts) => ({ sid: `S-1-5-21-${parts.join("-")}` })),
	),
	policyDigest: hexOf(32),
	planDigest: hexOf(32),
	nonces: fc.record({ base: hexOf(16), head: hexOf(16) }).filter(({ base, head }) => base !== head),
	projectId: idArb,
	packId: idArb,
	recipeId: idArb,
	fixtureSetId: idArb,
});

function validPath(path: string) {
	try {
		probePathComponents(path);
		return true;
	} catch {
		return false;
	}
}

/** A valid layout: the first file is the subject, the rest ascend and never alias. */
const filesArb = fc
	.array(
		fc.record({
			path: fc
				.array(fc.stringMatching(/^[A-Za-z][A-Za-z0-9._]{0,5}$/), { minLength: 1, maxLength: 3 })
				.map((parts) => parts.join("/"))
				.filter(validPath),
			content: fc.uint8Array({ maxLength: 48 }),
		}),
		{ minLength: 1, maxLength: 6 },
	)
	.map((candidates) => {
		const add = createProbeLayout();
		const [subject, ...rest] = candidates.filter(({ path }) => add(path));
		rest.sort((a, b) => (a.path < b.path ? -1 : 1));
		return [subject, ...rest].map(({ path, content }) => ({
			path,
			sha256: sha256(content),
			content: Buffer.from(content),
		}));
	});

const requestArb: fc.Arbitrary<ProbeSideRequest> = fc.record({
	side: sideArb,
	nonce: hexOf(16),
	planDigest: hexOf(32),
	recipeId: idArb,
	fixtureSetId: idArb,
	subject: fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,11}$/),
	range: fc
		.tuple(fc.integer({ min: 1, max: 0xfffffff0 }), fc.nat(15))
		.map(([startLine, extra]) => ({ startLine, endLine: startLine + extra })),
	files: filesArb,
});

const rowArb = fc.tuple(fc.boolean(), fc.boolean(), fc.boolean());
function replyArb(identity: ProbeRequestIdentity): fc.Arbitrary<ProbeGuestReply> {
	return fc.oneof(
		fc.tuple(rowArb, rowArb).map((rows) => ({ ...identity, status: "success" as const, rows })),
		fc
			.constantFrom("unsupported" as const, "build" as const, "runtime" as const, "limit" as const)
			.map((status) => ({ ...identity, status })),
	);
}

function forSide(open: ProbeOpenRecord, side: ReviewSnapshotSide): ProbeRequestIdentity {
	return { side, nonce: open.nonces[side], planDigest: open.planDigest };
}

/** One valid message with the reader that must accept it and the encoder that produced it. */
interface Case {
	value: unknown;
	bytes: Buffer;
	reader: () => ProbeFrameReader<unknown>;
	encode: (decoded: never) => Buffer;
}

const requestCase = (message: ProbeHelperRequest, open?: ProbeOpenRecord): Case => ({
	value: message,
	bytes: Buffer.concat(encodeProbeRequest(message)),
	reader: () => createProbeRequestReader({ single: true, open }),
	encode: (decoded: ProbeHelperRequest) => Buffer.concat(encodeProbeRequest(decoded)),
});

const caseArb: fc.Arbitrary<Case> = fc.oneof(
	openArb.map((record) => requestCase({ type: "open", record })),
	fc.tuple(openArb, requestArb).map(([open, request]) =>
		requestCase(
			{
				type: "side",
				request: {
					...request,
					...forSide(open, request.side),
					recipeId: open.recipeId,
					fixtureSetId: open.fixtureSetId,
				},
			},
			open,
		),
	),
	openArb.map((open) => requestCase({ type: "finish" }, open)),
	fc
		.tuple(
			openArb,
			sideArb,
			fc.nat(4),
			fc.constantFrom<ProbeRefusal>("unavailable", "busy", "budget"),
			fc.constantFrom("released" as const, "quarantined" as const),
		)
		.chain(([open, side, pick, reason, outcome]) => {
			const messages: fc.Arbitrary<ProbeHelperReply>[] = [
				fc.constant({ type: "ready" as const }),
				fc.constant({ type: "refused" as const, reason }),
				replyArb(forSide(open, side)).map((reply) => ({
					type: "result" as const,
					lifecycle: "replied" as const,
					reply,
				})),
				fc
					.constantFrom("timeout" as const, "unavailable" as const, "protocol" as const, "cleanup" as const)
					.map((lifecycle) => ({ type: "result" as const, lifecycle })),
				fc.constant({ type: "finished" as const, outcome }),
			];
			return messages[pick].map(
				(message): Case => ({
					value: message,
					bytes: encodeProbeReply(message),
					reader: () => createProbeReplyReader(open, { single: true }),
					encode: (decoded: ProbeHelperReply) => encodeProbeReply(decoded),
				}),
			);
		}),
	requestArb.map(
		(request): Case => ({
			value: request,
			bytes: Buffer.concat(encodeProbeGuestRequest(request)),
			reader: () => createProbeGuestRequestReader({ single: true }),
			encode: (decoded: ProbeSideRequest) => Buffer.concat(encodeProbeGuestRequest(decoded)),
		}),
	),
	fc
		.tuple(sideArb, hexOf(16), hexOf(32))
		.chain(([side, nonce, planDigest]) => replyArb({ side, nonce, planDigest }))
		.map(
			(reply): Case => ({
				value: reply,
				bytes: encodeProbeGuestReply(reply),
				reader: () => createProbeGuestReplyReader(reply, { single: true }),
				encode: (decoded: ProbeGuestReply) => encodeProbeGuestReply(decoded),
			}),
		),
	fc.constant<Case>({
		value: "heartbeat",
		bytes: encodeProbeHeartbeat(),
		reader: () => createProbeLivenessReader({ single: true }),
		encode: () => encodeProbeHeartbeat(),
	}),
);

function chunked(bytes: Buffer, cuts: number[]): Uint8Array[] {
	const points = cuts.map((cut) => cut % (bytes.length + 1)).sort((a, b) => a - b);
	const chunks: Uint8Array[] = [];
	let start = 0;
	for (const point of [...points, bytes.length]) {
		chunks.push(bytes.subarray(start, point));
		start = point;
	}
	return chunks;
}

/** Strictness: input either decodes to a message that re-encodes to the same bytes, or is a frame error. */
function rejectsOrRoundTrips(item: Case, bytes: Buffer) {
	const reader = item.reader();
	let messages: unknown[];
	try {
		messages = reader.push(bytes);
		reader.end();
	} catch (error) {
		expect(error).toBeInstanceOf(ProbeFrameError);
		return;
	}
	expect(messages).toHaveLength(1);
	expect(item.encode(messages[0] as never).equals(bytes)).toBe(true);
}

describe("codec properties", () => {
	it("decodes every valid message to its value however the input is split", () => {
		fc.assert(
			fc.property(caseArb, fc.array(fc.nat(), { maxLength: 6 }), (item, cuts) => {
				expect(decode(item.reader(), chunked(item.bytes, cuts))).toEqual({ decoded: toJson(item.value) });
			}),
		);
	});

	it("reports every proper prefix as truncated", () => {
		fc.assert(
			fc.property(caseArb, fc.nat(), (item, at) => {
				const prefix = item.bytes.subarray(0, at % item.bytes.length);
				expect(decode(item.reader(), [prefix])).toEqual({ error: "truncated" });
			}),
		);
	});

	it("reports any byte after a complete message as trailing", () => {
		fc.assert(
			fc.property(caseArb, fc.nat(255), (item, extra) => {
				expect(decode(item.reader(), [Buffer.concat([item.bytes, Buffer.of(extra)])])).toEqual({
					error: "trailing",
				});
			}),
		);
	});

	it("accepts a changed byte only as another canonical message", () => {
		fc.assert(
			fc.property(caseArb, fc.nat(), fc.integer({ min: 1, max: 255 }), (item, at, mask) => {
				const bytes = Buffer.from(item.bytes);
				bytes[at % bytes.length] ^= mask;
				rejectsOrRoundTrips(item, bytes);
			}),
		);
	});

	it("rejects or canonically decodes arbitrary bytes", () => {
		fc.assert(
			fc.property(caseArb, fc.uint8Array({ maxLength: 160 }), (item, bytes) => {
				rejectsOrRoundTrips(item, Buffer.from(bytes));
			}),
		);
	});
});

describe("codec edges", () => {
	const open: ProbeOpenRecord = {
		principal: { uid: 501 },
		policyDigest: sha256(Buffer.from("policy")),
		planDigest: sha256(Buffer.from("plan")),
		nonces: { base: "0a".repeat(16), head: "0b".repeat(16) },
		projectId: "example",
		packId: "swift-linux-1",
		recipeId: "swift-decode",
		fixtureSetId: "provider-id",
	};
	const content = Buffer.from("struct ProviderRecord {}\n");
	const file = (path: string, bytes = content) => ({ path, sha256: sha256(bytes), content: bytes });
	const side: ProbeSideRequest = {
		...forSide(open, "base"),
		recipeId: open.recipeId,
		fixtureSetId: open.fixtureSetId,
		subject: "ProviderRecord",
		range: { startLine: 1, endLine: 1 },
		files: [file("Sources/ProviderRecord.swift"), file("Sources/A.swift"), file("Sources/B.swift")],
	};

	it("returns side contents by reference instead of copying them", () => {
		const chunks = encodeProbeRequest({ type: "side", request: side });
		for (const { content: bytes } of side.files) expect(chunks).toContain(bytes);
	});

	it.each([
		[
			"equal nonces",
			() =>
				encodeProbeRequest({
					type: "open",
					record: { ...open, nonces: { base: "0a".repeat(16), head: "0a".repeat(16) } },
				}),
			"field",
		],
		["UID 0", () => encodeProbeRequest({ type: "open", record: { ...open, principal: { uid: 0 } } }), "field"],
		[
			"uppercase digest",
			() => encodeProbeRequest({ type: "open", record: { ...open, policyDigest: open.policyDigest.toUpperCase() } }),
			"field",
		],
		[
			"81-byte project ID",
			() => encodeProbeRequest({ type: "open", record: { ...open, projectId: "p".repeat(81) } }),
			"length",
		],
		["no files", () => encodeProbeGuestRequest({ ...side, files: [] }), "length"],
		[
			"descending support files",
			() => encodeProbeGuestRequest({ ...side, files: [side.files[0], side.files[2], side.files[1]] }),
			"order",
		],
		[
			"case-fold alias",
			() =>
				encodeProbeGuestRequest({
					...side,
					files: [side.files[0], file("Sources/A.swift"), file("Sources/a.swift")],
				}),
			"order",
		],
		["parent component", () => encodeProbeGuestRequest({ ...side, files: [file("Sources/../A.swift")] }), "field"],
		[
			"stale SHA-256",
			() =>
				encodeProbeGuestRequest({ ...side, files: [{ ...side.files[0], sha256: sha256(Buffer.from("other")) }] }),
			"digest",
		],
		[
			"8 MiB + 1 file",
			() =>
				encodeProbeGuestRequest({ ...side, files: [file("Sources/Big.swift", Buffer.alloc(8 * 1024 * 1024 + 1))] }),
			"length",
		],
		[
			"end line before start line",
			() => encodeProbeGuestRequest({ ...side, range: { startLine: 2, endLine: 1 } }),
			"field",
		],
		[
			"rows on a failed reply",
			() =>
				encodeProbeGuestReply({
					...forSide(open, "base"),
					status: "build",
					rows: [
						[true, true, false],
						[true, true, false],
					],
				} as never),
			"field",
		],
		[
			"non-boolean row",
			() =>
				encodeProbeGuestReply({
					...forSide(open, "base"),
					status: "success",
					rows: [
						[1, 1, 0],
						[1, 1, 0],
					],
				} as never),
			"field",
		],
		["unknown refusal", () => encodeProbeReply({ type: "refused", reason: "later" } as never), "field"],
	] as const)("encoder rejects %s", (_name, action, kind) => {
		expect(kindOf(action)).toBe(kind);
	});

	it("rejects a side before any open record, and a second open record, as sequence errors", () => {
		const openBytes = Buffer.concat(encodeProbeRequest({ type: "open", record: open }));
		const sideBytes = Buffer.concat(encodeProbeRequest({ type: "side", request: side }));
		expect(kindOf(() => createProbeRequestReader().push(sideBytes))).toBe("sequence");
		expect(kindOf(() => createProbeRequestReader({ open }).push(openBytes))).toBe("sequence");
		const stream = createProbeRequestReader();
		expect(stream.push(Buffer.concat([openBytes, sideBytes]))).toHaveLength(2);
		expect(kindOf(() => stream.push(openBytes))).toBe("sequence");
		// A failed reader stays failed.
		expect(kindOf(() => stream.push(Buffer.from([3])))).toBe("sequence");
	});
});

describe("result observations", () => {
	const digest = (value: string) => sha256(Buffer.from(value));
	const plan = createProbePlan({
		selector: {
			path: "Sources/ProviderRecord.swift",
			base: { startLine: 3, endLine: 18 },
			head: { startLine: 4, endLine: 20 },
			subject: "ProviderRecord",
			recipe: "swift-decode",
			fixture: "provider-id",
		},
		runId: "run-1",
		round: 1,
		passId: 2,
		trustedRoot: "/review/example",
		hunkId: "hunk-1",
		snapshot: { baseTree: "a".repeat(40), headTree: "b".repeat(40) },
		baseBlob: "e".repeat(40),
		headBlob: "f".repeat(40),
		digests: {
			policy: digest("policy"),
			pack: digest("pack"),
			image: digest("image"),
			adapter: digest("adapter"),
			recipe: digest("recipe"),
			environment: digest("environment"),
			fixture: digest("fixture"),
			dependencies: digest("dependencies"),
			limits: digest("limits"),
			baseInput: digest("base"),
			headInput: digest("head"),
		},
		recipe: {
			id: "swift-decode",
			fixture: "provider-id",
			scope: "linux-slice",
			primary: { inputDigest: digest("example-ci"), expected: true },
			positive: { inputDigest: digest("local"), expected: true },
			negative: { inputDigest: digest("bad name"), expected: false },
		},
	});
	const open: ProbeOpenRecord = {
		principal: { uid: 501 },
		policyDigest: plan.digests.policy,
		planDigest: plan.digest,
		nonces: plan.nonces,
		projectId: "example",
		packId: "swift-linux-1",
		recipeId: plan.recipe.id,
		fixtureSetId: plan.recipe.fixture,
	};
	const identity = (side: ReviewSnapshotSide) => forSide(open, side);

	/** What Volt sees: a result decoded from fd 4 bytes, not a hand-built object. */
	function received(message: ProbeHelperReply): ProbeHelperResult {
		const reader = createProbeReplyReader(open, { single: true });
		const [decoded] = reader.push(encodeProbeReply(message));
		reader.end();
		if (decoded?.type !== "result") throw new Error("Expected a result.");
		return decoded;
	}

	const valid = [
		[true, true, false],
		[true, true, false],
	] as const;
	const inconclusive = (reason: string) => ({ kind: "inconclusive", reason, advisory: true });

	it("maps a successful baseline to the five-field observation compare.ts accepts", () => {
		const observation = probeResultObservation(
			received({
				type: "result",
				lifecycle: "replied",
				reply: { ...identity("base"), status: "success", rows: valid },
			}),
			"base",
			open,
		);
		expect(observation).toStrictEqual({ status: "success", ...identity("base"), rows: valid });
		const base = checkProbeBase(plan, observation);
		if (base.kind !== "ready") throw new Error("Expected a valid baseline");
		const head = probeResultObservation(
			received({
				type: "result",
				lifecycle: "replied",
				reply: {
					...identity("head"),
					status: "success",
					rows: [
						[false, true, false],
						[false, true, false],
					],
				},
			}),
			"head",
			open,
		);
		expect(base.compareHead(head)).toMatchObject({ kind: "difference", primary: [true, false] });
	});

	it.each([
		["unsupported", "unsupported"],
		["build", "build"],
		["runtime", "runtime"],
		["limit", "budget"],
	] as const)("maps guest status %s to the %s stop", (status, reason) => {
		const observation = probeResultObservation(
			received({ type: "result", lifecycle: "replied", reply: { ...identity("base"), status } }),
			"base",
			open,
		);
		expect(observation).toStrictEqual({ status, ...identity("base") });
		expect(checkProbeBase(plan, observation)).toStrictEqual(inconclusive(reason));
	});

	it.each([
		["timeout", "budget"],
		["unavailable", "unavailable"],
		["protocol", "protocol"],
		["cleanup", "cleanup"],
	] as const)("maps lifecycle %s to the %s stop with the request identity", (lifecycle, reason) => {
		for (const side of ["base", "head"] as const) {
			const observation = probeResultObservation(received({ type: "result", lifecycle }), side, open);
			expect(observation).toStrictEqual({ status: lifecycle, ...identity(side) });
		}
		const observation = probeResultObservation(received({ type: "result", lifecycle }), "base", open);
		expect(checkProbeBase(plan, observation)).toStrictEqual(inconclusive(reason));
	});

	it("rejects a reply for the other side as an identity error", () => {
		const result = received({
			type: "result",
			lifecycle: "replied",
			reply: { ...identity("head"), status: "build" },
		});
		expect(kindOf(() => probeResultObservation(result, "base", open))).toBe("identity");
	});
});
