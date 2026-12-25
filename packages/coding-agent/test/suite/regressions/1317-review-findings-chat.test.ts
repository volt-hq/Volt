import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { REMOTE_CAPABILITIES, type RemoteGrant } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { createLoopbackClient, ProtocolRejectedError } from "../../../src/client/protocol-client.ts";
import type { HostedConversation } from "../../../src/core/host/hosted-conversation.ts";
import type { ReviewFindingsChatService } from "../../../src/core/host/review-handoff.ts";
import { serveIrohRemoteConnection } from "../../../src/core/remote/iroh/connection.ts";
import type { ParsedReview } from "../../../src/core/review-report.ts";
import { appendReviewRunDurably, getReviewRun, type ReviewRunRecord } from "../../../src/core/review-state.ts";
import { SessionManager, type SessionReference } from "../../../src/core/session-manager.ts";
import { acquireSharedSQLiteSessionStore } from "../../../src/core/session-store/client.ts";
import { createIrohDaemonService } from "../../../src/daemon/iroh-service.ts";
import { nativeIrohAvailable, type PairedPhone, pairPhone } from "../../utilities/daemon-phone.ts";
import { createFindingsChatKeeper, type FindingsChatKeeper } from "../../utilities/findings-chat-keeper.ts";
import { createIrohStreamPair } from "../../utilities/iroh-stream-pair.ts";
import { connectRemotePhone, type IntentOutcome, type RemotePhone } from "../../utilities/remote-phone.ts";
import { anchorLiveReviewRun, anchorReviewRun } from "../../utilities/review-runs.ts";
import { seedSession } from "../../utilities/seed-log.ts";
import { createDaemonHarness } from "../daemon-harness.ts";
import { createHostHarness, type HostHarness } from "../host-harness.ts";

const RUN_ID = "review:1317";
const OTHER_RUN_ID = "review:1317-other";
const FULL_GRANT: RemoteGrant = { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] };

function reviewRecord(runId: string): ReviewRunRecord {
	const finding: ParsedReview["findings"][number] = {
		id: "finding-1",
		fingerprint: "a".repeat(64),
		status: "open",
		title: "Wrong guard",
		body: "The guard returns the wrong value.",
		trigger: "Call with zero.",
		impact: "The caller receives incorrect data.",
		category: "correctness",
		rootCauseKey: "wrong-zero-guard",
		priority: 2,
		confidence: 0.9,
		changeLocation: { path: "src/value.ts", side: "head", startLine: 2, endLine: 2 },
		evidenceLocations: [],
		verification: { outcome: "accepted", method: "Inspection", rationale: "Present.", confidence: 0.95 },
	};
	return {
		schemaVersion: 2,
		runId,
		workflowAction: "review.uncommitted",
		status: "completed",
		startedAt: 1,
		endedAt: 2,
		target: {
			description: "uncommitted changes",
			diffCommand: "git diff",
			identity: { kind: "uncommitted", baseTree: "base-tree", headTree: "head-tree" },
			files: [],
		},
		options: { scope: [], effort: "standard", includeOptional: false, scopeMode: "full" },
		result: {
			completionStatus: "complete",
			summary: "Two issues were verified.",
			findings: [finding, { ...finding, id: "finding-2", fingerprint: "b".repeat(64), title: "Second issue" }],
			coverage: {
				changedFileInventoryComplete: true,
				filesInspected: [],
				hunksInspected: [],
				commandsRun: [],
				failedVerificationAttempts: [],
				exclusions: [],
				uncheckedAreas: [],
				residualRisk: [],
				modelReportedLimitations: [],
			},
			overallCorrectness: "incorrect",
			overallExplanation: "Two verified findings remain.",
		},
	};
}

describe("regression #1317: a paired device's whole-review findings chat is opened once", () => {
	const cleanups: Array<() => Promise<void>> = [];
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	async function setup() {
		// Conversations stay open when their phone leaves, as a worker keeps them for other clients.
		const harness: HostHarness = await createHostHarness({ whenUnattached: "keep" });
		cleanups.push(() => harness.cleanup());
		const source = await harness.openStartup();
		for (const runId of [RUN_ID, OTHER_RUN_ID]) {
			await anchorLiveReviewRun(source.session, runId);
			await appendReviewRunDurably(source.session.sessionWriter, reviewRecord(runId));
		}
		const keeper: FindingsChatKeeper = await createFindingsChatKeeper(join(harness.tempDir, "daemon-state.json"), {
			volt: harness.tempDir,
		});
		const store = source.session.sessionRef!;

		/** A paired device on `conversation`, with the findings chats the daemon keeps for it. */
		async function phoneOn(
			conversation: HostedConversation,
			chats?: ReviewFindingsChatService,
		): Promise<RemotePhone> {
			const service = chats ?? keeper.service(await keeper.authorization());
			const pair = createIrohStreamPair();
			const connection = serveIrohRemoteConnection({
				host: harness.host,
				conversation,
				stream: pair.host,
				grant: FULL_GRANT,
				redaction: { workspacePath: conversation.cwd },
				redirect: {},
				services: () => ({ reviewFindingsChats: service }),
			});
			const phone = connectRemotePhone(pair.phone);
			cleanups.push(async () => {
				await phone.close();
				await connection.close().catch(() => undefined);
			});
			await phone.hello();
			await phone.subscribe(conversation.id);
			return phone;
		}

		/** The stored log `sessionId`, or none. */
		async function stored(sessionId: string): Promise<SessionReference | undefined> {
			const lease = await acquireSharedSQLiteSessionStore(store.sessionDirectory);
			try {
				const summary = await lease.client.findSessionSummaryById(sessionId);
				return summary ? { ...store, sessionId, sessionGeneration: summary.sessionGeneration } : undefined;
			} finally {
				await lease.release();
			}
		}

		/** The conversation `sessionId` as the host serves it, opening its stored log when it is not open. */
		async function conversationOf(sessionId: string): Promise<HostedConversation> {
			const open = harness.host.list().find((conversation) => conversation.id === sessionId);
			if (open) return open;
			const ref = await stored(sessionId);
			if (!ref) throw new Error(`No stored conversation ${sessionId}`);
			const opened = await harness.host.open({ kind: "session", ref });
			if (opened.cancelled) throw new Error("Opening a stored conversation cannot be cancelled");
			return opened.conversation;
		}

		/** The review seed messages stored in chat `sessionId`, and how many messages it holds. */
		async function seeds(sessionId: string) {
			const ref = await stored(sessionId);
			if (!ref) throw new Error(`No stored conversation ${sessionId}`);
			const manager = await SessionManager.openReadOnly(ref);
			try {
				const entries = manager.getEntries();
				return {
					review: entries.filter((entry) => entry.type === "custom_message" && entry.customType === "review")
						.length,
					messages: entries.filter((entry) => entry.type === "message").length,
					findings: getReviewRun(manager, RUN_ID)?.result?.findings.map((finding) => finding.id),
				};
			} finally {
				await manager.closePersistence();
			}
		}

		/** Open the findings chat of `input` (of the first run by default) from `conversation`; the acceptance. */
		async function openChat(
			conversation: HostedConversation,
			input: { readonly runId?: string; readonly replaces?: string } = {},
		) {
			const phone = await phoneOn(conversation);
			const outcome = await phone.intent("review_open_findings_chat", { runId: RUN_ID, ...input });
			if (outcome.type !== "accepted") throw new Error(`Expected acceptance: ${JSON.stringify(outcome)}`);
			return { phone, outcome };
		}

		/**
		 * Open the chat from the source while the daemon is lost once the chat is written, before it links it: its
		 * reservation stays, its lease with it. The reservation it left.
		 */
		async function crashBeforeLink(input: { readonly replaces?: string } = {}) {
			const live = keeper.service(await keeper.authorization());
			const phone = await phoneOn(source, {
				async open(run, replaces) {
					const slot = await live.open(run, replaces);
					if (slot.state !== "reserved") return slot;
					return {
						...slot,
						commit: async () => {
							throw new Error("daemon connection lost");
						},
						release: async () => {},
					};
				},
			});
			const failed = await phone.intent("review_open_findings_chat", { runId: RUN_ID, ...input });
			expect(failed).toMatchObject({ type: "rejected", reason: { code: "failed" } });
			const [reserved, ...others] = await links();
			expect(others).toEqual([]);
			expect(reserved).toMatchObject({ runId: RUN_ID, sourceSessionId: source.id });
			expect(reserved).not.toHaveProperty("sessionGeneration");
			return reserved!;
		}

		/** The device's findings chats as the daemon keeps them. */
		async function links() {
			return (await keeper.manager.getState()).clients[0]?.reviewFindingsChats ?? [];
		}

		/** The ids of every stored conversation, in id order. */
		async function storedIds() {
			const sessions = await SessionManager.listAll(store.sessionDirectory, undefined, {
				includeMessageFreeDurable: true,
			});
			return sessions.map((session) => session.id).sort();
		}

		/** Delete the stored conversation `sessionId`. */
		async function deleteStored(sessionId: string) {
			expect(await SessionManager.delete((await stored(sessionId))!)).toBe(true);
		}

		return {
			harness,
			source,
			keeper,
			store,
			phoneOn,
			stored,
			conversationOf,
			seeds,
			openChat,
			crashBeforeLink,
			links,
			storedIds,
			deleteStored,
		};
	}

	it("creates one chat with every finding, and every later open returns to it without seeding or a turn", async () => {
		const { harness, source, conversationOf, seeds, openChat } = await setup();

		const first = await openChat(source);
		const chatId = first.outcome.conversation!;
		expect(chatId).not.toBe(source.id);
		// The phone follows the move, as to any new conversation.
		await first.phone.ended;
		expect(await seeds(chatId)).toEqual({ review: 1, messages: 0, findings: ["finding-1", "finding-2"] });

		// The acceptance was lost: the retry is a new intent, and it returns to the same chat.
		const retry = await openChat(source);
		expect(retry.outcome.conversation).toBe(chatId);
		await retry.phone.ended;

		// From the chat itself, the device stays where it is.
		const chat = await conversationOf(chatId);
		const fromChat = await openChat(chat);
		expect(fromChat.outcome.conversation).toBe(chatId);
		expect(fromChat.outcome.result).toBeUndefined();

		expect(await seeds(chatId)).toEqual({ review: 1, messages: 0, findings: ["finding-1", "finding-2"] });
		expect(harness.faux.state.callCount).toBe(0);
		expect(harness.host.list().map((conversation) => conversation.id)).toEqual([source.id, chatId]);
	});

	it("answers racing opens with one conversation", async () => {
		const { harness, source, keeper, seeds, phoneOn } = await setup();
		const live = keeper.service(await keeper.authorization());
		let busy = 0;
		const counting: ReviewFindingsChatService = {
			async open(run) {
				const slot = await live.open(run);
				if (slot.state === "busy") busy++;
				return slot;
			},
		};
		const phones = await Promise.all([
			phoneOn(source, counting),
			phoneOn(source, counting),
			phoneOn(source, counting),
		]);

		const outcomes = await Promise.all(
			phones.map((phone) => phone.intent("review_open_findings_chat", { runId: RUN_ID })),
		);

		expect(outcomes.map((outcome) => outcome.type)).toEqual(["accepted", "accepted", "accepted"]);
		const ids = new Set(outcomes.map((outcome) => (outcome.type === "accepted" ? outcome.conversation : undefined)));
		expect(ids.size).toBe(1);
		const [chatId] = [...ids];
		// The opens overlapped: later ones waited for the first to link its chat.
		expect(busy).toBeGreaterThan(0);
		expect(await seeds(chatId!)).toMatchObject({ review: 1, messages: 0 });
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("recreates a chat a crash left unlinked under its reserved id, and keeps a linked one across a restart", async () => {
		const { harness, source, keeper, stored, seeds, openChat, crashBeforeLink } = await setup();
		const reserved = await crashBeforeLink();
		const partial = await stored(reserved.sessionId);
		expect(partial).toBeDefined();

		// The restarted daemon holds no lease: the next open takes the reservation over.
		keeper.restart();
		const recreated = await openChat(source);
		expect(recreated.outcome.conversation).toBe(reserved.sessionId);
		expect((await stored(reserved.sessionId))?.sessionGeneration).not.toBe(partial!.sessionGeneration);
		expect(await seeds(reserved.sessionId)).toMatchObject({ review: 1, messages: 0 });

		keeper.restart();
		const reopened = await openChat(source);
		expect(reopened.outcome.conversation).toBe(reserved.sessionId);
		expect(await seeds(reserved.sessionId)).toMatchObject({ review: 1, messages: 0 });
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("links an unlinked chat a client has prompted in as it is, from the chat itself and from the source", async () => {
		const { harness, source, keeper, stored, seeds, conversationOf, openChat, crashBeforeLink, links } =
			await setup();
		const chatId = (await crashBeforeLink()).sessionId;

		// The user finds the unlinked chat in the session list and prompts in it.
		const chat = await conversationOf(chatId);
		await chat.session.prompt("Fix the guard");
		const used = (await stored(chatId))!;
		expect(await seeds(chatId)).toMatchObject({ review: 1, messages: 2 });

		// From the chat itself, the device stays where it is, and the chat is linked as it is.
		keeper.restart();
		const fromChat = await openChat(chat);
		expect(fromChat.outcome.conversation).toBe(chatId);
		expect(fromChat.phone.frames.some((frame) => frame.type === "ended")).toBe(false);
		expect(await links()).toEqual([
			expect.objectContaining({ sessionId: chatId, sessionGeneration: used.sessionGeneration }),
		]);

		// From the source, the device moves to it.
		keeper.restart();
		const fromSource = await openChat(source);
		expect(fromSource.outcome.conversation).toBe(chatId);
		await fromSource.phone.ended;
		expect(await stored(chatId)).toEqual(used);
		expect(await seeds(chatId)).toMatchObject({ review: 1, messages: 2 });
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.host.list().map((conversation) => conversation.id)).toEqual([source.id, chatId]);
	});

	it("keeps another run's chat apart, and answers a deleted chat as unavailable without replacing it", async () => {
		const { harness, source, stored, openChat, links, deleteStored } = await setup();
		const chatId = (await openChat(source)).outcome.conversation!;
		const otherId = (await openChat(source, { runId: OTHER_RUN_ID })).outcome.conversation!;
		expect(otherId).not.toBe(chatId);

		const linked = await links();
		expect(linked.map((link) => link.sessionId)).toEqual([chatId, otherId]);
		await deleteStored(chatId);

		const { phone, outcome } = await openChat(source);
		expect(outcome.result).toEqual({ unavailable: true, conversation: chatId });
		expect(outcome.conversation).toBeUndefined();
		expect(await stored(chatId)).toBeUndefined();
		expect(await links()).toEqual(linked);
		// The device stays on the source.
		expect(phone.frames.some((frame) => frame.type === "ended")).toBe(false);
		expect(harness.host.list().map((conversation) => conversation.id)).toEqual([source.id]);
		expect((await openChat(source, { runId: OTHER_RUN_ID })).outcome.conversation).toBe(otherId);
	});

	it("#1410: replaces a deleted chat with one new chat, which every repeat returns to", async () => {
		const { harness, source, keeper, stored, seeds, openChat, links, storedIds, deleteStored } = await setup();
		const oldId = (await openChat(source)).outcome.conversation!;
		await deleteStored(oldId);

		const replaced = await openChat(source, { replaces: oldId });
		const chatId = replaced.outcome.conversation!;
		expect([source.id, oldId]).not.toContain(chatId);
		await replaced.phone.ended;
		const chat = (await stored(chatId))!;
		expect(await links()).toEqual([
			expect.objectContaining({ sessionId: chatId, sessionGeneration: chat.sessionGeneration }),
		]);
		expect(await seeds(chatId)).toEqual({ review: 1, messages: 0, findings: ["finding-1", "finding-2"] });

		// The acceptance was lost: the retry is a new intent on a new connection.
		expect((await openChat(source, { replaces: oldId })).outcome.conversation).toBe(chatId);
		keeper.restart();
		expect((await openChat(source, { replaces: oldId })).outcome.conversation).toBe(chatId);
		expect((await openChat(source)).outcome.conversation).toBe(chatId);

		expect(await stored(chatId)).toEqual(chat);
		expect(await seeds(chatId)).toEqual({ review: 1, messages: 0, findings: ["finding-1", "finding-2"] });
		expect(await storedIds()).toEqual([source.id, chatId].sort());
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("#1410: two connections that replace a chat at once end up in one", async () => {
		const { harness, source, keeper, seeds, phoneOn, openChat, links, storedIds, deleteStored } = await setup();
		const oldId = (await openChat(source)).outcome.conversation!;
		await deleteStored(oldId);
		const live = keeper.service(await keeper.authorization());
		const bothRead = Promise.withResolvers<void>();
		let reads = 0;
		let busy = 0;
		// Neither connection swaps the link before both have read the old one.
		const held: ReviewFindingsChatService = {
			async open(run, replaces) {
				if (replaces !== undefined) await bothRead.promise;
				const slot = await live.open(run, replaces);
				if (replaces !== undefined && slot.state === "busy") busy++;
				if (slot.state === "linked" && slot.chat.sessionId === oldId && ++reads === 2) bothRead.resolve();
				return slot;
			},
		};
		const phones = [await phoneOn(source, held), await phoneOn(source, held)];

		const outcomes = await Promise.all(
			phones.map((phone) => phone.intent("review_open_findings_chat", { runId: RUN_ID, replaces: oldId })),
		);

		const linked = await links();
		expect(linked).toHaveLength(1);
		const chatId = linked[0]!.sessionId;
		expect(chatId).not.toBe(oldId);
		expect(outcomes).toEqual([
			expect.objectContaining({ type: "accepted", conversation: chatId }),
			expect.objectContaining({ type: "accepted", conversation: chatId }),
		]);
		expect(busy).toBeGreaterThan(0);
		expect(await seeds(chatId)).toMatchObject({ review: 1, messages: 0 });
		expect(await storedIds()).toEqual([source.id, chatId].sort());
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("#1410: a replace that names an older chat leaves the newer link, and creates nothing", async () => {
		const { source, openChat, links, storedIds, deleteStored } = await setup();
		const oldId = (await openChat(source)).outcome.conversation!;
		await deleteStored(oldId);
		const chatId = (await openChat(source, { replaces: oldId })).outcome.conversation!;
		await deleteStored(chatId);
		const linked = await links();

		const { phone, outcome } = await openChat(source, { replaces: oldId });
		expect(outcome.result).toEqual({ unavailable: true, conversation: chatId });
		expect(outcome.conversation).toBeUndefined();
		expect(phone.frames.some((frame) => frame.type === "ended")).toBe(false);
		expect(linked.map((link) => link.sessionId)).toEqual([chatId]);
		expect(await links()).toEqual(linked);
		expect(await storedIds()).toEqual([source.id]);
	});

	it("#1410: a replace of a chat that is available opens it", async () => {
		const { source, stored, seeds, openChat, links, storedIds } = await setup();
		const chatId = (await openChat(source)).outcome.conversation!;
		const [chat, linked] = [await stored(chatId), await links()];

		const opened = await openChat(source, { replaces: chatId });
		expect(opened.outcome.conversation).toBe(chatId);
		await opened.phone.ended;
		expect(await stored(chatId)).toEqual(chat);
		expect(await links()).toEqual(linked);
		expect(await seeds(chatId)).toMatchObject({ review: 1, messages: 0 });
		expect(await storedIds()).toEqual([source.id, chatId].sort());
	});

	it("#1410: replaces a chat that lives in another folder, and leaves it as it was", async () => {
		const { harness, source, keeper, store, seeds, openChat, links, storedIds } = await setup();
		const elsewhere = join(harness.tempDir, "elsewhere");
		mkdirSync(elsewhere);
		const manager = await SessionManager.create(elsewhere, store.sessionDirectory);
		await seedSession(manager, (log) => log.user("Fix the guard"));
		const old = manager.getSessionRef()!;
		await manager.closePersistence();
		const load = async () => {
			const lease = await acquireSharedSQLiteSessionStore(store.sessionDirectory);
			try {
				return await lease.client.loadSession(old.sessionId, old.sessionGeneration);
			} finally {
				await lease.release();
			}
		};
		const before = await load();
		expect(before).toMatchObject({ session: { cwd: elsewhere } });
		expect(before!.entries).not.toEqual([]);
		const authorization = await keeper.authorization();
		const run = {
			runId: RUN_ID,
			sourceSessionId: store.sessionId,
			sourceSessionGeneration: store.sessionGeneration,
		};
		await keeper.manager.openReviewFindingsChat(authorization, run, old.sessionId);
		await keeper.manager.linkReviewFindingsChat(authorization, run, old.sessionId, old.sessionGeneration);

		expect((await openChat(source)).outcome.result).toEqual({ unavailable: true, conversation: old.sessionId });
		const chatId = (await openChat(source, { replaces: old.sessionId })).outcome.conversation!;
		expect([source.id, old.sessionId]).not.toContain(chatId);
		expect((await links()).map((link) => link.sessionId)).toEqual([chatId]);
		expect(await seeds(chatId)).toMatchObject({ review: 1, messages: 0 });
		expect(await load()).toEqual(before);
		expect(await storedIds()).toEqual([source.id, old.sessionId, chatId].sort());
	});

	it.each([
		{ next: "without replaces", again: false },
		{ next: "with replaces", again: true },
	])("#1410: finishes a replace that was interrupted before its link at the next open $next", async ({ again }) => {
		const { harness, source, keeper, seeds, openChat, crashBeforeLink, links, storedIds, deleteStored } =
			await setup();
		const oldId = (await openChat(source)).outcome.conversation!;
		await deleteStored(oldId);
		const reserved = await crashBeforeLink({ replaces: oldId });
		expect(reserved.sessionId).not.toBe(oldId);

		keeper.restart();
		const finished = await openChat(source, again ? { replaces: oldId } : {});
		expect(finished.outcome.conversation).toBe(reserved.sessionId);
		expect(await links()).toEqual([{ ...reserved, sessionGeneration: expect.any(String) }]);
		expect(await seeds(reserved.sessionId)).toMatchObject({ review: 1, messages: 0 });
		expect(await storedIds()).toEqual([source.id, reserved.sessionId].sort());
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("refuses a device whose pairing was revoked, and a client with no findings chats", async () => {
		const { harness, source, keeper, phoneOn } = await setup();
		const phone = await phoneOn(source);
		await keeper.manager.revokeClient("phone-node");
		const outcome = await phone.intent("review_open_findings_chat", { runId: RUN_ID });
		expect(outcome).toMatchObject({ type: "rejected", reason: { code: "not_allowed" } });

		const local = await createLoopbackClient(harness.host, source);
		cleanups.push(() => local.stop());
		const opened = local.intent("review_open_findings_chat", { runId: RUN_ID });
		await expect(opened).rejects.toBeInstanceOf(ProtocolRejectedError);
		await expect(opened).rejects.toMatchObject({ reason: { code: "unavailable" } });
		expect(harness.host.list()).toEqual([source]);
	});
});

describe.runIf(nativeIrohAvailable)(
	"regression #1317 through the daemon: each device keeps its own findings chat",
	() => {
		const cleanups: Array<() => Promise<unknown>> = [];
		afterEach(async () => {
			for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
		});

		/** Open `conversation` on `paired`'s stream and subscribe to it. */
		async function attach(paired: PairedPhone, conversation: Record<string, unknown>) {
			const stream = await paired.openConversation(conversation);
			const sessionId = stream.handshake.sessionId;
			if (typeof sessionId !== "string" || stream.phone === undefined) {
				throw new Error(`The conversation did not open: ${JSON.stringify(stream.handshake)}`);
			}
			await stream.phone.hello();
			await stream.phone.subscribe(sessionId);
			return stream.phone;
		}

		function targetOf(outcome: IntentOutcome): string {
			if (outcome.type !== "accepted" || outcome.conversation === undefined) {
				throw new Error(`Expected the intent to name its target: ${JSON.stringify(outcome)}`);
			}
			return outcome.conversation;
		}

		/** A daemon whose workspace stores the source of the review run, to pair phones with. */
		async function start() {
			const harness = await createDaemonHarness({
				extensions: [createIrohDaemonService({ relayMode: "disabled" })],
			});
			cleanups.push(() => harness.dispose());
			const sourceRef = await harness.createSession();
			const source = await SessionManager.open(sourceRef);
			await anchorReviewRun(source, RUN_ID);
			await appendReviewRunDurably(source.logWriter, reviewRecord(RUN_ID));
			await source.closePersistence();
			const pair = async (label: string) => {
				const paired = await pairPhone(harness, { label });
				cleanups.push(() => paired.close());
				return paired;
			};
			return { harness, sourceRef, pair, onSource: { target: "session", sessionId: sourceRef.sessionId } };
		}

		it("links the chat in the daemon, returns to it from any connection of the device, and gives another device its own", async () => {
			const { harness, sourceRef, pair, onSource } = await start();
			const [deviceA, deviceB] = [await pair("phone-a"), await pair("phone-b")];

			const first = await attach(deviceA, onSource);
			const chatId = targetOf(await first.intent("review_open_findings_chat", { runId: RUN_ID }));
			expect(chatId).not.toBe(sourceRef.sessionId);
			await first.ended;

			// A retry from a new connection, with a new intent id, returns to the chat.
			const retry = await attach(deviceA, onSource);
			expect(targetOf(await retry.intent("review_open_findings_chat", { runId: RUN_ID }))).toBe(chatId);
			await retry.ended;
			// So does an open from the chat itself, which keeps the device there.
			const onChat = await attach(deviceA, { target: "session", sessionId: chatId });
			expect(await onChat.intent("review_open_findings_chat", { runId: RUN_ID })).toMatchObject({
				type: "accepted",
				conversation: chatId,
			});

			// Another device gets a chat of its own.
			const other = await attach(deviceB, onSource);
			const otherChatId = targetOf(await other.intent("review_open_findings_chat", { runId: RUN_ID }));
			expect(otherChatId).not.toBe(chatId);

			const chats = new Map(
				harness.services.state.getHostState().clients.map((client) => [client.nodeId, client.reviewFindingsChats]),
			);
			expect(chats.get(deviceA.nodeId)).toEqual([
				expect.objectContaining({
					runId: RUN_ID,
					sourceSessionId: sourceRef.sessionId,
					sessionId: chatId,
					sessionGeneration: expect.any(String),
				}),
			]);
			expect(chats.get(deviceB.nodeId)).toEqual([expect.objectContaining({ sessionId: otherChatId })]);
			expect(harness.faux.state.callCount).toBe(0);
		}, 60_000);

		it("#1410: replaces the device's deleted chat once, for two connections at once and a retry", async () => {
			const { harness, sourceRef, pair, onSource } = await start();
			const device = await pair("phone-a");
			const links = () => harness.services.state.getHostState().clients[0]?.reviewFindingsChats ?? [];
			const first = await attach(device, onSource);
			const oldId = targetOf(await first.intent("review_open_findings_chat", { runId: RUN_ID }));
			await first.ended;
			// The worker lets go of the chat, and the user deletes it.
			await harness.workers.closeConversation(harness.workspaceName, oldId, "authority");
			const sessionGeneration = links()[0]!.sessionGeneration!;
			expect(await SessionManager.delete({ ...sourceRef, sessionId: oldId, sessionGeneration })).toBe(true);

			// A device has one stream to a conversation, so its connections race from two of the run's: the source, and
			// one the run was handed off to.
			const handedOff = await attach(device, onSource);
			const alias = targetOf(await handedOff.intent("review_open_session", { runId: RUN_ID }));
			await handedOff.ended;
			const replace = { runId: RUN_ID, replaces: oldId };
			const phones = [await attach(device, onSource), await attach(device, { target: "session", sessionId: alias })];
			const outcomes = await Promise.all(phones.map((phone) => phone.intent("review_open_findings_chat", replace)));
			const chatId = targetOf(outcomes[0]!);
			expect([sourceRef.sessionId, alias, oldId]).not.toContain(chatId);
			expect(targetOf(outcomes[1]!)).toBe(chatId);

			const retry = await attach(device, onSource);
			expect(targetOf(await retry.intent("review_open_findings_chat", replace))).toBe(chatId);
			expect(links()).toEqual([
				expect.objectContaining({ sessionId: chatId, sessionGeneration: expect.any(String) }),
			]);
			expect(harness.faux.state.callCount).toBe(0);
		}, 60_000);
	},
);
