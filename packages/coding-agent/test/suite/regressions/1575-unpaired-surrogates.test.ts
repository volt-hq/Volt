/**
 * Regression #1575: text cut between the two halves of an emoji was written to
 * a phone with an escape for the half that was left (`\ud83d`), which Swift's
 * JSON parsers reject with the whole message, so the phone closed its stream.
 * Every line now carries U+FFFD in place of such a half, and a streamed piece
 * that ends in a first half keeps it back for the next piece, so an emoji split
 * between two pieces arrives whole.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@hansjm10/volt-ai";
import { type HostFrame, type LiveItem, REMOTE_CAPABILITIES } from "@hansjm10/volt-protocol";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../../../src/core/agent-session.ts";
import type { HostedConversation } from "../../../src/core/host/hosted-conversation.ts";
import { localProfile } from "../../../src/core/protocol/profiles.ts";
import { type ProtocolConnection, serveConnection } from "../../../src/core/protocol/server/connection.ts";
import { createIrohRpcTransport } from "../../../src/core/protocol/transport/iroh-transport.ts";
import { serializeJsonLine } from "../../../src/core/protocol/transport/jsonl.ts";
import { serveIrohRemoteConnection } from "../../../src/core/remote/iroh/connection.ts";
import { createIrohStreamPair } from "../../utilities/iroh-stream-pair.ts";
import { connectRemotePhone, type RemotePhone } from "../../utilities/remote-phone.ts";
import { createHostHarness, type HostHarness, type HostHarnessOptions } from "../host-harness.ts";

const EMOJI = "\u{1f600}";
const FIRST = "\ud83d";
const SECOND = "\ude00";
/** What stands in a line for a half without its partner. */
const REPLACED = "\ufffd";
/** Text that only spells the escape: a backslash, then `ud83d`. */
const SPELLED = "\\ud83d";

type AssistantUpdate = Extract<AgentSessionEvent, { type: "message_update" }>["assistantMessageEvent"];
type AssistantDelta = Extract<LiveItem, { type: "assistant_delta" }>["event"];

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

/** Every string and object key in `value`. */
function* textsIn(value: unknown): Generator<string> {
	if (typeof value === "string") yield value;
	if (typeof value !== "object" || value === null) return;
	for (const [key, entry] of Object.entries(value)) {
		yield key;
		yield* textsIn(entry);
	}
}

/** `value` with every string and object key after `toWellFormed()`. */
function wellFormed(value: unknown): unknown {
	if (typeof value === "string") return value.toWellFormed();
	if (Array.isArray(value)) return value.map(wellFormed);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key.toWellFormed(), wellFormed(entry)]));
}

/** Every object key in `value`. */
function* keysIn(value: unknown): Generator<string> {
	if (typeof value !== "object" || value === null) return;
	for (const [key, entry] of Object.entries(value)) {
		if (!Array.isArray(value)) yield key;
		yield* keysIn(entry);
	}
}

/** The texts of `frames` that hold half an emoji: a phone could not read their frames. */
const halvesIn = (frames: readonly HostFrame[]): string[] =>
	[...textsIn(frames)].filter((text) => !text.isWellFormed());

/** The texts of `frames` with a replacement character. */
const replacedIn = (frames: readonly HostFrame[]): string[] =>
	[...textsIn(frames)].filter((text) => text.includes(REPLACED));

async function openConversation(
	options: HostHarnessOptions = {},
): Promise<{ harness: HostHarness; conversation: HostedConversation }> {
	const harness = await createHostHarness({ whenUnattached: "keep", ...options });
	cleanups.push(() => harness.cleanup());
	return { harness, conversation: await harness.openStartup() };
}

/**
 * A client subscribed to `conversation`: a paired phone, or a client the
 * daemon serves lines to on the local profile, as it serves a terminal.
 */
async function connectClient(
	{ harness, conversation }: { harness: HostHarness; conversation: HostedConversation },
	kind: "phone" | "terminal" = "phone",
): Promise<RemotePhone> {
	const pair = createIrohStreamPair();
	const connection: ProtocolConnection =
		kind === "phone"
			? serveIrohRemoteConnection({
					host: harness.host,
					conversation,
					stream: pair.host,
					grant: { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] },
					redaction: { workspacePath: conversation.cwd },
					redirect: {},
				})
			: serveConnection(createIrohRpcTransport({ stream: pair.host }), localProfile, {
					host: harness.host,
					conversation,
					anchor: false,
				});
	const client = connectRemotePhone(pair.phone);
	cleanups.push(async () => {
		await connection.close().catch(() => undefined);
		await client.close();
	});
	await client.hello();
	await client.subscribe(conversation.id);
	return client;
}

/** Run one turn; resolves once `client` holds every entry it committed. */
async function runTurn(conversation: HostedConversation, client: RemotePhone): Promise<void> {
	await conversation.session.prompt("go");
	await conversation.session.waitForIdle();
	await vi.waitFor(() => expect(client.position()).toBe(conversation.session.sessionManager.getOrdinal()));
}

function snapshotOf(client: RemotePhone): HostFrame {
	const snapshot = client.frames.find((frame) => frame.type === "snapshot");
	if (!snapshot) throw new Error("Expected a snapshot");
	return snapshot;
}

/** The assistant stream events `client` was sent. */
const assistantDeltas = (client: RemotePhone): AssistantDelta[] =>
	client.frames
		.flatMap((frame) => (frame.type === "live" ? frame.items : []))
		.flatMap((item) => (item.type === "assistant_delta" ? [item.event] : []));

/** What the streamed pieces of one kind add up to. */
const streamed = (client: RemotePhone, type: "thinking_delta" | "text_delta" | "toolcall_delta"): string =>
	assistantDeltas(client)
		.map((event) => {
			if (event.type !== type) return "";
			return event.type === "toolcall_delta" ? event.argsTextDelta : event.delta;
		})
		.join("");

describe("regression #1575: a line never holds half an emoji", () => {
	const WHOLE = [EMOJI, "a", "\\", "\\\\", '"', "\n", "\u2028", "\u2029", SPELLED, `\\${SPELLED}`];
	const texts = (pieces: readonly string[]): fc.Arbitrary<string> =>
		fc.array(fc.constantFrom(...pieces), { maxLength: 8 }).map((parts) => parts.join(""));
	const values = (text: fc.Arbitrary<string>): fc.Arbitrary<unknown> =>
		fc.letrec((tie) => ({
			value: fc.oneof(
				{ maxDepth: 3, withCrossShrink: true },
				text,
				fc.array(tie("value"), { maxLength: 4 }),
				// Keys that differ only in their halves are one key once replaced.
				fc
					.uniqueArray(fc.tuple(text, tie("value")), { maxLength: 4, selector: ([key]) => key.toWellFormed() })
					.map((entries) => Object.fromEntries(entries)),
			),
		})).value;

	it("writes U+FFFD for each half without a partner, in values and keys, and never a longer line", () => {
		fc.assert(
			fc.property(values(texts([FIRST, SECOND, ...WHOLE])), (value) => {
				const line = serializeJsonLine(value);
				const expected = wellFormed(value);
				expect(line).toBe(`${JSON.stringify(expected)}\n`);
				expect(Buffer.byteLength(line)).toBeLessThanOrEqual(Buffer.byteLength(`${JSON.stringify(value)}\n`));
				// V8 14.6 (Node 26) misreads an escaped key once it has read a like object with a key that ends in a
				// backslash, so a line with a backslash in a key is compared as text only.
				if (![...keysIn(value)].some((key) => key.includes("\\"))) expect(JSON.parse(line)).toEqual(expected);
			}),
			{ numRuns: 1_000 },
		);
	});

	it("writes a value without such a half as JSON.stringify does", () => {
		fc.assert(
			fc.property(values(texts(WHOLE)), (value) => {
				expect(serializeJsonLine(value)).toBe(`${JSON.stringify(value)}\n`);
			}),
			{ numRuns: 1_000 },
		);
	});

	it.each([
		{ place: "a first half at the start", text: `${FIRST}bc`, written: `${REPLACED}bc` },
		{ place: "a first half in the middle", text: `b${FIRST}c`, written: `b${REPLACED}c` },
		{ place: "a first half at the end", text: `bc${FIRST}`, written: `bc${REPLACED}` },
		{ place: "a second half at the start", text: `${SECOND}bc`, written: `${REPLACED}bc` },
		{ place: "a second half in the middle", text: `b${SECOND}c`, written: `b${REPLACED}c` },
		{ place: "a second half at the end", text: `bc${SECOND}`, written: `bc${REPLACED}` },
		{ place: "halves in the wrong order", text: `${SECOND}${FIRST}`, written: `${REPLACED}${REPLACED}` },
		{ place: "a half next to a whole emoji", text: `${FIRST}${EMOJI}`, written: `${REPLACED}${EMOJI}` },
		{ place: "a half after a backslash", text: `\\${FIRST}`, written: `\\\\${REPLACED}` },
		{ place: "a half after the spelled escape", text: `${SPELLED}${FIRST}`, written: `\\\\ud83d${REPLACED}` },
	])("replaces $place", ({ text, written }) => {
		expect(serializeJsonLine({ text })).toBe(`{"text":"${written}"}\n`);
		expect(serializeJsonLine({ [text]: 1 })).toBe(`{"${written}":1}\n`);
	});

	it("costs linear time in backslashes and spelled escapes", () => {
		/** The best of five times to write a line of 4 MiB whose backslashes come in runs of `length`. */
		const cost = (length: number): number => {
			const run = "\\".repeat(length);
			// A run that ends in no escape is the one a quadratic pattern reads again from each of its backslashes.
			const unit = `${run}x${run}${SPELLED}`;
			const value = unit.repeat(Math.ceil((4 * 1024 * 1024) / (JSON.stringify(unit).length - 2)));
			expect(serializeJsonLine(value)).toBe(`${JSON.stringify(value)}\n`);
			return Math.min(
				...Array.from({ length: 5 }, () => {
					const started = performance.now();
					serializeJsonLine(value);
					return performance.now() - started;
				}),
			);
		};
		// Compared with short runs and not in milliseconds, which a slow machine exceeds: long runs cost about twice as
		// much in linear time, and some fifty times as much in quadratic time.
		expect(cost(1_021)).toBeLessThan(10 * cost(1));
	});
});

describe("regression #1575: a phone can read every message about cut text", () => {
	it("reads grep's result for a line cut inside an emoji, live and when it opens the conversation again", async () => {
		const opened = await openConversation();
		const { harness, conversation } = opened;
		// The first half is the line's 500th character, where grep cuts it.
		writeFileSync(join(conversation.cwd, "long.txt"), `${"needle ".padEnd(499, "x")}${EMOJI} tail\n`);
		conversation.session.setActiveToolsByName(["grep"]);
		harness.faux.setResponses([
			// Only this file: the session store is in the same folder, and grep fails on its lock, unreadable on Windows.
			fauxAssistantMessage(fauxToolCall("grep", { pattern: "needle", path: "long.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const live = await connectClient(opened);
		await runTurn(conversation, live);
		const later = await connectClient(opened);

		const cut = expect.stringContaining(`${REPLACED}... [truncated]`);
		expect(halvesIn(live.frames)).toEqual([]);
		expect(replacedIn(live.frames)).toContainEqual(cut);
		expect(halvesIn(later.frames)).toEqual([]);
		expect(replacedIn([snapshotOf(later)])).toContainEqual(cut);
	});

	it("reads a tool call the model wrote half an emoji in", async () => {
		const opened = await openConversation();
		const { harness, conversation } = opened;
		conversation.session.setActiveToolsByName(["read"]);
		harness.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: `missing-${FIRST}.txt` }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const live = await connectClient(opened);
		await runTurn(conversation, live);
		const later = await connectClient(opened);

		const path = expect.stringContaining(`missing-${REPLACED}.txt`);
		expect(halvesIn(live.frames)).toEqual([]);
		expect(replacedIn(live.frames)).toContainEqual(path);
		expect(halvesIn(later.frames)).toEqual([]);
		expect(replacedIn([snapshotOf(later)])).toContainEqual(path);
	});

	it("reads the intents when a label is cut inside an emoji", async () => {
		const prompts = mkdtempSync(join(tmpdir(), "volt-1575-"));
		cleanups.push(() => rmSync(prompts, { recursive: true, force: true }));
		// A label holds 80 characters: a longer one is cut at 77, here inside the emoji.
		const template = join(prompts, `${"x".repeat(76)}${EMOJI}tail.md`);
		writeFileSync(template, "Do it\n");
		const phone = await connectClient(await openConversation({ promptTemplatePaths: [template] }));

		expect(await phone.query("intents")).toMatchObject({ type: "result" });
		expect(halvesIn(phone.frames)).toEqual([]);
		expect(replacedIn(phone.frames)).toContain(`${"x".repeat(76)}${REPLACED}...`);
	});
});

describe("regression #1575: an emoji split between two streamed pieces arrives whole", () => {
	/**
	 * The faux model streams pieces of a multiple of 4 code units, so each cut in this text falls inside an emoji.
	 * Pieces the session has not read yet merge, so the text is long enough for many to reach it apart.
	 */
	const REPLY = `a${EMOJI.repeat(500)}`;

	it.each(["phone", "terminal"] as const)("streams thinking and text whole to a %s", async (kind) => {
		const opened = await openConversation();
		const { harness, conversation } = opened;
		harness.faux.setResponses([fauxAssistantMessage([fauxThinking(REPLY), fauxText(REPLY)])]);
		const split: string[] = [];
		conversation.session.subscribe((event) => {
			if (event.type !== "message_update") return;
			const piece = event.assistantMessageEvent;
			if (piece.type !== "thinking_delta" && piece.type !== "text_delta") return;
			if (piece.delta.endsWith(FIRST)) split.push(piece.type);
		});
		const client = await connectClient(opened, kind);
		await runTurn(conversation, client);

		expect(new Set(split)).toEqual(new Set(["thinking_delta", "text_delta"]));
		expect(halvesIn(client.frames)).toEqual([]);
		expect(replacedIn(client.frames)).toEqual([]);
		expect(streamed(client, "thinking_delta")).toBe(REPLY);
		expect(streamed(client, "text_delta")).toBe(REPLY);
	});

	it("streams a tool call's arguments whole, and forgets a half once its block ends or its message starts anew", async () => {
		const opened = await openConversation();
		const phone = await connectClient(opened);
		const events = (opened.conversation.session as unknown as { _events: { emit(event: AgentSessionEvent): void } })
			._events;
		const args = { path: `${EMOJI}a${EMOJI}` };
		const message = fauxAssistantMessage([fauxText(""), fauxToolCall("read", args, { id: "call-1" })]);
		// A turn of the faux model merges the pieces of a call's arguments before the session sees them.
		const emit = (event: object): void =>
			events.emit({
				type: "message_update",
				message,
				assistantMessageEvent: { ...event, seq: 1, snapshot: message, toolState: [] } as unknown as AssistantUpdate,
			});
		const text = (delta: string): void => emit({ type: "text_delta", contentIndex: 0, delta });
		const toolCall = (argsTextDelta: string): void =>
			emit({ type: "toolcall_delta", contentIndex: 1, argsTextDelta });

		events.emit({ type: "message_start", message });
		emit({ type: "text_start", contentIndex: 0 });
		emit({ type: "toolcall_start", contentIndex: 1, id: "call-1", name: "read" });
		text(`one${FIRST}`);
		// Each block holds its own half, and a piece may be nothing but one.
		toolCall(`{"path":"${FIRST}`);
		text(`${SECOND}two${FIRST}`);
		toolCall(`${SECOND}a`);
		toolCall(FIRST);
		toolCall("");
		toolCall(`${SECOND}"}`);
		emit({ type: "text_end", contentIndex: 0, content: `one${EMOJI}two${FIRST}` });
		emit({ type: "toolcall_end", contentIndex: 1, toolCall: message.content[1] });
		await vi.waitFor(() => expect(assistantDeltas(phone).at(-1)?.type).toBe("toolcall_end"));

		expect(halvesIn(phone.frames)).toEqual([]);
		expect(streamed(phone, "toolcall_delta")).toBe(JSON.stringify(args));
		expect(streamed(phone, "text_delta")).toBe(`one${EMOJI}two`);
		expect(replacedIn(phone.frames)).toEqual([`one${EMOJI}two${REPLACED}`]);

		// A message that ended inside a block, and the one after it.
		const from = phone.frames.length;
		events.emit({ type: "message_start", message });
		emit({ type: "text_start", contentIndex: 0 });
		text(`cut${FIRST}`);
		events.emit({ type: "message_start", message });
		emit({ type: "text_start", contentIndex: 0 });
		text("again");
		emit({ type: "text_end", contentIndex: 0, content: "again" });
		await vi.waitFor(() => expect(assistantDeltas(phone).at(-1)).toMatchObject({ content: "again" }));
		expect(replacedIn(phone.frames.slice(from))).toEqual([]);
	});

	it("sends a half that ends a reply when its block ends, as U+FFFD", async () => {
		const opened = await openConversation();
		const { harness, conversation } = opened;
		harness.faux.setResponses([fauxAssistantMessage(`cut here${FIRST}`)]);
		const phone = await connectClient(opened);
		await runTurn(conversation, phone);

		expect(halvesIn(phone.frames)).toEqual([]);
		expect(streamed(phone, "text_delta")).toBe("cut here");
		expect(assistantDeltas(phone)).toContainEqual(
			expect.objectContaining({ type: "text_end", content: `cut here${REPLACED}` }),
		);
		const committed = phone.frames.filter((frame) => frame.type === "entry");
		expect(replacedIn(committed)).toContain(`cut here${REPLACED}`);
	});
});
