/**
 * A durable review run handed to a new conversation: a review fix of all or
 * some findings (`review_open_session` and opening finished `review` work).
 * The new conversation's log is written before it opens: the worktree the
 * review reviewed, if any, its copy of the run, the review message, and the
 * run's acknowledgement. A fix of every finding also
 * acknowledges the run in the source, through the source conversation while
 * it is still open, once the new one opened and before the client leaves the
 * source. The source's log is never reopened by a second writer.
 *
 * A paired device's findings chat (`review_open_findings_chat`) is such a fix
 * of every finding, created once per canonical review run: its keeper (the
 * daemon, for the device's pairing and workspace) reserves the conversation
 * id before the chat is written and links the chat before the client hears
 * of it, and every later open moves the client to the linked chat. A chat an
 * earlier open wrote but never linked is written again, unless a client has
 * since prompted in it: that chat is linked as it is. A linked chat that
 * became unavailable is replaced only by an open that names it: its keeper
 * swaps the link for a new reservation, and the old chat is left as it is.
 */

import { canonicalizePath, resolvePath } from "../../utils/paths.ts";
import type { SessionIntentResult } from "../extensions/types.ts";
import { ReviewSourceUnavailableError, resolveCanonicalReviewSource } from "../review-links.ts";
import type { ReviewSessionIdentity } from "../review-log-state.ts";
import { createReviewSeedMessage, REVIEW_FIX_GUIDANCE } from "../review-presentation.ts";
import {
	acknowledgeReviewRun,
	appendReviewRun,
	getCanonicalReviewRun,
	type HydratedReviewRunRecord,
} from "../review-state.ts";
import { SessionManager, type SessionReference } from "../session-manager.ts";
import { acquireSharedSQLiteSessionStore } from "../session-store/client.ts";
import type { SessionWriter } from "../session-writer.ts";
import { WORK_DIRECTORY_ENTRY_TYPE } from "../work-directory.ts";
import type { ConversationHost } from "./conversation-host.ts";
import type { HostedConversation } from "./hosted-conversation.ts";
import { openNewSession, openStoredSession } from "./session-intents.ts";
import type { HostClient } from "./targets.ts";

export interface ReviewHandoff {
	/** Writes the new conversation's log before it opens. */
	setup(writer: SessionWriter): Promise<void>;
	/** Writes through the still-open source once the new conversation opened. */
	beforeMove(source: HostedConversation): Promise<void>;
}

/**
 * A review fix: the new conversation holds the run, the review message with
 * the selected findings (all when `findingIds` is undefined), and the run's
 * acknowledgement, which keeps the source's time when it has one. Selecting
 * every finding acknowledges the run in the source at the same time.
 */
export function createReviewFixHandoff(
	record: HydratedReviewRunRecord,
	findingIds: readonly string[] | undefined,
): ReviewHandoff {
	const message = createReviewSeedMessage(record, findingIds);
	let acknowledgedAt: number | undefined;
	return {
		async setup(writer) {
			// The fix works where the review was: the worktree it reviewed, which the conversation moves into as it opens.
			if (record.workDirectory !== undefined) {
				await writer.appendCustomEntry(WORK_DIRECTORY_ENTRY_TYPE, { ...record.workDirectory });
			}
			await appendReviewRun(writer, record);
			await writer.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
			// Keep the implementation workflow out of the displayed report, including its expanded view.
			if (message.details.findings.length > 0) {
				await writer.appendCustomMessageEntry("review-fix-context", REVIEW_FIX_GUIDANCE, false);
			}
			acknowledgedAt = (await acknowledgeReviewRun(writer, record.runId, record.acknowledgedAt ?? Date.now()))
				.acknowledgedAt;
		},
		async beforeMove(source) {
			if (findingIds !== undefined) return;
			if (acknowledgedAt === undefined) throw new Error("Review session was opened without acknowledgment");
			await acknowledgeReviewRun(source.session.sessionWriter, record.runId, acknowledgedAt);
		},
	};
}

/**
 * Fix the findings of durable review run `runId` of the conversation
 * `client` is on, whose log `sessionManager` reads (all findings when
 * `findingIds` is undefined): open a new conversation seeded with them and
 * move the client there.
 */
export async function openReviewFindings(
	target: { readonly host: ConversationHost; readonly client: HostClient; readonly sessionManager: SessionManager },
	runId: string,
	findingIds: readonly string[] | undefined,
	assertCurrent?: () => void,
): Promise<SessionIntentResult> {
	const { host, client, sessionManager } = target;
	const record = await getCanonicalReviewRun(sessionManager, runId);
	assertCurrent?.();
	if (!record) throw new Error(`Unknown durable review run: ${runId}`);
	const result = record.result;
	if (!result) throw new Error(`Review run has no findings result: ${runId}`);
	const unknownIds = [...new Set(findingIds ?? [])].filter(
		(findingId) => !result.findings.some((finding) => finding.id === findingId),
	);
	if (unknownIds.length > 0) throw new Error(`Unknown finding ids: ${unknownIds.join(", ")}`);
	const handoff = createReviewFixHandoff(record, findingIds);
	return await openNewSession(host, client, {
		setup: (writer) => handoff.setup(writer),
		beforeMove: (moving) => handoff.beforeMove(moving),
		...(assertCurrent === undefined ? {} : { assertConversationGenerationCurrent: assertCurrent }),
	});
}

/** A review run as a device's findings chat is keyed: its id, and the exact log of its canonical source. */
export interface ReviewFindingsChatRun {
	readonly runId: string;
	readonly source: ReviewSessionIdentity;
}

/** Where a device's findings chat for a review run stands, as its keeper answers an open. */
export type ReviewFindingsChatSlot =
	/** The chat was created: its exact log. */
	| { readonly state: "linked"; readonly chat: ReviewSessionIdentity }
	/**
	 * The chat is the caller's to create as conversation `sessionId`, which an earlier open that never linked it may
	 * have written in part. `commit` links the log created as it; `release` gives the reservation up.
	 */
	| {
			readonly state: "reserved";
			readonly sessionId: string;
			commit(sessionGeneration: string): Promise<void>;
			release(): Promise<void>;
	  }
	/** Another open of the same chat holds its reservation. */
	| { readonly state: "busy" };

/**
 * A paired device's findings chats: one per canonical review run in its workspace, kept for its pairing (by the
 * daemon), which lets one open of each at a time hold its reservation.
 */
export interface ReviewFindingsChatService {
	/** The run's chat; one linked to the conversation `replaces` is reserved anew, and any other is as it is. */
	open(run: ReviewFindingsChatRun, replaces?: string): Promise<ReviewFindingsChatSlot>;
}

/** How an open of a findings chat ended: the client moved to it (or was on it), it was cancelled, or it is gone. */
export type ReviewFindingsChatOpened =
	| { readonly kind: "opened"; readonly sessionId: string }
	| { readonly kind: "cancelled" }
	| { readonly kind: "unavailable"; readonly sessionId: string };

/** Another open of the same findings chat did not finish in time. */
export class ReviewFindingsChatBusyError extends Error {
	readonly code = "review_findings_chat_busy";

	constructor() {
		super("Another open of this review's findings chat is still under way; try again");
		this.name = "ReviewFindingsChatBusyError";
	}
}

/** How long an open of a findings chat waits for another open of it to finish. */
const FINDINGS_CHAT_BUSY_WAIT_MS = 30_000;
const FINDINGS_CHAT_BUSY_RETRY_MS = 100;

function canonicalCwd(cwd: string): string {
	return canonicalizePath(resolvePath(cwd));
}

/**
 * The chat's slot once no other open holds it, reserved anew while it is linked to the conversation `replaces`; a
 * reservation the caller can no longer use is released.
 */
async function openFindingsChatSlot(
	chats: ReviewFindingsChatService,
	run: ReviewFindingsChatRun,
	replaces: string | undefined,
	assertCurrent: (() => void) | undefined,
): Promise<Exclude<ReviewFindingsChatSlot, { state: "busy" }>> {
	const deadline = Date.now() + FINDINGS_CHAT_BUSY_WAIT_MS;
	for (;;) {
		const slot = await chats.open(run, replaces);
		if (slot.state !== "busy") {
			try {
				assertCurrent?.();
			} catch (error) {
				if (slot.state === "reserved") await slot.release().catch(() => undefined);
				throw error;
			}
			return slot;
		}
		if (Date.now() >= deadline) throw new ReviewFindingsChatBusyError();
		await new Promise((resolve) => setTimeout(resolve, FINDINGS_CHAT_BUSY_RETRY_MS));
		assertCurrent?.();
	}
}

/** Whether chat `chat` is still a log of `store`, in the directory of the run's source `source`. */
async function isFindingsChatAvailable(store: SessionReference, source: SessionReference, chat: SessionReference) {
	const lease = await acquireSharedSQLiteSessionStore(store.sessionDirectory);
	try {
		if (lease.client.info.storeId !== store.storeId) return false;
		const sourceSummary = await lease.client.findSessionSummary(source.sessionId, source.sessionGeneration);
		const chatSummary = await lease.client.findSessionSummary(chat.sessionId, chat.sessionGeneration);
		return (
			sourceSummary !== null &&
			chatSummary !== null &&
			canonicalCwd(chatSummary.cwd) === canonicalCwd(sourceSummary.cwd)
		);
	} finally {
		await lease.release();
	}
}

/**
 * What an earlier open left of reserved chat `sessionId` in `store`: a log it wrote, whole or in part, and never
 * linked, so the device never heard of it. One a client has since prompted in is the chat, kept and returned for the
 * caller to link; any other is deleted, and none is returned.
 */
async function settleUnlinkedFindingsChat(
	store: SessionReference,
	sessionId: string,
): Promise<SessionReference | undefined> {
	const lease = await acquireSharedSQLiteSessionStore(store.sessionDirectory);
	let left: SessionReference;
	let lastOrdinal: number;
	try {
		if (lease.client.info.storeId !== store.storeId) throw new ReviewSourceUnavailableError("Review store changed");
		const summary = await lease.client.findSessionSummaryById(sessionId);
		if (!summary) return undefined;
		left = { ...store, sessionId, sessionGeneration: summary.sessionGeneration };
		const snapshot = await lease.client.loadSession(sessionId, summary.sessionGeneration);
		if (
			snapshot &&
			(snapshot.clientInputs.length > 0 || snapshot.entries.some((entry) => entry.type === "message"))
		) {
			return left;
		}
		lastOrdinal = snapshot?.session.lastOrdinal ?? summary.lastOrdinal;
	} finally {
		await lease.release();
	}
	await SessionManager.delete(left, lastOrdinal);
	return undefined;
}

/**
 * Move the client to findings chat `chat`, a log of `store` linked for the run whose canonical source is `source`,
 * or keep it there when it is on it; unavailable when the chat was deleted or is no longer a log of the source's
 * directory.
 */
async function openLinkedFindingsChat(
	target: { readonly host: ConversationHost; readonly client: HostClient },
	store: SessionReference,
	source: SessionReference,
	chat: SessionReference,
	assertCurrent: (() => void) | undefined,
): Promise<ReviewFindingsChatOpened> {
	if (!(await isFindingsChatAvailable(store, source, chat))) return { kind: "unavailable", sessionId: chat.sessionId };
	assertCurrent?.();
	if (chat.sessionId === store.sessionId && chat.sessionGeneration === store.sessionGeneration) {
		return { kind: "opened", sessionId: chat.sessionId };
	}
	const opened = await openStoredSession(
		target.host,
		target.client,
		chat,
		assertCurrent === undefined ? {} : { assertConversationGenerationCurrent: assertCurrent },
	);
	return opened.cancelled ? { kind: "cancelled" } : { kind: "opened", sessionId: opened.sessionId };
}

/**
 * Open the client's findings chat for durable review run `runId`, of which the conversation the client is on, whose
 * log `sessionManager` reads, is the canonical source or a handoff alias: move the client to the chat its keeper
 * `chats` linked, or create the chat as a review fix of every finding under the reservation `chats` gives, link it,
 * and move the client there. A linked chat is reopened as it is: never seeded again, and no turn starts. One that was
 * deleted, or is no longer a log of the source's directory, is unavailable, and is replaced only when it is the
 * conversation `replaces`: `chats` swaps the link for a new reservation while it still names that conversation, and
 * the old chat is left as it is. What an earlier open that never linked its chat left behind is discarded before the
 * chat is written again, unless a client has since prompted in it: that log is linked as the chat and opened as a
 * linked one.
 */
export async function openReviewFindingsChat(
	target: { readonly host: ConversationHost; readonly client: HostClient; readonly sessionManager: SessionManager },
	runId: string,
	replaces: string | undefined,
	chats: ReviewFindingsChatService,
	assertCurrent?: () => void,
): Promise<ReviewFindingsChatOpened> {
	const { host, client, sessionManager } = target;
	const store = sessionManager.getSessionRef();
	if (!store) throw new ReviewSourceUnavailableError("Findings chats need a stored conversation");
	const source = await resolveCanonicalReviewSource(sessionManager, runId);
	assertCurrent?.();
	if (!source) {
		throw new ReviewSourceUnavailableError(
			"Findings chats open from the review's source conversation, or one it was handed off to",
		);
	}
	const record = await getCanonicalReviewRun(sessionManager, runId);
	assertCurrent?.();
	if (!record) throw new Error(`Unknown durable review run: ${runId}`);
	if (!record.result) throw new Error(`Review run has no findings result: ${runId}`);
	const run = { runId, source: { sessionId: source.sessionId, sessionGeneration: source.sessionGeneration } };
	const openLinked = (chat: ReviewSessionIdentity) =>
		openLinkedFindingsChat(target, store, source, { ...store, ...chat }, assertCurrent);
	let slot = await openFindingsChatSlot(chats, run, undefined, assertCurrent);
	if (slot.state === "linked") {
		const opened = await openLinked(slot.chat);
		if (opened.kind !== "unavailable" || opened.sessionId !== replaces) return opened;
		assertCurrent?.();
		slot = await openFindingsChatSlot(chats, run, replaces, assertCurrent);
		// Another open replaced the chat first: that one is the device's chat now.
		if (slot.state === "linked") return await openLinked(slot.chat);
	}
	let linked = false;
	try {
		const kept = await settleUnlinkedFindingsChat(store, slot.sessionId);
		assertCurrent?.();
		if (kept) {
			await slot.commit(kept.sessionGeneration);
			linked = true;
			return await openLinked(kept);
		}
		const handoff = createReviewFixHandoff(record, undefined);
		const opened = await openNewSession(host, client, {
			id: slot.sessionId,
			setup: (writer) => handoff.setup(writer),
			beforeMove: (moving) => handoff.beforeMove(moving),
			publish: async (chat) => {
				const ref = chat.getSessionRef();
				if (!ref) throw new Error("A findings chat needs a stored conversation");
				await slot.commit(ref.sessionGeneration);
				linked = true;
			},
			...(assertCurrent === undefined ? {} : { assertConversationGenerationCurrent: assertCurrent }),
		});
		return opened.cancelled ? { kind: "cancelled" } : { kind: "opened", sessionId: opened.sessionId };
	} finally {
		if (!linked) await slot.release().catch(() => undefined);
	}
}
