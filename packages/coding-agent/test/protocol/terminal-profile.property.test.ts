/**
 * The terminal profile (#1463, #1738): a terminal holds in full only the
 * entries its transcript shows, and those that arrived since its newest
 * snapshot. A real `ProtocolClient` and `TuiStore` follow a real `Subscription`
 * over an in-memory log, each frame passed as JSON text:
 *
 * - after any steps (reads, prompts and queued input with images, work and its
 *   notices, compactions, branch moves with and without a summary, resyncs,
 *   lost connections with commits in between, live items), the terminal's
 *   transcript equals that of a full local snapshot, every other entry its
 *   snapshot carried is the full one without its view and its bulk (a
 *   message's, a client input's image data, finished work's output text and
 *   result data), and its queue, notices, work, and live state equal the
 *   host's;
 * - what it received live before a compaction leaves with that compaction;
 * - a snapshot holds neither old prompts' images nor what finished work put out;
 * - a conversation it observes beside its own is held alike;
 * - every other profile gets one snapshot, then entries, as before.
 */

import { randomUUID } from "node:crypto";
import type { ImageContent, TextContent } from "@hansjm10/volt-ai";
import {
	type ClientSnapshot,
	type ClientState,
	clientActiveBranch,
	clientFold,
	clientRestore,
	clientSnapshot,
	type HostFrame,
	type LiveFoldState,
	type LogMessage,
	PROTOCOL_VERSION,
	type ProjectedEntry,
	REMOTE_CAPABILITIES,
	WORK_NOTICE_CUSTOM_TYPE,
	type WorkFinishedEntryPayload,
} from "@hansjm10/volt-protocol";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { ProtocolClient } from "../../src/client/protocol-client.ts";
import type { HostedConversation } from "../../src/core/host/hosted-conversation.ts";
import { LiveState } from "../../src/core/host/live-state.ts";
import { localProfile, type Profile, remoteProfile, terminalProfile } from "../../src/core/protocol/profiles.ts";
import { conversationProjectionSource, projectEntry } from "../../src/core/protocol/projection/entries.ts";
import { logSnapshot, Subscription } from "../../src/core/protocol/server/subscription.ts";
import type { RpcLineHandler, RpcTransport } from "../../src/core/protocol/transport/transport.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { queuedInput } from "../../src/modes/interactive/client/input.ts";
import { TuiStore, transcriptOf } from "../../src/modes/interactive/client/tui-store.ts";
import { type LogSeed, seedReadTurns, seedSession } from "../utilities/seed-log.ts";
import { builtinSessionPresenters } from "../utilities/test-presenters.ts";

const HOST_CWD = "/tmp/volt-terminal-profile";

// ============================================================================
// A host, and a terminal connected to it
// ============================================================================

interface Host {
	readonly manager: SessionManager;
	readonly live: LiveState;
	readonly conversation: HostedConversation;
}

function createHost(): Host {
	const manager = SessionManager.inMemory(HOST_CWD);
	const live = new LiveState({ head: () => manager.getOrdinal() });
	// The live feed's commit rule: an entry that commits a streaming message or tool result ends it.
	manager.subscribeEntries((entry) => {
		if (entry.type !== "message") return;
		if (entry.message.role === "assistant") live.commit({ role: "assistant" });
		else if (entry.message.role === "toolResult") live.commit({ role: "tool", toolCallId: entry.message.toolCallId });
	});
	const conversation = {
		id: manager.getSessionId(),
		session: {
			sessionManager: manager,
			presenters: builtinSessionPresenters(),
			gitContext: { retainObservation: () => () => {} },
		},
		liveState: live,
		closed: false,
	} as unknown as HostedConversation;
	return { manager, live, conversation };
}

function subscription(host: Host, profile: Profile, subscriptionId: string, send: (frame: HostFrame) => void) {
	return new Subscription({
		subscriptionId,
		liveClientId: randomUUID(),
		conversation: host.conversation,
		profile,
		sink: { send },
		live: true,
		accepts: () => true,
	});
}

/** The terminal's end of a connection that serves the subscriptions it asks for, each frame as JSON text. */
class Connection implements RpcTransport {
	private readonly host: Host;
	private readonly subscriptions = new Map<string, Subscription>();
	private onFrame: RpcLineHandler = () => {};
	private onLost: () => void = () => {};
	/** Frames still delivered before the connection is lost; undefined while it holds. */
	private remaining: number | undefined;
	lost = false;

	constructor(host: Host) {
		this.host = host;
	}

	onLine(handler: RpcLineHandler): () => void {
		this.onFrame = handler;
		return () => {
			this.onFrame = () => {};
		};
	}

	onClose(handler: () => void): () => void {
		this.onLost = handler;
		return () => {
			this.onLost = () => {};
		};
	}

	write(value: object): void {
		const frame = value as Record<string, unknown> & { subscriptionId: string };
		if (frame.type === "hello") {
			this.deliver({
				type: "welcome",
				protocol: PROTOCOL_VERSION,
				connectionId: "connection",
				profile: "local",
				server: { name: "host", version: "test" },
				conversation: this.host.conversation.id,
			});
		} else if (frame.type === "subscribe") {
			const served = subscription(this.host, terminalProfile, frame.subscriptionId, (sent) => this.deliver(sent));
			this.subscriptions.set(frame.subscriptionId, served);
			served.start(
				typeof frame.after === "number"
					? { after: frame.after, sessionGeneration: frame.sessionGeneration as string }
					: { after: "snapshot" },
			);
		} else if (frame.type === "unsubscribe") {
			this.subscriptions.get(frame.subscriptionId)?.dispose();
			this.subscriptions.delete(frame.subscriptionId);
		}
	}

	private deliver(frame: HostFrame): void {
		if (this.lost) return;
		if (this.remaining !== undefined && this.remaining-- <= 0) this.lose();
		else this.onFrame(JSON.stringify(frame));
	}

	/** Deliver `count` more frames, then lose the connection. */
	loseAfter(count: number): void {
		this.remaining ??= count;
	}

	lose(): void {
		if (this.lost) return;
		this.lost = true;
		this.onLost();
	}

	close(): void {
		this.lost = true;
		for (const served of this.subscriptions.values()) served.dispose();
		this.subscriptions.clear();
	}
}

class Terminal {
	readonly host: Host;
	readonly client: ProtocolClient;
	readonly store = new TuiStore();
	readonly frames: HostFrame[] = [];
	connection: Connection;

	private constructor(host: Host) {
		this.host = host;
		this.client = new ProtocolClient({ resumeAfterLoss: true, onFrame: (frame) => this.frames.push(frame) });
		this.store.attach(this.client);
		this.connection = new Connection(host);
	}

	static async open(host: Host): Promise<Terminal> {
		const terminal = new Terminal(host);
		terminals.push(terminal);
		await terminal.client.connect(terminal.connection);
		return terminal;
	}

	async reconnect(): Promise<void> {
		this.connection.lose();
		this.connection = new Connection(this.host);
		await this.client.connect(this.connection);
	}

	get state(): ClientState {
		return this.store.state;
	}

	/** The snapshots it received, oldest first. */
	get snapshots(): Array<Extract<HostFrame, { type: "snapshot" }>> {
		return this.frames.filter((frame) => frame.type === "snapshot");
	}
}

const terminals: Terminal[] = [];

afterEach(async () => {
	for (const terminal of terminals.splice(0)) await terminal.client.stop();
});

// ============================================================================
// What a terminal must hold
// ============================================================================

/** What a client on the local profile holds of `host`'s log. */
function fullState(host: Host): ClientState {
	const ordinal = host.manager.getOrdinal();
	const source = conversationProjectionSource(host.conversation.session);
	const snapshot = logSnapshot(host.manager, localProfile, ordinal, source);
	return clientRestore(ordinal, JSON.parse(JSON.stringify(snapshot)) as ClientSnapshot);
}

function messageWithoutBulk(message: LogMessage): LogMessage {
	if (message.role === "toolResult") {
		const { details: _details, ...result } = message;
		const text = message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
		return { ...result, content: [{ type: "text", text: text.slice(0, 200) }] };
	}
	if (message.role === "bashExecution") return { ...message, output: "" };
	if (message.role !== "user" || typeof message.content === "string") return message;
	return {
		...message,
		content: message.content.map((block) => (block.type === "image" ? { ...block, data: "" } : block)),
	};
}

function payloadWithoutBulk(entry: ProjectedEntry): unknown {
	const emptied = (images: readonly { data: string }[]) => images.map((image) => ({ ...image, data: "" }));
	if (entry.type === "message" && entry.payload) {
		return { ...entry.payload, message: messageWithoutBulk(entry.payload.message) };
	}
	if (entry.type === "client_input_receipt" && entry.payload) {
		const { input } = entry.payload;
		return { ...entry.payload, input: { ...input, images: emptied(input.images) } };
	}
	if (entry.type === "client_input_queued" && entry.payload) {
		const { queuedInput: queued } = entry.payload;
		return { ...entry.payload, queuedInput: { ...queued, images: emptied(queued.images) } };
	}
	if (entry.type === "work_finished" && entry.payload?.result) {
		const { data: _data, ...result } = entry.payload.result;
		if (result.output) result.output = { text: "", truncated: result.output.truncated };
		return { ...entry.payload, result };
	}
	return entry.payload;
}

/** An entry as a snapshot brings it to a terminal whose transcript does not show it. */
function withoutBulk(entry: ProjectedEntry): ProjectedEntry {
	const { view: _view, ...envelope } = entry as ProjectedEntry & { view?: unknown };
	return {
		...envelope,
		...(entry.payload === undefined ? {} : { payload: payloadWithoutBulk(entry) }),
	} as ProjectedEntry;
}

/**
 * `state`, held by a client of `terminal`, shows the transcript of the whole log. Of every other entry its newest
 * snapshot carried it holds only what the terminal reads there; what arrived since, it holds whole.
 */
function expectHolds(state: ClientState, terminal: Terminal): void {
	const full = fullState(terminal.host);
	const transcript = transcriptOf(clientActiveBranch(full));
	expect(transcriptOf(clientActiveBranch(state))).toEqual(transcript);
	const shown = new Set(transcript.map((entry) => entry.id));
	const snapshotOrdinal = terminal.snapshots.at(-1)!.ordinal;
	expect({ ...clientSnapshot(state), ordinal: state.ordinal }).toEqual({
		...clientSnapshot(full),
		ordinal: full.ordinal,
		entries: full.entries.map((entry) =>
			shown.has(entry.id) || entry.ordinal > snapshotOrdinal ? entry : withoutBulk(entry),
		),
	});
	expect(queuedInput(state)).toEqual(queuedInput(full));
}

function liveView(live: LiveFoldState): unknown {
	return { values: [...live.values], assistant: live.assistant?.message, tools: [...live.tools] };
}

function expectInStep(terminal: Terminal): void {
	const { host, store, client } = terminal;
	expect(store.transcript()).toEqual(transcriptOf(clientActiveBranch(fullState(host))));
	expectHolds(terminal.state, terminal);
	expect(liveView(client.live)).toEqual(liveView(host.live.snapshot()));
}

// ============================================================================
// Steps
// ============================================================================

type WorkKind = "job" | "subagent" | "review";
type FinishedWork = Omit<WorkFinishedEntryPayload, "workId">;

type Step =
	| { kind: "read"; texts: string[]; image: boolean; details: boolean }
	| { kind: "shell"; output: string }
	| { kind: "note"; display: boolean }
	| { kind: "mode"; plan: boolean }
	| { kind: "label"; pick: number }
	| { kind: "prompt"; text: string; queued: boolean }
	| { kind: "queue"; text: string; image: boolean }
	| { kind: "notice"; title: string }
	| { kind: "work"; of: WorkKind; finished: FinishedWork | undefined }
	| { kind: "hidden" }
	| { kind: "compact"; pick: number }
	| { kind: "move"; pick: number; summary: boolean }
	| { kind: "stream"; text: string }
	| { kind: "tool"; op: "start" | "update" | "end" }
	| { kind: "status"; text: string }
	| { kind: "ask" }
	| { kind: "resync" }
	| { kind: "lose"; after: number }
	| { kind: "reconnect" };

const text = fc.string({ minLength: 1, maxLength: 12 });
const count = fc.integer({ min: 0, max: 5 });
const is = <K extends Step["kind"]>(kind: K) => fc.constant(kind);

// The log takes only objects with the ordinary prototype.
const finishedWork: fc.Arbitrary<FinishedWork> = fc.record(
	{
		outcome: fc.constantFrom("completed", "failed"),
		error: text,
		result: fc.record(
			{
				summary: text,
				child: fc.constant({ conversation: "child-conversation" }),
				output: fc.record({ text, truncated: fc.boolean() }, { noNullPrototype: true }),
				data: text.map((found) => ({ found })),
			},
			{ requiredKeys: [], noNullPrototype: true },
		),
	},
	{ requiredKeys: ["outcome"], noNullPrototype: true },
);

const step: fc.Arbitrary<Step> = fc.oneof(
	{
		weight: 8,
		arbitrary: fc.record({
			kind: is("read"),
			texts: fc.array(fc.string({ maxLength: 300, size: "max" }), { minLength: 1, maxLength: 3 }),
			image: fc.boolean(),
			details: fc.boolean(),
		}),
	},
	{ weight: 2, arbitrary: fc.record({ kind: is("shell"), output: text }) },
	{ weight: 1, arbitrary: fc.record({ kind: is("note"), display: fc.boolean() }) },
	{ weight: 1, arbitrary: fc.record({ kind: is("mode"), plan: fc.boolean() }) },
	{ weight: 1, arbitrary: fc.record({ kind: is("label"), pick: fc.nat() }) },
	{ weight: 3, arbitrary: fc.record({ kind: is("prompt"), text, queued: fc.boolean() }) },
	{ weight: 2, arbitrary: fc.record({ kind: is("queue"), text, image: fc.boolean() }) },
	{ weight: 1, arbitrary: fc.record({ kind: is("notice"), title: text }) },
	{
		weight: 3,
		arbitrary: fc.record({
			kind: is("work"),
			of: fc.constantFrom<WorkKind>("job", "subagent", "review"),
			finished: fc.option(finishedWork, { nil: undefined }),
		}),
	},
	{ weight: 1, arbitrary: fc.record({ kind: is("hidden") }) },
	{ weight: 4, arbitrary: fc.record({ kind: is("compact"), pick: fc.nat() }) },
	{ weight: 6, arbitrary: fc.record({ kind: is("move"), pick: fc.nat(), summary: fc.boolean() }) },
	{ weight: 2, arbitrary: fc.record({ kind: is("stream"), text }) },
	{ weight: 2, arbitrary: fc.record({ kind: is("tool"), op: fc.constantFrom("start", "update", "end") }) },
	{ weight: 1, arbitrary: fc.record({ kind: is("status"), text }) },
	{ weight: 1, arbitrary: fc.record({ kind: is("ask") }) },
	{ weight: 1, arbitrary: fc.record({ kind: is("resync") }) },
	{ weight: 2, arbitrary: fc.record({ kind: is("lose"), after: count }) },
	{ weight: 3, arbitrary: fc.record({ kind: is("reconnect") }) },
) as fc.Arbitrary<Step>;

const IMAGE: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
const USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const ANSWERED_BY = { api: "seed-api", provider: "seed", model: "seed-model", usage: USAGE } as const;

/** One turn that reads a file, through the log's writer: the result's text blocks, and with them an image and details. */
async function read(
	host: Host,
	id: string,
	texts: readonly string[],
	options: { image?: boolean; details?: boolean } = {},
): Promise<void> {
	const writer = host.manager.logWriter;
	const image = options.image ? [IMAGE] : [];
	const content: Array<TextContent | ImageContent> = [
		...texts.map((block): TextContent => ({ type: "text", text: block })),
		...image,
	];
	await writer.appendMessage({
		role: "user",
		content: [{ type: "text", text: `Read ${id}` }, ...image],
		timestamp: 1,
	});
	await writer.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id, name: "read", arguments: { path: `${id}.txt` } }],
		...ANSWERED_BY,
		stopReason: "toolUse",
		timestamp: 2,
	});
	await writer.appendMessage({
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content,
		...(options.details ? { details: { note: `details of ${id}` } } : {}),
		isError: false,
		timestamp: 3,
	});
	await writer.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `${id} is read` }],
		...ANSWERED_BY,
		stopReason: "stop",
		timestamp: 4,
	});
}

/** A client's prompt with an image, queued as steering first with `queued`: its input, then the message it becomes. */
function seedImagePrompt(seed: LogSeed, message: string, image: ImageContent, queued = false): void {
	const clientMessageId = randomUUID();
	seed
		.clientInput(
			clientMessageId,
			queued ? "steer" : "prompt",
			{ message, images: [image] },
			{ ...(queued ? { queued: "steer" } : {}), states: ["started"] },
		)
		.user(message, { images: [image], clientMessageId });
}

/** Work that started, and ended with `finished`. */
function seedWork(seed: LogSeed, workId: string, kind: WorkKind, finished?: FinishedWork): void {
	seed.hostRecord("work_started", {
		workId,
		kind,
		title: `The ${kind}`,
		input: null,
		cancellable: true,
		delivery: "none",
		resume: false,
		state: "running",
	});
	if (finished) seed.hostRecord("work_finished", { workId, ...finished });
}

/** Move the leaf to `target`, before the first entry without one. */
async function move(host: Host, target: string | null, summary: boolean): Promise<void> {
	const writer = host.manager.logWriter;
	if (summary) await writer.branchWithSummary(target, "What the branch left behind did");
	else if (target === null) await writer.resetLeaf();
	else await writer.branch(target);
}

interface Run {
	reads: number;
	readonly asked: AbortController[];
}

async function take(terminal: Terminal, action: Step, run: Run): Promise<void> {
	const { host } = terminal;
	const { manager, live } = host;
	const writer = manager.logWriter;
	switch (action.kind) {
		case "read":
			return read(host, `read-${run.reads++}`, action.texts, action);
		case "shell":
			await writer.appendMessage({
				role: "bashExecution",
				command: "ls",
				output: action.output,
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 1,
			});
			return;
		case "note":
			await writer.appendCustomMessageEntry("test.note", "note", action.display, { kept: true });
			return;
		case "mode":
			return writer.appendPlanningState({ mode: action.plan ? "plan" : "build", plan: null });
		case "label": {
			const ids = manager.getEntries().map((entry) => entry.id);
			if (ids.length > 0) await writer.appendLabelChange(ids[action.pick % ids.length]!, "mark");
			return;
		}
		case "prompt":
			await seedSession(manager, (seed) => seedImagePrompt(seed, action.text, IMAGE, action.queued));
			return;
		case "queue": {
			const input = { message: action.text, images: action.image ? [IMAGE] : [] };
			await seedSession(manager, (seed) => seed.clientInput(randomUUID(), "steer", input, { queued: "steer" }));
			return;
		}
		case "notice":
			await writer.queueHostMessages("steer", [
				{
					role: "custom",
					customType: WORK_NOTICE_CUSTOM_TYPE,
					content: `${action.title} completed`,
					display: true,
					details: { workId: randomUUID(), kind: "job", title: action.title, outcome: "completed" },
					timestamp: 1,
				},
			]);
			return;
		case "work":
			await seedSession(manager, (seed) => seedWork(seed, randomUUID(), action.of, action.finished));
			return;
		case "hidden":
			// The one entry the local profile hides: a log holds one.
			await writer.recordStartingGitContext(null);
			return;
		case "compact": {
			const branch = manager.getBranch();
			if (branch.length > 0) {
				await writer.appendCompaction("The conversation so far", branch[action.pick % branch.length]!.id, 1_000);
			}
			return;
		}
		case "move": {
			const targets = [null, ...manager.getEntries().map((entry) => entry.id)];
			return move(host, targets[action.pick % targets.length]!, action.summary);
		}
		case "stream":
			live.stream([
				{
					type: "assistant_start",
					message: { role: "assistant", content: [], ...ANSWERED_BY, stopReason: "stop", timestamp: 0 },
				},
				{ type: "assistant_delta", event: { type: "text_start", contentIndex: 0 } },
				{ type: "assistant_delta", event: { type: "text_delta", contentIndex: 0, delta: action.text } },
			]);
			return;
		case "tool":
			live.stream([
				{
					type: "tool",
					op: action.op,
					toolCallId: `read-${run.reads}`,
					toolName: "read",
					...(action.op === "update" ? { partial: { content: [{ type: "text", text: "partial" }] } } : {}),
				},
			]);
			return;
		case "status":
			live.set("ext_status/ci/run", { kind: "ext_status", extension: "ci", text: action.text });
			return;
		case "ask": {
			const asked = new AbortController();
			run.asked.push(asked);
			void live.request({ kind: "input", title: "Which file?" }, { signal: asked.signal, unattended: true });
			return;
		}
		case "resync":
			terminal.client.resync();
			return;
		case "lose":
			if (action.after === 0) terminal.connection.lose();
			else terminal.connection.loseAfter(action.after);
			return;
		case "reconnect":
			return terminal.reconnect();
	}
}

// ============================================================================
// Tests
// ============================================================================

describe("a terminal on the terminal profile", () => {
	it("shows the transcript of the whole log after any steps, and holds nothing else in full", async () => {
		await fc.assert(
			fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 40, size: "max" }), async (steps) => {
				const terminal = await Terminal.open(createHost());
				const run: Run = { reads: 0, asked: [] };
				for (const action of steps) {
					await take(terminal, action, run);
					// A terminal without its connection keeps what it held until it resumes.
					if (!terminal.connection.lost) expectInStep(terminal);
				}
				await terminal.reconnect();
				expectInStep(terminal);
				for (const asked of run.asked) asked.abort();
				await terminal.client.stop();
			}),
			{ numRuns: 100 },
		);
	});

	it.each([false, true])(
		"holds an old result whole again after a move to before the compaction (summary: %s)",
		async (summary) => {
			const host = createHost();
			const output = Array.from({ length: 60 }, (_, line) => `line ${line} of the old file`).join("\n");
			await read(host, "old", [output], { details: true });
			const reply = host.manager.getLeafId();
			await read(host, "new", ["new file"]);
			const kept = host.manager.getBranch().at(-4)!.id;
			await host.manager.logWriter.appendCompaction("The conversation so far", kept, 1_000);
			const terminal = await Terminal.open(host);
			const result = () =>
				terminal.state.entries.find(
					(entry) =>
						entry.type === "message" &&
						entry.payload?.message.role === "toolResult" &&
						entry.payload.message.toolCallId === "old",
				);
			expect(result()).toMatchObject({
				payload: { message: { content: [{ type: "text", text: output.slice(0, 200) }] } },
			});
			expect(result()).not.toHaveProperty("view");
			expect(result()).not.toHaveProperty("payload.message.details");

			await move(host, reply, summary);

			expect(terminal.store.transcript()).toContain(result());
			expect(result()).toMatchObject({
				payload: { message: { content: [{ type: "text", text: output }], details: { note: "details of old" } } },
				view: { role: "tool", presentation: { body: expect.anything() } },
			});
			expect(JSON.stringify(result())).toContain("line 59 of the old file");
			expectInStep(terminal);
		},
	);

	it("lets go of the results it received live once a compaction ends their part of the transcript", async () => {
		const host = createHost();
		const terminal = await Terminal.open(host);
		const kept = 10;
		for (let batch = 0; batch < 10; batch++) {
			await seedSession(host.manager, (seed) =>
				seedReadTurns(seed, { turns: 150, resultBytes: 8 * 1024, keptTurns: kept }),
			);
		}

		const shown = new Set(terminal.store.transcript().map((entry) => entry.id));
		const results = terminal.state.entries.flatMap((entry) => {
			const message = entry.type === "message" ? entry.payload?.message : undefined;
			return message?.role === "toolResult" ? [{ entry, message }] : [];
		});
		const unshown = results.filter(({ entry }) => !shown.has(entry.id));
		expect(results).toHaveLength(1_500);
		expect(unshown).toHaveLength(1_500 - kept);
		for (const { entry, message } of unshown) {
			expect(message.content).toEqual([{ type: "text", text: expect.any(String) }]);
			expect((message.content[0] as TextContent).text).toHaveLength(200);
			expect(entry).not.toHaveProperty("view");
		}
		expectInStep(terminal);
	});

	it("lets go of them too when its connection ended between the compaction's entry and its snapshot", async () => {
		const host = createHost();
		const terminal = await Terminal.open(host);
		await read(host, "old", ["x".repeat(1_000)], { details: true });
		await read(host, "new", ["new file"]);
		terminal.connection.loseAfter(1);
		await host.manager.logWriter.appendCompaction("The conversation so far", host.manager.getLeafId()!, 1_000);
		expect(terminal.connection.lost).toBe(true);
		expect(terminal.state.ordinal).toBe(host.manager.getOrdinal());

		await terminal.reconnect();

		expectInStep(terminal);
	});

	it("receives at most 0.5 MiB for 20 old prompts of a 700 KiB image each, also after a compaction and a move", async () => {
		const host = createHost();
		const { manager } = host;
		const image: ImageContent = { ...IMAGE, data: "A".repeat(700 * 1024) };
		await seedSession(manager, (seed) => {
			for (let prompt = 0; prompt < 20; prompt++) {
				seedImagePrompt(seed, `What is in picture ${prompt}?`, image);
				seed.assistant(`Picture ${prompt} shows a cat`);
			}
			seed.user("And now?").assistant("Nothing more").compaction().user("Go on").assistant("Going on");
		});
		const reply = manager.getLeafId();
		const terminal = await Terminal.open(host);
		await manager.logWriter.appendCompaction("The conversation so far, again", reply!, 1_000);
		await move(host, reply, false);

		const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) / (1024 * 1024);
		const sizes = terminal.snapshots.map(size);
		expect(sizes).toHaveLength(3);
		for (const received of sizes) expect(received).toBeLessThanOrEqual(0.5);
		expect(size(logSnapshot(manager, localProfile, manager.getOrdinal()))).toBeGreaterThan(13);
		expectInStep(terminal);
	});

	it.each(["job", "subagent", "review"] as const)(
		"receives of a finished %s how it ended, without its output text and result data",
		async (kind) => {
			const host = createHost();
			const kept = { summary: "It is done", child: { conversation: "child-conversation" } };
			await seedSession(host.manager, (seed) =>
				seedWork(seed, "work", kind, {
					outcome: "completed",
					result: {
						...kept,
						output: { text: "what it printed", truncated: true },
						data: { found: "what it found" },
					},
				}),
			);

			const terminal = await Terminal.open(host);

			const finished = terminal.state.entries.find((entry) => entry.type === "work_finished");
			expect(finished?.payload).toStrictEqual({
				workId: "work",
				outcome: "completed",
				result: { ...kept, output: { text: "", truncated: true } },
			});
			expect(JSON.stringify(terminal.snapshots)).not.toMatch(/what it (printed|found)/);
			expect(terminal.state.work.get("work")).toMatchObject({
				kind,
				outcome: "completed",
				result: { ...kept, output: { truncated: true } },
			});
		},
	);

	it("keeps its live state and stays idle through the snapshots of a compaction and a move", async () => {
		const host = createHost();
		await read(host, "old", ["old file"]);
		const reply = host.manager.getLeafId()!;
		await read(host, "new", ["new file"]);
		const terminal = await Terminal.open(host);
		host.live.set("phase", { kind: "phase", busy: false, operation: null });
		host.live.set("ext_status/ci/run", { kind: "ext_status", extension: "ci", text: "green" });
		const { live } = terminal.client;
		const start = terminal.frames.length;

		await host.manager.logWriter.appendCompaction("The conversation so far", host.manager.getLeafId()!, 1_000);
		await move(host, reply, false);

		// No live frame follows: what the client holds is what it held, and nothing waits for a newer phase.
		expect(terminal.frames.slice(start).map((frame) => frame.type)).toEqual(["entry", "snapshot", "snapshot"]);
		expect(terminal.client.live).toBe(live);
		expect(terminal.client.isIdle()).toBe(true);
		expectInStep(terminal);
	});

	it("holds a conversation it observes alike: its transcript in full, and its live state through a compaction", async () => {
		const host = createHost();
		await read(host, "old", ["x".repeat(1_000)], { details: true });
		await read(host, "new", ["new file"]);
		const terminal = await Terminal.open(host);
		const observation = terminal.client.observe(host.conversation.id);
		host.live.set("ext_status/ci/run", { kind: "ext_status", extension: "ci", text: "green" });
		const { live } = observation;
		expectHolds(observation.state, terminal);

		await host.manager.logWriter.appendCompaction("The conversation so far", host.manager.getLeafId()!, 1_000);

		expect(observation.live).toBe(live);
		expect(observation.live.values.get("ext_status/ci/run")).toMatchObject({ text: "green" });
		expectHolds(observation.state, terminal);
	});
});

describe("the other profiles", () => {
	const PROFILES: ReadonlyArray<readonly [string, Profile]> = [
		["local", localProfile],
		[
			"remote",
			remoteProfile({
				grant: { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] },
				redaction: { workspacePath: HOST_CWD },
			}),
		],
	];

	it.each(PROFILES)(
		"sends a %s client one snapshot, then every entry in full, through a compaction and branch moves",
		async (_name, profile) => {
			const host = createHost();
			const writer = host.manager.logWriter;
			await read(host, "first", ["x".repeat(1_000)], { image: true, details: true });
			const first = host.manager.getLeafId()!;
			await read(host, "second", ["second file"]);
			await seedSession(host.manager, (seed) => {
				seedImagePrompt(seed, "What is in this picture?", IMAGE, true);
				seedWork(seed, "work", "job", {
					outcome: "completed",
					result: { output: { text: "what it printed", truncated: false }, data: { found: "what it found" } },
				});
			});
			await writer.appendCompaction("The conversation so far", host.manager.getLeafId()!, 1_000);
			const start = host.manager.getOrdinal();
			const frames: HostFrame[] = [];
			const served = subscription(host, profile, "subscription", (frame) => frames.push(frame));
			served.start({ after: "snapshot" });

			await read(host, "third", ["y".repeat(1_000)], { image: true, details: true });
			const third = host.manager.getLeafId()!;
			await writer.appendCompaction("The conversation so far, again", third, 1_000);
			await move(host, first, false);
			await read(host, "fourth", ["fourth file"]);
			await move(host, third, true);
			served.dispose();

			const source = conversationProjectionSource(host.conversation.session);
			const projected = (after: number, through: number): ProjectedEntry[] =>
				host.manager
					.committedEntriesAfter(after, through - after)
					.flatMap((entry) => projectEntry(entry, source, profile.projection) ?? []);
			const later = projected(start, host.manager.getOrdinal());
			expect(later.map((entry) => entry.type)).toEqual(expect.arrayContaining(["compaction", "leaf"]));
			const written = frames.filter((frame) => frame.type !== "live");
			expect(written).toEqual([
				{
					type: "snapshot",
					subscriptionId: "subscription",
					conversation: host.conversation.id,
					sessionGeneration: host.manager.getSessionGeneration(),
					ordinal: start,
					state: clientSnapshot(clientFold(projected(0, start))),
				},
				...later.map((entry) => ({ type: "entry", subscriptionId: "subscription", entry })),
			]);
		},
	);
});
