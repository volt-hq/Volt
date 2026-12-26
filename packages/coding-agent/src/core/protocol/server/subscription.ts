/**
 * One subscription's writer (RFC §6.1): the projected entries of a
 * conversation from a position, and its live lane.
 *
 * Entries are read lazily from the log by a cursor, never queued: the writer
 * projects what the log holds after the cursor whenever the log advances or a
 * live frame is due. Live frames are queued with the log position they were
 * published at (`basedOn`). Invariant W: a live frame is written only after
 * every visible entry up to its `basedOn`, so a client never sees streaming
 * state ahead of the entries it builds on. A batch whose last entries the
 * profile hides ends with a `head` frame, so the client's position covers
 * them.
 *
 * `seq` restarts at 1 with every live reset. When the queued live frames
 * outgrow the profile's bound, they are dropped and the subscription takes a
 * fresh reset from the live state instead; entries are never dropped.
 *
 * A terminal's transcript starts elsewhere after a compaction or a branch
 * move, and its snapshot carried in full only the entries the transcript
 * showed. So on a `transcriptOnly` profile a snapshot at that position
 * follows a `compaction` entry, and stands for a `leaf` entry. It covers the
 * entries written before it and nothing live, so the live lane goes on.
 */

import {
	type ClientSnapshot,
	clientActiveBranch,
	clientFold,
	clientSnapshotWith,
	type FoldEntry,
	type HostFrame,
	type HostRequestKind,
	type LiveItem,
	type ProjectedEntry,
} from "@hansjm10/volt-protocol";
import type { HostedConversation } from "../../host/hosted-conversation.ts";
import type { LiveUpdate } from "../../host/live-state.ts";
import type { SessionManager } from "../../session-manager.ts";
import { plainNoticeText } from "../../ui/extension-ui.ts";
import type { Profile } from "../profiles.ts";
import {
	conversationProjectionSource,
	projectEntry,
	projectFoldEntry,
	projectUnshownEntry,
	sessionProjectionSource,
} from "../projection/entries.ts";
import type { ProjectionSource } from "../projection/transcript.ts";
import { transcriptStart } from "../projection/transcript-start.ts";

/** Where a subscription writes its frames, in order. */
export interface SubscriptionSink {
	send(frame: HostFrame): void;
}

export interface SubscriptionOptions {
	readonly subscriptionId: string;
	/** The id the subscription's live view attaches to the conversation's live state under. */
	readonly liveClientId: string;
	/** The host client the subscription belongs to: requests asked of that client reach the subscription. */
	readonly liveOwner?: string;
	readonly conversation: HostedConversation;
	readonly profile: Profile;
	readonly sink: SubscriptionSink;
	/** Whether the subscriber receives the live lane. */
	readonly live: boolean;
	/** Whether the subscriber is asked host requests of `kind`. */
	readonly accepts: (kind: HostRequestKind) => boolean;
}

interface QueuedLive {
	readonly basedOn: number;
	readonly reset: boolean;
	readonly items: readonly LiveItem[];
	/** Serialized size, measured only for frames queued while the writer runs. */
	readonly bytes: number;
}

export type NoticeItem = Extract<LiveItem, { type: "notice" }>;

/**
 * A notice in plain text. Its text and detail, such as an extension's error
 * and its stack, reach the client without terminal controls and bounded.
 */
export function noticeItem(level: NoticeItem["level"], message: string, source?: string, detail?: string): NoticeItem {
	return {
		type: "notice",
		level,
		message: plainNoticeText(message),
		...(source === undefined ? {} : { source }),
		...(detail === undefined ? {} : { detail: plainNoticeText(detail) }),
	};
}

export type SubscriptionEnd =
	| { readonly reason: "unsubscribed" | "closed" | "lost" | "shutdown" }
	| { readonly reason: "moved"; readonly target: string };

/** The projected entries of a log up to `ordinal`, in order. */
export function projectLog(
	conversation: HostedConversation,
	profile: Profile,
	afterOrdinal: number,
	throughOrdinal: number,
): ProjectedEntry[] {
	const source = conversationProjectionSource(conversation.session);
	const projected: ProjectedEntry[] = [];
	for (const entry of conversation.session.sessionManager.committedEntriesAfter(
		afterOrdinal,
		throughOrdinal - afterOrdinal,
	)) {
		const entryFrame = projectEntry(entry, source, profile.projection);
		if (entryFrame) projected.push(entryFrame);
	}
	return projected;
}

/**
 * A snapshot of a log at `ordinal` for `profile`: the fold of its projection,
 * with at most the profile's tail of entries. The fold reads an entry's fold
 * entry; only the entries the snapshot carries are projected in full, and on a
 * `transcriptOnly` profile only those the transcript shows. A source
 * with a cache keeps its newest fold, so a later snapshot costs its tail and
 * the entries committed since, not the log; without one, or at an ordinal
 * before the kept fold's, every entry is folded. A log read without its
 * runtime presents with the built-in presenters.
 */
export function logSnapshot(
	sessionManager: SessionManager,
	profile: Profile,
	ordinal: number,
	source: ProjectionSource = sessionProjectionSource(sessionManager),
): ClientSnapshot {
	const entriesAfter = (after: number): FoldEntry[] =>
		sessionManager
			.committedEntriesAfter(after, ordinal - after)
			.flatMap((entry) => projectFoldEntry(entry, source, profile.projection) ?? []);
	const state = source.cache
		? source.cache.fold(profile.projection, ordinal, entriesAfter)
		: clientFold(entriesAfter(0));
	const tail = profile.limits.snapshotTail;
	const bounded = state.entries.length > tail;
	const carried = bounded ? clientActiveBranch(state).slice(-tail) : state.entries;
	const branch = profile.transcriptOnly ? clientActiveBranch(state) : undefined;
	const shown = branch && new Set(branch.slice(transcriptStart(branch).firstKept).map(({ id }) => id));
	const entries = carried.map(({ id }) => {
		const entry = source.entry(id);
		const project = shown === undefined || shown.has(id) ? projectEntry : projectUnshownEntry;
		const projected = entry && project(entry, source, profile.projection);
		if (!projected) throw new Error(`Snapshot entry ${id} does not project from the log`);
		return projected;
	});
	return clientSnapshotWith(state, entries, bounded);
}

/** A resume position is meaningful only in the log generation that issued it. */
export type SubscriptionPosition =
	| { readonly after: "snapshot" }
	| { readonly after: number; readonly sessionGeneration: string };

/** Snapshot first for a different log, a position past its head, or a gap beyond the replay bound. */
export function subscriptionSnapshots(
	conversation: HostedConversation,
	profile: Profile,
	position: SubscriptionPosition,
): boolean {
	const manager = conversation.session.sessionManager;
	const head = manager.getOrdinal();
	return (
		position.after === "snapshot" ||
		position.sessionGeneration !== manager.getSessionGeneration() ||
		position.after > head ||
		head - position.after > profile.limits.maxReplay
	);
}

/**
 * What a subscription from `after` costs of its connection's read budget: one
 * read for a snapshot or a live start, and one per `entriesPerRead` entries a
 * resume replays.
 */
export function subscriptionReads(
	conversation: HostedConversation,
	profile: Profile,
	position: SubscriptionPosition,
): number {
	if (subscriptionSnapshots(conversation, profile, position) || position.after === "snapshot") return 1;
	const replayed = conversation.session.sessionManager.getOrdinal() - position.after;
	return Math.max(1, Math.ceil(replayed / profile.limits.entriesPerRead));
}

export class Subscription {
	readonly id: string;
	readonly conversation: HostedConversation;
	private readonly options: SubscriptionOptions;
	private readonly source: ProjectionSource;
	/** The newest ordinal the subscriber's position covers. */
	private cursor = 0;
	private readonly queue: QueuedLive[] = [];
	private queuedBytes = 0;
	private seq = 0;
	/** The `basedOn` of the newest queued live frame. */
	private basedOn = 0;
	private pumping = false;
	private again = false;
	private replacingLive = false;
	private detachLive: (() => void) | undefined;
	private releaseGit: (() => void) | undefined;
	private unsubscribeLog: (() => void) | undefined;
	private ended = false;

	constructor(options: SubscriptionOptions) {
		this.options = options;
		this.id = options.subscriptionId;
		this.conversation = options.conversation;
		this.source = conversationProjectionSource(options.conversation.session);
	}

	get isEnded(): boolean {
		return this.ended;
	}

	/** Whether the subscription carries the live lane. */
	get receivesLive(): boolean {
		return this.options.live;
	}

	/**
	 * Start after the subscriber's generation-pinned position, or from a snapshot.
	 * A different log, a position past its head, or a gap beyond the replay bound
	 * is answered with a current snapshot before any live state.
	 */
	start(position: SubscriptionPosition): void {
		const sessionManager = this.conversation.session.sessionManager;
		if (position.after === "snapshot" || subscriptionSnapshots(this.conversation, this.options.profile, position)) {
			this.writeSnapshot(sessionManager.getOrdinal());
		} else {
			this.cursor = position.after;
			if (this.options.profile.transcriptOnly) {
				// The connection can end between a compaction's entry and the snapshot after it.
				const [last] = sessionManager.committedEntriesAfter(position.after - 1, 1);
				if (last?.type === "compaction") this.writeSnapshot(position.after);
			}
		}
		this.unsubscribeLog = sessionManager.subscribeOrdinal(() => this.pump());
		if (this.options.live) {
			this.releaseGit = this.conversation.session.gitContext.retainObservation();
			this.attachLive();
		}
		this.pump();
	}

	/** Write what is due: queued live frames after the entries they build on, then the log's tail. */
	pump(): void {
		if (this.ended) return;
		if (this.pumping) {
			this.again = true;
			return;
		}
		this.pumping = true;
		try {
			do {
				this.again = false;
				for (let frame = this.queue.shift(); frame !== undefined && !this.ended; frame = this.queue.shift()) {
					this.queuedBytes -= frame.bytes;
					this.writeEntriesThrough(frame.basedOn);
					this.writeLive(frame);
				}
				if (!this.ended) this.writeEntriesThrough(this.conversation.session.sessionManager.getOrdinal());
			} while (this.again && !this.ended);
		} finally {
			this.pumping = false;
		}
	}

	/** A transient notice on the live lane (see {@link noticeItem}). */
	notice(level: NoticeItem["level"], message: string, source?: string, detail?: string): void {
		this.notices([noticeItem(level, message, source, detail)]);
	}

	/** Transient notices on the live lane, in one frame; they change no streaming scope. */
	notices(items: readonly NoticeItem[]): void {
		if (!this.options.live || this.ended) return;
		this.receive({ reset: false, basedOn: this.basedOn, items });
	}

	/** End the subscription: what the log holds is written first, then `ended`. */
	end(end: SubscriptionEnd): void {
		if (this.ended) return;
		this.pump();
		this.ended = true;
		this.release();
		this.options.sink.send(
			end.reason === "moved"
				? { type: "ended", subscriptionId: this.id, reason: "moved", target: end.target }
				: { type: "ended", subscriptionId: this.id, reason: end.reason },
		);
	}

	/** Stop without a frame: the connection is gone. */
	dispose(): void {
		if (this.ended) return;
		this.ended = true;
		this.release();
	}

	private release(): void {
		this.queue.length = 0;
		this.queuedBytes = 0;
		this.unsubscribeLog?.();
		this.unsubscribeLog = undefined;
		this.replacingLive = true;
		this.detachLive?.();
		this.detachLive = undefined;
		this.releaseGit?.();
		this.releaseGit = undefined;
	}

	private attachLive(): void {
		this.detachLive = this.conversation.liveState.attach(this.options.liveClientId, {
			...(this.options.liveOwner === undefined ? {} : { owner: this.options.liveOwner }),
			acceptsHostRequest: (kind) => this.options.accepts(kind),
			apply: (update) => this.receive(update),
		});
	}

	private receive(update: LiveUpdate): void {
		if (this.ended || this.replacingLive) return;
		// A reset replaces whatever is queued.
		if (update.reset) {
			this.queue.length = 0;
			this.queuedBytes = 0;
		}
		const bytes = this.pumping ? JSON.stringify(update.items).length : 0;
		this.queue.push({ basedOn: update.basedOn, reset: update.reset, items: update.items, bytes });
		this.basedOn = update.basedOn;
		this.queuedBytes += bytes;
		if (this.queuedBytes > this.options.profile.limits.liveQueueBytes) {
			this.replaceLive();
			return;
		}
		this.pump();
	}

	/** Drop the queued live frames and start over from a reset of the current live state. */
	private replaceLive(): void {
		this.queue.length = 0;
		this.queuedBytes = 0;
		this.replacingLive = true;
		try {
			this.detachLive?.();
		} finally {
			this.replacingLive = false;
		}
		this.attachLive();
	}

	private writeSnapshot(ordinal: number): void {
		this.options.sink.send({
			type: "snapshot",
			subscriptionId: this.id,
			conversation: this.conversation.id,
			sessionGeneration: this.conversation.session.sessionManager.getSessionGeneration(),
			ordinal,
			state: logSnapshot(this.conversation.session.sessionManager, this.options.profile, ordinal, this.source),
		});
		this.cursor = ordinal;
	}

	/**
	 * Write the visible entries up to `ordinal`, and `head` when the last of them are hidden; on a `transcriptOnly`
	 * profile, a snapshot wherever the transcript starts elsewhere.
	 */
	private writeEntriesThrough(ordinal: number): void {
		if (ordinal <= this.cursor) return;
		const entries = this.conversation.session.sessionManager.committedEntriesAfter(
			this.cursor,
			ordinal - this.cursor,
		);
		if (entries.length === 0) return;
		const { projection, transcriptOnly } = this.options.profile;
		let written = this.cursor;
		for (const entry of entries) {
			if (transcriptOnly && entry.type === "leaf") {
				this.writeSnapshot(entry.ordinal);
				written = entry.ordinal;
				continue;
			}
			const projected = projectEntry(entry, this.source, projection);
			if (!projected) continue;
			this.options.sink.send({ type: "entry", subscriptionId: this.id, entry: projected });
			written = entry.ordinal;
			// After its entry: the terminal shows the summary once more where the conversation goes on when that arrives.
			if (transcriptOnly && entry.type === "compaction") this.writeSnapshot(entry.ordinal);
		}
		const last = entries[entries.length - 1]!.ordinal;
		if (written < last) this.options.sink.send({ type: "head", subscriptionId: this.id, ordinal: last });
		this.cursor = last;
	}

	private writeLive(frame: QueuedLive): void {
		this.seq = frame.reset ? 1 : this.seq + 1;
		this.options.sink.send({
			type: "live",
			subscriptionId: this.id,
			basedOn: frame.basedOn,
			seq: this.seq,
			...(frame.reset ? { reset: true } : {}),
			items: [...frame.items],
		});
	}
}
