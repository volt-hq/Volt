import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { ReviewSnapshotLineRange, ReviewSnapshotSide } from "../review-snapshot.ts";
import type { ProbeObservation, ProbeRow } from "./compare.ts";
import { createProbeLayout, probePathComponents } from "./layout.ts";
import type { ProbeRefusal } from "./runner.ts";

/**
 * Wire codec for the review probe helper transport: `VRH1` between Volt and the helper (fd 3 requests,
 * fd 4 replies, fd 5 liveness) and `VRP1` between the helper and the guest. Pure functions only; the
 * fd 3 reader checks each tag against its open record, and the rest of the transport, message sequence
 * and deadlines belong to the runner. See "Helper transport" in
 * docs/execution-sandboxes-design.md for the byte layout, decoding order and error classes.
 */

/** The closed error set shared with the native helper, brokers and guest supervisor. */
export type ProbeFrameErrorKind =
	| "truncated"
	| "trailing"
	| "length"
	| "magic"
	| "field"
	| "order"
	| "digest"
	| "identity"
	| "sequence";

/** A frame violation. The message is fixed per class and never contains input bytes. */
export class ProbeFrameError extends Error {
	readonly kind: ProbeFrameErrorKind;

	constructor(kind: ProbeFrameErrorKind) {
		super(`Invalid review probe frame (${kind}).`);
		this.name = "ProbeFrameError";
		this.kind = kind;
	}
}

/** The `VRH1` open record. Digests and nonces are lowercase hex (64 and 32 characters). */
export interface ProbeOpenRecord {
	readonly principal: { readonly uid: number } | { readonly sid: string };
	readonly policyDigest: string;
	readonly planDigest: string;
	readonly nonces: Readonly<Record<ReviewSnapshotSide, string>>;
	readonly projectId: string;
	readonly packId: string;
	readonly recipeId: string;
	readonly fixtureSetId: string;
}

/** The 53-byte `VRP1` identity shared by a side request and its reply. */
export interface ProbeRequestIdentity {
	readonly side: ReviewSnapshotSide;
	readonly nonce: string;
	readonly planDigest: string;
}

export interface ProbeFrameFile {
	readonly path: string;
	readonly sha256: string;
	readonly content: Buffer;
}

/** One `VRP1` side request. The first file is the subject; the rest ascend bytewise by path. */
export interface ProbeSideRequest extends ProbeRequestIdentity {
	readonly recipeId: string;
	readonly fixtureSetId: string;
	readonly subject: string;
	readonly range: Readonly<ReviewSnapshotLineRange>;
	readonly files: readonly ProbeFrameFile[];
}

export type ProbeGuestStatus = "success" | "unsupported" | "build" | "runtime" | "limit";

/** The fixed 60-byte guest reply. Rows exist only on success; on the wire they are zero otherwise. */
export type ProbeGuestReply = ProbeRequestIdentity &
	(
		| { readonly status: "success"; readonly rows: readonly [ProbeRow, ProbeRow] }
		| { readonly status: Exclude<ProbeGuestStatus, "success"> }
	);

/** Volt to helper, fd 3. */
export type ProbeHelperRequest =
	| { readonly type: "open"; readonly record: ProbeOpenRecord }
	| { readonly type: "side"; readonly request: ProbeSideRequest }
	| { readonly type: "finish" };

/** Lifecycle byte of a `result`: only `replied` carries a guest reply. */
export type ProbeLifecycle = "replied" | "timeout" | "unavailable" | "protocol" | "cleanup";

export type ProbeHelperResult =
	| { readonly type: "result"; readonly lifecycle: "replied"; readonly reply: ProbeGuestReply }
	| { readonly type: "result"; readonly lifecycle: Exclude<ProbeLifecycle, "replied"> };

/** Helper to Volt, fd 4. Every message has a fixed length. */
export type ProbeHelperReply =
	| { readonly type: "ready" }
	| { readonly type: "refused"; readonly reason: ProbeRefusal }
	| ProbeHelperResult
	| { readonly type: "finished"; readonly outcome: "released" | "quarantined" };

const MIB = 1024 * 1024;
const MAX_OPEN_BYTES = 1024;
const MAX_REQUEST_BYTES = 36 * MIB;
const MAX_FILES = 1024;
const MAX_PATH_BYTES = 1024;
const MAX_FILE_BYTES = 8 * MIB;
const MAX_CONTENT_BYTES = 32 * MIB;
const MAX_ID_BYTES = 80;
const MAX_SID_BYTES = 52;
const IDENTITY_BYTES = 53;
const REPLY_BYTES = 60;

const TAG_OPEN = 0x01;
const TAG_SIDE = 0x02;
const TAG_FINISH = 0x03;
const TAG_READY = 0x11;
const TAG_REFUSED = 0x12;
const TAG_RESULT = 0x21;
const TAG_FINISHED = 0x31;
const HEARTBEAT = 0x2e;
const VRH1 = Buffer.from("VRH1", "latin1");
const VRP1 = Buffer.from("VRP1", "latin1");

const SIDES = ["base", "head"] as const;
const STATUSES = ["success", "unsupported", "build", "runtime", "limit"] as const;
const LIFECYCLES = ["replied", "timeout", "unavailable", "protocol", "cleanup"] as const;
/** Wire codes 1 to 3. */
const REFUSALS = ["unavailable", "busy", "budget"] as const;
const OUTCOMES = ["released", "quarantined"] as const;

const ID = /^[A-Za-z0-9_-]+$/;
const SUBJECT = /^[A-Za-z_][A-Za-z0-9_]*$/;
// The policy's pattern; each subauthority must also fit 32 bits.
const SID = /^S-1-5-21(?:-(?:0|[1-9][0-9]{0,9})){4}$/;

function fail(kind: ProbeFrameErrorKind): never {
	throw new ProbeFrameError(kind);
}

function check(valid: boolean, kind: ProbeFrameErrorKind): asserts valid {
	if (!valid) fail(kind);
}

/** Length first (`length`), then characters (`field`). Accepted names are ASCII, so characters are bytes. */
function checkName(value: unknown, pattern: RegExp, max: number): asserts value is string {
	check(typeof value === "string", "field");
	check(value.length > 0 && value.length <= max, "length");
	check(pattern.test(value), "field");
}

function checkSid(value: unknown): asserts value is string {
	checkName(value, SID, MAX_SID_BYTES);
	check(
		value
			.split("-")
			.slice(4)
			.every((part) => Number(part) <= 0xffffffff),
		"field",
	);
}

function checkUid(value: unknown): asserts value is number {
	check(typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 0xfffffffe, "field");
}

function checkLines(start: unknown, end: unknown): asserts start is number {
	check(typeof start === "number" && Number.isInteger(start) && start >= 1 && start <= 0xffffffff, "field");
	check(typeof end === "number" && Number.isInteger(end) && end >= start && end <= 0xffffffff, "field");
}

function hexBytes(value: unknown, bytes: number): Buffer {
	check(typeof value === "string" && value.length === bytes * 2 && /^[0-9a-f]+$/.test(value), "field");
	return Buffer.from(value, "hex");
}

function nameBytes(value: unknown, pattern: RegExp, max: number): Buffer {
	checkName(value, pattern, max);
	const bytes = Buffer.alloc(1 + value.length);
	bytes[0] = value.length;
	bytes.write(value, 1, "latin1");
	return bytes;
}

function sideCode(side: unknown): number {
	const code = SIDES.indexOf(side as ReviewSnapshotSide);
	check(code >= 0, "field");
	return code;
}

/**
 * Path rules for one request: export layout syntax (`field`), then strictly ascending bytewise after the
 * subject and no duplicate or alias on a case-insensitive guest (`order`). Accepted paths are ASCII.
 */
function createPathCheck(): (path: string) => void {
	const add = createProbeLayout();
	let previous: string | undefined;
	let index = 0;
	return (path) => {
		try {
			probePathComponents(path);
		} catch {
			fail("field");
		}
		if (index++ > 0) {
			check(previous === undefined || previous < path, "order");
			previous = path;
		}
		check(add(path), "order");
	};
}

/** Content length checks shared by both directions; the running total is the caller's. */
function checkContentLength(length: number, total: number) {
	check(length <= MAX_FILE_BYTES, "length");
	check(total + length <= MAX_CONTENT_BYTES, "length");
}

function sha256(content: Buffer): Buffer {
	return createHash("sha256").update(content).digest();
}

function identityBytes(identity: ProbeRequestIdentity): Buffer {
	const bytes = Buffer.alloc(IDENTITY_BYTES);
	VRP1.copy(bytes, 0);
	hexBytes(identity.nonce, 16).copy(bytes, 4);
	hexBytes(identity.planDigest, 32).copy(bytes, 20);
	bytes[52] = sideCode(identity.side);
	return bytes;
}

function rowBytes(rows: unknown): Buffer {
	check(Array.isArray(rows) && rows.length === 2, "field");
	const bytes = Buffer.alloc(6);
	rows.forEach((row: unknown, r) => {
		check(Array.isArray(row) && row.length === 3, "field");
		row.forEach((bit: unknown, i) => {
			check(typeof bit === "boolean", "field");
			bytes[r * 3 + i] = bit ? 1 : 0;
		});
	});
	return bytes;
}

function encodeOpen(record: ProbeOpenRecord): Buffer {
	const { principal } = record;
	check(typeof principal === "object" && principal !== null, "field");
	let who: Buffer;
	if ("uid" in principal && !("sid" in principal)) {
		checkUid(principal.uid);
		who = Buffer.alloc(5);
		who.writeUInt32BE(principal.uid, 1);
	} else if ("sid" in principal && !("uid" in principal)) {
		checkSid(principal.sid);
		who = Buffer.concat([Buffer.from([1]), nameBytes(principal.sid, SID, MAX_SID_BYTES)]);
	} else {
		fail("field");
	}
	const base = hexBytes(record.nonces.base, 16);
	const head = hexBytes(record.nonces.head, 16);
	check(!base.equals(head), "field");
	const body = Buffer.concat([
		VRH1,
		who,
		hexBytes(record.policyDigest, 32),
		hexBytes(record.planDigest, 32),
		base,
		head,
		...[record.projectId, record.packId, record.recipeId, record.fixtureSetId].map((id) =>
			nameBytes(id, ID, MAX_ID_BYTES),
		),
	]);
	// At most 478 bytes; the cap only bounds a reader.
	const frame = Buffer.alloc(3 + body.length);
	frame[0] = TAG_OPEN;
	frame.writeUInt16BE(body.length, 1);
	body.copy(frame, 3);
	return frame;
}

/**
 * Encode one `VRP1` request, size field first. File contents are returned by reference, not copied;
 * each file's SHA-256 is recomputed and must equal the supplied one.
 */
export function encodeProbeGuestRequest(request: ProbeSideRequest): Buffer[] {
	const head = [
		identityBytes(request),
		nameBytes(request.recipeId, ID, MAX_ID_BYTES),
		nameBytes(request.fixtureSetId, ID, MAX_ID_BYTES),
		nameBytes(request.subject, SUBJECT, MAX_ID_BYTES),
	];
	const { startLine, endLine } = request.range;
	checkLines(startLine, endLine);
	const { files } = request;
	check(Array.isArray(files), "field");
	check(files.length > 0 && files.length <= MAX_FILES, "length");
	const fixed = Buffer.alloc(10);
	fixed.writeUInt32BE(startLine, 0);
	fixed.writeUInt32BE(endLine, 4);
	fixed.writeUInt16BE(files.length, 8);
	head.push(fixed);
	const checkPath = createPathCheck();
	const chunks: Buffer[] = [];
	let total = 0;
	for (const { path, sha256: digest, content } of files) {
		check(typeof path === "string" && path.length > 0 && path.length <= MAX_PATH_BYTES, "length");
		checkPath(path);
		check(Buffer.isBuffer(content), "field");
		checkContentLength(content.length, total);
		total += content.length;
		const expected = hexBytes(digest, 32);
		check(sha256(content).equals(expected), "digest");
		const header = Buffer.alloc(2 + path.length + 4 + 32);
		header.writeUInt16BE(path.length, 0);
		header.write(path, 2, "latin1");
		header.writeUInt32BE(content.length, 2 + path.length);
		expected.copy(header, 6 + path.length);
		chunks.push(header, content);
	}
	let size = 0;
	for (const chunk of [...head, ...chunks]) size += chunk.length;
	const prefix = Buffer.alloc(4);
	prefix.writeUInt32BE(size, 0);
	return [Buffer.concat([prefix, ...head]), ...chunks];
}

/** Encode one fd 3 message. A side request returns its file contents by reference. */
export function encodeProbeRequest(message: ProbeHelperRequest): Buffer[] {
	switch (message.type) {
		case "open":
			return [encodeOpen(message.record)];
		case "side":
			return [Buffer.from([TAG_SIDE]), ...encodeProbeGuestRequest(message.request)];
		case "finish":
			return [Buffer.from([TAG_FINISH])];
		default:
			return fail("field");
	}
}

/** Encode the fixed 60-byte guest reply. */
export function encodeProbeGuestReply(reply: ProbeGuestReply): Buffer {
	const status = STATUSES.indexOf(reply.status);
	check(status >= 0, "field");
	const rows = reply.status === "success" ? rowBytes(reply.rows) : Buffer.alloc(6);
	check(reply.status === "success" || !("rows" in reply), "field");
	return Buffer.concat([identityBytes(reply), Buffer.from([status]), rows]);
}

/** Encode one fixed-length fd 4 message. */
export function encodeProbeReply(message: ProbeHelperReply): Buffer {
	switch (message.type) {
		case "ready":
			return Buffer.from([TAG_READY]);
		case "refused": {
			const code = REFUSALS.indexOf(message.reason);
			check(code >= 0, "field");
			return Buffer.from([TAG_REFUSED, code + 1]);
		}
		case "result": {
			const lifecycle = LIFECYCLES.indexOf(message.lifecycle);
			check(lifecycle >= 0, "field");
			if (message.lifecycle === "replied")
				return Buffer.concat([Buffer.from([TAG_RESULT, 0]), encodeProbeGuestReply(message.reply)]);
			check(!("reply" in message), "field");
			return Buffer.concat([Buffer.from([TAG_RESULT, lifecycle]), Buffer.alloc(REPLY_BYTES)]);
		}
		case "finished": {
			const outcome = OUTCOMES.indexOf(message.outcome);
			check(outcome >= 0, "field");
			return Buffer.from([TAG_FINISHED, outcome]);
		}
		default:
			return fail("field");
	}
}

/** One fd 5 liveness byte. */
export function encodeProbeHeartbeat(): Buffer {
	return Buffer.from([HEARTBEAT]);
}

/** A parser yields the byte count it needs next and resumes with exactly that many bytes. */
type Parser<T> = Generator<number, T, Buffer>;

/** Bytes left in a declared frame; unbounded for fixed-length messages. */
interface Frame {
	remaining: number;
}

type IdentityContext = { readonly open: ProbeOpenRecord } | { readonly request: ProbeRequestIdentity } | undefined;

function* take(length: number): Parser<Buffer> {
	return yield length;
}

/** One field: it must fit in its declared frame before any byte of it is read. */
function* field(frame: Frame, length: number): Parser<Buffer> {
	check(length <= frame.remaining, "length");
	frame.remaining -= length;
	return yield length;
}

function* u8(frame: Frame): Parser<number> {
	return (yield* field(frame, 1))[0];
}

function* u16(frame: Frame): Parser<number> {
	return (yield* field(frame, 2)).readUInt16BE(0);
}

function* u32(frame: Frame): Parser<number> {
	return (yield* field(frame, 4)).readUInt32BE(0);
}

function* name(frame: Frame, pattern: RegExp, max: number): Parser<string> {
	const length = yield* u8(frame);
	check(length > 0 && length <= max, "length");
	const value = (yield* field(frame, length)).toString("latin1");
	check(pattern.test(value), "field");
	return value;
}

function* parseIdentity(frame: Frame, context: IdentityContext): Parser<ProbeRequestIdentity> {
	check((yield* field(frame, 4)).equals(VRP1), "magic");
	const nonce = (yield* field(frame, 16)).toString("hex");
	const planDigest = (yield* field(frame, 32)).toString("hex");
	const code = yield* u8(frame);
	check(code < SIDES.length, "field");
	const side = SIDES[code];
	if (context && "open" in context) {
		check(planDigest === context.open.planDigest && nonce === context.open.nonces[side], "identity");
	} else if (context) {
		const { request } = context;
		check(planDigest === request.planDigest && side === request.side && nonce === request.nonce, "identity");
	}
	return { side, nonce, planDigest };
}

function* parseOpen(): Parser<ProbeOpenRecord> {
	const length = (yield* take(2)).readUInt16BE(0);
	check(length <= MAX_OPEN_BYTES, "length");
	const frame = { remaining: length };
	check((yield* field(frame, 4)).equals(VRH1), "magic");
	const kind = yield* u8(frame);
	let principal: ProbeOpenRecord["principal"];
	if (kind === 0) {
		const uid = yield* u32(frame);
		checkUid(uid);
		principal = { uid };
	} else {
		check(kind === 1, "field");
		const sid = yield* name(frame, SID, MAX_SID_BYTES);
		checkSid(sid);
		principal = { sid };
	}
	const policyDigest = (yield* field(frame, 32)).toString("hex");
	const planDigest = (yield* field(frame, 32)).toString("hex");
	const base = (yield* field(frame, 16)).toString("hex");
	const head = (yield* field(frame, 16)).toString("hex");
	check(base !== head, "field");
	const projectId = yield* name(frame, ID, MAX_ID_BYTES);
	const packId = yield* name(frame, ID, MAX_ID_BYTES);
	const recipeId = yield* name(frame, ID, MAX_ID_BYTES);
	const fixtureSetId = yield* name(frame, ID, MAX_ID_BYTES);
	check(frame.remaining === 0, "length");
	return {
		principal,
		policyDigest,
		planDigest,
		nonces: { base, head },
		projectId,
		packId,
		recipeId,
		fixtureSetId,
	};
}

/** A `VRP1` request, size field first. With an open record, its identity and IDs must match it. */
function* parseGuestRequest(open: ProbeOpenRecord | undefined): Parser<ProbeSideRequest> {
	const size = (yield* take(4)).readUInt32BE(0);
	check(size <= MAX_REQUEST_BYTES, "length");
	const frame = { remaining: size };
	const identity = yield* parseIdentity(frame, open && { open });
	const recipeId = yield* name(frame, ID, MAX_ID_BYTES);
	check(!open || recipeId === open.recipeId, "identity");
	const fixtureSetId = yield* name(frame, ID, MAX_ID_BYTES);
	check(!open || fixtureSetId === open.fixtureSetId, "identity");
	const subject = yield* name(frame, SUBJECT, MAX_ID_BYTES);
	const startLine = yield* u32(frame);
	check(startLine >= 1, "field");
	const endLine = yield* u32(frame);
	check(endLine >= startLine, "field");
	const count = yield* u16(frame);
	check(count > 0 && count <= MAX_FILES, "length");
	const checkPath = createPathCheck();
	const files: ProbeFrameFile[] = [];
	let total = 0;
	for (let index = 0; index < count; index++) {
		const pathLength = yield* u16(frame);
		check(pathLength > 0 && pathLength <= MAX_PATH_BYTES, "length");
		const path = (yield* field(frame, pathLength)).toString("latin1");
		checkPath(path);
		const length = yield* u32(frame);
		checkContentLength(length, total);
		check(32 + length <= frame.remaining, "length");
		total += length;
		const digest = yield* field(frame, 32);
		// Allocated by the reader only now that the length passed every check.
		const content = yield* field(frame, length);
		check(sha256(content).equals(digest), "digest");
		files.push({ path, sha256: digest.toString("hex"), content });
	}
	check(frame.remaining === 0, "length");
	return { ...identity, recipeId, fixtureSetId, subject, range: { startLine, endLine }, files };
}

function* parseGuestReply(frame: Frame, context: IdentityContext): Parser<ProbeGuestReply> {
	const identity = yield* parseIdentity(frame, context);
	const code = yield* u8(frame);
	check(code < STATUSES.length, "field");
	const status = STATUSES[code];
	const bits: boolean[] = [];
	for (let index = 0; index < 6; index++) {
		const bit = yield* u8(frame);
		check(bit === 0 || (bit === 1 && status === "success"), "field");
		bits.push(bit === 1);
	}
	if (status !== "success") return { ...identity, status };
	return {
		...identity,
		status,
		rows: [
			[bits[0], bits[1], bits[2]],
			[bits[3], bits[4], bits[5]],
		],
	};
}

function* parseHelperRequest(state: { open?: ProbeOpenRecord }): Parser<ProbeHelperRequest> {
	const tag = (yield* take(1))[0];
	switch (tag) {
		case TAG_OPEN: {
			// The reader keeps one open record as the context of every side.
			check(state.open === undefined, "sequence");
			const record = yield* parseOpen();
			state.open = record;
			return { type: "open", record };
		}
		case TAG_SIDE: {
			const { open } = state;
			check(open !== undefined, "sequence");
			return { type: "side", request: yield* parseGuestRequest(open) };
		}
		case TAG_FINISH:
			check(state.open !== undefined, "sequence");
			return { type: "finish" };
		default:
			return fail("field");
	}
}

function* parseHelperReply(open: ProbeOpenRecord): Parser<ProbeHelperReply> {
	const frame = { remaining: Number.POSITIVE_INFINITY };
	const tag = yield* u8(frame);
	switch (tag) {
		case TAG_READY:
			return { type: "ready" };
		case TAG_REFUSED: {
			const code = yield* u8(frame);
			check(code >= 1 && code <= REFUSALS.length, "field");
			return { type: "refused", reason: REFUSALS[code - 1] };
		}
		case TAG_RESULT: {
			const code = yield* u8(frame);
			check(code < LIFECYCLES.length, "field");
			const lifecycle = LIFECYCLES[code];
			if (lifecycle === "replied") {
				return { type: "result", lifecycle, reply: yield* parseGuestReply(frame, { open }) };
			}
			check(
				(yield* field(frame, REPLY_BYTES)).every((byte) => byte === 0),
				"field",
			);
			return { type: "result", lifecycle };
		}
		case TAG_FINISHED: {
			const code = yield* u8(frame);
			check(code < OUTCOMES.length, "field");
			return { type: "finished", outcome: OUTCOMES[code] };
		}
		default:
			return fail("field");
	}
}

function* parseHeartbeat(): Parser<"heartbeat"> {
	check((yield* take(1))[0] === HEARTBEAT, "field");
	return "heartbeat";
}

export interface ProbeFrameReader<T> {
	/** Messages completed by this chunk. Throws the first violation; the reader then stays failed. */
	push(chunk: Uint8Array): T[];
	/** End of input: `truncated` inside a message, or in single mode before its message completes. */
	end(): void;
}

export interface ProbeReaderOptions {
	/** Accept exactly one message; any later byte is `trailing` and is not interpreted. */
	readonly single?: boolean;
}

/** Drive one parser per message. Fields arrive whole however the input is split, so the outcome never depends on chunking. */
function createReader<T>(parse: () => Parser<T>, single: boolean): ProbeFrameReader<T> {
	let parser: Parser<T> | undefined;
	let target = Buffer.alloc(0);
	let filled = 0;
	let completed = 0;
	let ended = false;
	let failed = false;
	let failure: unknown;

	function advance(active: Parser<T>, input: Buffer | undefined, out: T[]) {
		let step = input ? active.next(input) : active.next();
		while (!step.done && step.value === 0) step = active.next(Buffer.alloc(0));
		if (step.done) {
			out.push(step.value);
			parser = undefined;
			completed++;
			return;
		}
		target = Buffer.alloc(step.value);
		filled = 0;
	}

	function guard<R>(action: () => R): R {
		if (failed) throw failure;
		try {
			return action();
		} catch (error) {
			failed = true;
			failure = error;
			parser = undefined;
			throw error;
		}
	}

	return {
		push(chunk) {
			return guard(() => {
				check(!ended, "trailing");
				const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
				const out: T[] = [];
				let offset = 0;
				while (offset < bytes.length) {
					if (!parser) {
						check(!single || completed === 0, "trailing");
						parser = parse();
						advance(parser, undefined, out);
						continue;
					}
					const count = Math.min(target.length - filled, bytes.length - offset);
					bytes.copy(target, filled, offset, offset + count);
					filled += count;
					offset += count;
					if (filled === target.length) advance(parser, target, out);
				}
				return out;
			});
		},
		end() {
			guard(() => {
				ended = true;
				check(parser === undefined && (!single || completed === 1), "truncated");
			});
		},
	};
}

/**
 * fd 3 as the helper reads it. The reader keeps the first open record and checks each side against it;
 * a side or finish before an open, or a second open, is `sequence`. `open` seeds that record instead.
 */
export function createProbeRequestReader(
	options: ProbeReaderOptions & { readonly open?: ProbeOpenRecord } = {},
): ProbeFrameReader<ProbeHelperRequest> {
	if (options.open) encodeOpen(options.open);
	const state = { open: options.open };
	return createReader(() => parseHelperRequest(state), options.single === true);
}

/** fd 4 as Volt reads it. A `result` reply must carry the open record's plan digest and its side's nonce. */
export function createProbeReplyReader(
	open: ProbeOpenRecord,
	options: ProbeReaderOptions = {},
): ProbeFrameReader<ProbeHelperReply> {
	encodeOpen(open);
	return createReader(() => parseHelperReply(open), options.single === true);
}

/** A `VRP1` request as the guest reads it: structure, layout and digests, without plan context. */
export function createProbeGuestRequestReader(options: ProbeReaderOptions = {}): ProbeFrameReader<ProbeSideRequest> {
	return createReader(() => parseGuestRequest(undefined), options.single === true);
}

/** The 60-byte guest reply as the helper reads it, against the exact request it sent. */
export function createProbeGuestReplyReader(
	request: ProbeRequestIdentity,
	options: ProbeReaderOptions = {},
): ProbeFrameReader<ProbeGuestReply> {
	identityBytes(request);
	const context = { request: { side: request.side, nonce: request.nonce, planDigest: request.planDigest } };
	return createReader(
		() => parseGuestReply({ remaining: Number.POSITIVE_INFINITY }, context),
		options.single === true,
	);
}

/** fd 5 as the helper reads it: each byte must be `0x2E`. */
export function createProbeLivenessReader(options: ProbeReaderOptions = {}): ProbeFrameReader<"heartbeat"> {
	return createReader(parseHeartbeat, options.single === true);
}

/**
 * The host observation for a decoded `result` answering `side`. A failed lifecycle carries no guest bytes,
 * so its identity comes from the open record. Comparison semantics stay in compare.ts.
 */
export function probeResultObservation(
	result: ProbeHelperResult,
	side: ReviewSnapshotSide,
	open: ProbeOpenRecord,
): ProbeObservation {
	const planDigest = open.planDigest;
	const nonce = open.nonces[side];
	if (result.lifecycle !== "replied") return { status: result.lifecycle, side, planDigest, nonce };
	const { reply } = result;
	check(reply.side === side && reply.planDigest === planDigest && reply.nonce === nonce, "identity");
	if (reply.status === "success") return { status: "success", side, planDigest, nonce, rows: reply.rows };
	return { status: reply.status, side, planDigest, nonce };
}
