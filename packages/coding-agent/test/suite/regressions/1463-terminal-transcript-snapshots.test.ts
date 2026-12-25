/**
 * Issue #1463: a terminal received and kept every entry of its conversation in
 * full, across all compactions, though its transcript starts at the newest
 * one. It now holds in full only what the transcript shows: a reopened session
 * sends little more than that, in process and relayed to a worker; `/tree`,
 * `/fork`, `/session`, and `/copy` read what they read before; going back with
 * `/tree` brings old output back whole; and a compaction in the middle of a
 * run takes nothing off the screen. What a terminal holds after any sequence
 * of steps is in test/protocol/terminal-profile.property.test.ts.
 */

import { duplexPair } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage, fauxToolCall, type ImageContent } from "@hansjm10/volt-ai";
import {
	type ClientState,
	clientActiveBranch,
	clientRestore,
	type HostFrame,
	SnapshotFrameSchema,
} from "@hansjm10/volt-protocol";
import { Type } from "typebox";
import { Errors } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProtocolClient } from "../../../src/client/protocol-client.ts";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import { localProfile } from "../../../src/core/protocol/profiles.ts";
import { conversationProjectionSource } from "../../../src/core/protocol/projection/entries.ts";
import { logSnapshot } from "../../../src/core/protocol/server/subscription.ts";
import { createJsonlStreamRpcTransport } from "../../../src/core/protocol/transport/transport.ts";
import type { LogWriter } from "../../../src/core/session-writer.ts";
import { initTheme } from "../../../src/core/theme/runtime.ts";
import { serveLocalRelay } from "../../../src/daemon/worker/serve-local.ts";
import {
	entryTree,
	forkableMessages,
	lastAssistantText,
	messageStats,
} from "../../../src/modes/interactive/client/session-commands.ts";
import { transcriptOf } from "../../../src/modes/interactive/client/tui-store.ts";
import { type FilterMode, TreeSelectorComponent } from "../../../src/modes/interactive/components/tree-selector.ts";
import { seedReadTurns, seedSession } from "../../utilities/seed-log.ts";
import { choose, createTuiHarness, type TuiHarness, type TuiHarnessOptions, waitForScreen } from "../tui-harness.ts";

// The turns stay unfolded, so fullscreen shows their tool calls.
const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	collapseFinishedTurns: false,
};
const ENTER = "\r";
const EXPAND_TOOLS = "\x0f";
const TREE_TEXT_CHARS = 200;

const cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

async function start(options: TuiHarnessOptions = {}): Promise<TuiHarness> {
	const harness = await createTuiHarness({ globalSettings: SETTINGS, ...options });
	cleanups.push(() => harness.cleanup());
	return harness;
}

function fullSnapshot(session: AgentSession) {
	const manager = session.sessionManager;
	return logSnapshot(manager, localProfile, manager.getOrdinal(), conversationProjectionSource(session));
}

/** What a client on the local profile holds of the session's log. */
function fullState(session: AgentSession): ClientState {
	return clientRestore(session.sessionManager.getOrdinal(), fullSnapshot(session));
}

type SnapshotFrame = Extract<HostFrame, { type: "snapshot" }>;

/** Collects the snapshots a client receives. */
function snapshots(): { readonly frames: SnapshotFrame[]; readonly onFrame: (frame: HostFrame) => void } {
	const frames: SnapshotFrame[] = [];
	return { frames, onFrame: (frame) => void (frame.type === "snapshot" && frames.push(frame)) };
}

/** Connect a client to the harness's conversation as the daemon relays a terminal to a worker. */
async function relayTerminal(harness: TuiHarness, onFrame: (frame: HostFrame) => void): Promise<ProtocolClient> {
	const [hostEnd, terminalEnd] = duplexPair();
	const conversation = harness.startup;
	void serveLocalRelay({
		host: harness.host,
		conversation,
		relay: {
			preamble: {
				type: "relay_preamble",
				kind: "local",
				relayId: "rl-1",
				sessionId: conversation.id,
				clientKey: "terminal",
			},
			stream: hostEnd,
			finished: () => {},
		},
		redirect: { hostTarget: async () => undefined },
	});
	const client = new ProtocolClient({ followMoves: "reconnect", onFrame });
	cleanups.push(() => client.stop());
	await client.connect(createJsonlStreamRpcTransport({ input: terminalEnd, output: terminalEnd, closeOutput: true }));
	return client;
}

describe("a terminal that reopens a compacted session", () => {
	it.each(["in process", "relayed to a worker"])(
		"receives a snapshot of at most 1.5 MiB for 400 reads of 8 KiB, %s",
		async (how) => {
			const harness = await start({
				startup: {
					seed: async ({ sessionManager }) => {
						await seedSession(sessionManager, (seed) =>
							seedReadTurns(seed, { turns: 400, resultBytes: 8 * 1024, keptTurns: 10 }),
						);
					},
				},
			});
			const received = snapshots();
			const client =
				how === "in process"
					? await harness.connect({ onFrame: received.onFrame })
					: await relayTerminal(harness, received.onFrame);

			expect(received.frames).toHaveLength(1);
			const [frame] = received.frames;
			expect(Errors(SnapshotFrameSchema, frame)).toEqual([]);
			expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(1.5 * 1024 * 1024);
			const full = fullState(harness.startup.session);
			expect(Buffer.byteLength(JSON.stringify(fullSnapshot(harness.startup.session)))).toBeGreaterThan(
				7 * 1024 * 1024,
			);

			const transcript = transcriptOf(clientActiveBranch(client.state));
			expect(transcript).toEqual(transcriptOf(clientActiveBranch(full)));
			const shown = new Set(transcript.map((entry) => entry.id));
			const unshown = client.state.entries.flatMap((entry) =>
				entry.type === "message" && entry.payload?.message.role === "toolResult" && !shown.has(entry.id)
					? [{ entry, message: entry.payload.message }]
					: [],
			);
			expect(unshown).toHaveLength(390);
			for (const { entry, message } of unshown) {
				expect(message.content).toEqual([{ type: "text", text: expect.any(String) }]);
				const [block] = message.content;
				expect(block?.type === "text" && block.text.length).toBeLessThanOrEqual(TREE_TEXT_CHARS);
				expect(message).not.toHaveProperty("details");
				expect(entry).not.toHaveProperty("view");
			}
		},
	);
});

const IMAGE: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };

/** A log with results in several blocks, images, details, a shell command, custom messages, labels, two branches, and a compaction. */
async function seedVariedSession(writer: LogWriter): Promise<void> {
	const { sessionManager } = writer;
	await seedSession(sessionManager, (seed) => {
		seed
			.user("Look at this picture", { images: [IMAGE] })
			.assistant("", { toolCalls: [{ type: "toolCall", id: "old", name: "read", arguments: { path: "old.txt" } }] });
	});
	await writer.appendMessage({
		role: "toolResult",
		toolCallId: "old",
		toolName: "read",
		content: [
			{ type: "text", text: `oldstart${"a".repeat(150)}` },
			IMAGE,
			{ type: "text", text: `oldmiddle${"b".repeat(150)}oldend` },
		],
		details: { note: "detail" },
		isError: false,
		timestamp: 1,
	});
	await seedSession(sessionManager, (seed) => seed.label("first look").assistant("The old file is read"));
	const fork = sessionManager.getLeafId();
	await seedSession(sessionManager, (seed) => {
		seed
			.user("Take the first way")
			.assistant("", { toolCalls: [{ type: "toolCall", id: "way", name: "bash", arguments: { command: "make" } }] })
			.toolResult("way", `waystart${"c".repeat(400)}wayend`)
			.assistant("The first way is taken");
	});
	await writer.branchWithSummary(fork, "The first way was tried");
	await writer.appendMessage({
		role: "bashExecution",
		command: "npm test",
		output: "shelloutput",
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: 1,
	});
	await seedSession(sessionManager, (seed) => {
		seed
			.customMessage("test.note", "A note shown", true, { details: { note: 1 } })
			.customMessage("test.note", "A note not shown", false)
			.user("Take the second way")
			.assistant("The second way is taken")
			.compaction()
			.user("Go on")
			.assistant("Going on")
			.label("latest");
	});
}

describe("the terminal's session commands on what it holds", () => {
	it("list, count, find, and copy what they did with every entry in full", async () => {
		const harness = await start({ startup: { seed: seedVariedSession } });
		const { state } = await harness.connect();
		const full = fullState(harness.startup.session);
		// The terminal does hold less: `/tree` cannot find what it left out.
		expect(JSON.stringify(state.entries)).not.toMatch(/oldend|wayend|shelloutput/);
		expect(JSON.stringify(full.entries)).toMatch(/oldend.*wayend.*shelloutput/);

		expect(forkableMessages(state)).toEqual(forkableMessages(full));
		expect(forkableMessages(state).map(({ text }) => text)).toEqual([
			"Look at this picture",
			"Take the first way",
			"Take the second way",
			"Go on",
		]);
		expect(messageStats(state)).toEqual(messageStats(full));
		expect(messageStats(state)).toMatchObject({ user: 4, toolCalls: 2, toolResults: 2 });
		const copied = (held: ClientState) => lastAssistantText(transcriptOf(clientActiveBranch(held)));
		expect(copied(state)).toBe(copied(full));
		expect(copied(state)).toBe("Going on");

		initTheme("dark");
		/** The rows `/tree` shows of `held` in `filter`, once `query` is typed. */
		const rows = (held: ClientState, filter: FilterMode, query: string): string[] => {
			const selector = new TreeSelectorComponent(
				entryTree(held),
				held.leafId,
				200,
				() => {},
				() => {},
				undefined,
				undefined,
				filter,
			);
			for (const key of query) selector.handleInput(key);
			return selector.render(160).lines.map(stripVTControlCharacters);
		};
		for (const filter of ["default", "no-tools", "user-only", "labeled-only", "all"] as const) {
			expect(rows(state, filter, "")).toEqual(rows(full, filter, ""));
		}
		const found = { oldstart: "[read: old.txt]", oldmiddle: "[read: old.txt]", waystart: "[bash: make]" };
		for (const query of [...Object.keys(found), "oldend", "wayend", "shelloutput", "note", "npm", "way"]) {
			expect(rows(state, "all", query)).toEqual(rows(full, "all", query));
		}
		for (const [query, row] of Object.entries(found)) {
			expect(rows(state, "all", query).join("\n")).toContain(row);
		}
		for (const query of ["oldend", "wayend", "shelloutput"]) {
			expect(rows(state, "all", query).join("\n")).toContain("No entries found");
		}
	});

	it.each(["regular", "fullscreen"] as const)(
		"show an old call's whole output after /tree went back to before the compaction, in %s mode",
		async (tuiMode) => {
			const output = Array.from({ length: 25 }, (_, line) => `old line ${line}`).join("\n");
			const harness = await start({
				startup: {
					seed: async ({ sessionManager }) => {
						await seedSession(sessionManager, (seed) => {
							seed
								.user("Read the old file")
								.assistant("", {
									toolCalls: [{ type: "toolCall", id: "old", name: "read", arguments: { path: "old.txt" } }],
								})
								.toolResult("old", `${output}\nthe last old line`)
								.assistant("Old file read")
								.user("What now?")
								.assistant("Nothing more")
								.compaction();
						});
					},
				},
			});
			const tui = await harness.startMode({ tuiMode, columns: 100, rows: 50 });
			const compacted = await waitForScreen(tui, "[compaction]", "Nothing more");
			expect(compacted).not.toContain("old.txt");

			await tui.submit("/tree");
			for (const key of "Old file read") tui.terminal.sendInput(key);
			await waitForScreen(tui, "assistant: Old file read");
			tui.terminal.sendInput(ENTER);
			await choose(tui, "No summary");

			const collapsed = await waitForScreen(tui, "Navigated to selected point", "old.txt", "26 lines");
			expect(collapsed).not.toContain("Nothing more");
			expect(collapsed).not.toContain("the last old line");
			tui.terminal.sendInput(EXPAND_TOOLS);
			await waitForScreen(tui, "old line 0", "the last old line", "Old file read");
		},
	);
});

/** Commit a compaction that keeps the branch from `firstKeptEntryId`, as the conversation does in the middle of a turn. */
async function commitCompaction(session: AgentSession, firstKeptEntryId: string): Promise<void> {
	const { _conversation: conversation } = session as unknown as {
		_conversation: { commit(build: (drafts: { add(body: object): void }) => void): Promise<unknown> };
	};
	await conversation.commit((drafts) =>
		drafts.add({
			type: "compaction",
			visibility: "public",
			payload: { summary: "The conversation so far", firstKeptEntryId, tokensBefore: 1_000 },
		}),
	);
}

describe("a compaction in the middle of a run", () => {
	it("keeps the streaming reply, running commands, queued input, and an open question", async () => {
		const released = Promise.withResolvers<void>();
		const harness = await start({
			extension: (volt) => {
				volt.registerTool({
					name: "wait",
					label: "wait",
					description: "Waits until the test releases it",
					parameters: Type.Object({}),
					execute: async (_id, _params, _signal, onUpdate) => {
						onUpdate?.({ content: [{ type: "text", text: "partial tool output" }] });
						await released.promise;
						return { content: [{ type: "text", text: "whole tool output" }] };
					},
				});
			},
		});
		const { session, liveState } = harness.startup;
		harness.faux.setResponses([
			fauxAssistantMessage("An early reply."),
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("The run is done."),
		]);
		await session.prompt("An early prompt");
		await session.waitForIdle();
		const tui = await harness.startMode({ columns: 100, rows: 50 });
		const run = session.prompt("Wait for it");
		await waitForScreen(tui, "An early prompt", "Wait for it", "partial tool output", "Working");
		const model = session.model!;
		liveState.stream([
			{
				type: "assistant_start",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "A reply that streams" }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				},
			},
		]);
		liveState.set("bash", {
			kind: "bash",
			command: "npm test",
			output: { type: "terminal", key: "output", lines: ["shell output so far"] },
		});
		await tui.store.client.prompt("Look here too", { streamingBehavior: "steer" });
		const kept = [
			"Wait for it",
			"partial tool output",
			"A reply that streams",
			"npm test",
			"shell output so far",
			"Steering: Look here too",
			"Working",
		];
		await waitForScreen(tui, ...kept);
		const asked = liveState.request({ kind: "input", title: "What is its name?" });
		await waitForScreen(tui, "What is its name?");
		for (const key of "half a na") tui.terminal.sendInput(key);
		await waitForScreen(tui, "What is its name?", "half a na");

		const startedAt = tui.store.phase?.run?.startedAt;
		expect(startedAt).toBeTypeOf("number");
		const runs: Array<number | undefined> = [];
		tui.store.subscribe((change) => {
			if (change.type === "reset") runs.push(tui.store.phase?.run?.startedAt);
		});
		const ends = vi.spyOn(tui.mode as unknown as { runEnded(showing: boolean): void }, "runEnded");
		const prompt = session.sessionManager
			.getEntries()
			.findLast((entry) => entry.type === "message" && entry.message.role === "user");
		await commitCompaction(session, prompt!.id);

		await vi.waitFor(() => expect(tui.store.transcript()[0]?.type).toBe("compaction"));
		await vi.waitFor(() => expect(runs).toEqual([startedAt]));
		expect(ends).not.toHaveBeenCalled();
		await waitForScreen(tui, "What is its name?", "half a na");
		for (const key of "me") tui.terminal.sendInput(key);
		tui.terminal.sendInput(ENTER);
		await expect(asked).resolves.toMatchObject({ status: "answered", response: { value: "half a name" } });
		const compacted = await waitForScreen(tui, "[compaction]", ...kept);
		expect(compacted).not.toContain("An early prompt");

		liveState.clear("bash");
		released.resolve();
		await run;
		await session.waitForIdle();
		await waitForScreen(tui, "whole tool output", "Look here too", "The run is done.");
		await vi.waitFor(() => expect(ends).toHaveBeenCalledOnce());
		const roles = tui.store
			.transcript()
			.map((entry) => (entry.type === "message" ? entry.payload?.message.role : entry.type));
		expect(roles.slice(0, 4)).toEqual(["compaction", "user", "assistant", "toolResult"]);
	});
});
