/**
 * The paired devices' findings chats (`review_open_findings_chat`), as the
 * daemon keeps them: durably on each device's client record, keyed by the
 * device's pairing, its workspace registration, and the review's canonical
 * run (`IrohRemoteHostStateManager`). A worker opening a chat for a relayed
 * phone gets the linked chat, or a reservation of the conversation id to
 * create it as. One open of a chat at a time holds the reservation: a lease
 * of the worker connection that asked, which ends with a commit, a release,
 * or the connection. The reservation outlives its lease, so the next open
 * takes it over, and that worker discards what the earlier one left. An open
 * that names the linked chat as the one it replaces, which its worker found
 * unavailable, swaps the link for a new reservation; from there it is created
 * like any other.
 */

import { randomUUID } from "node:crypto";
import { uuidv7 } from "@hansjm10/volt-agent-core";
import type { IrohRemoteClientAuthorizationSuccess } from "../core/remote/iroh/authorization.ts";
import type { IrohRemoteHostStateManager, IrohRemoteReviewFindingsChatRun } from "../core/remote/iroh/state-manager.ts";

/** A device's findings chat for a review run, as an open answers it. */
export type ReviewFindingsChatLink =
	| { readonly state: "linked"; readonly sessionId: string; readonly sessionGeneration: string }
	| { readonly state: "reserved"; readonly sessionId: string; readonly leaseId: string };

/** Why the daemon refused a findings chat request. */
export type ReviewFindingsChatRefusal =
	/** Another open holds the chat's reservation. */
	| "busy"
	/** The device's authorization is no longer current, or the device was paired again. */
	| "revoked"
	/** The connection holds no such lease. */
	| "not_found"
	/** The chat is gone, or was reserved as another conversation. */
	| "conflict";

export type ReviewFindingsChatResult<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly code: ReviewFindingsChatRefusal };

type ReviewFindingsChatState = Pick<IrohRemoteHostStateManager, "openReviewFindingsChat" | "linkReviewFindingsChat">;

interface Lease {
	readonly key: string;
	readonly owner: string;
	readonly authorization: IrohRemoteClientAuthorizationSuccess;
	readonly run: IrohRemoteReviewFindingsChatRun;
	/** Set once the open reserved the chat. */
	reserved?: { readonly leaseId: string; readonly sessionId: string };
}

/** The key one device's chat for one run, in one workspace registration, is leased under. */
function chatKey(authorization: IrohRemoteClientAuthorizationSuccess, run: IrohRemoteReviewFindingsChatRun): string {
	return JSON.stringify([
		authorization.client.nodeId,
		authorization.client.pairedAt,
		authorization.workspace.name,
		authorization.workspaceGeneration ?? null,
		run.runId,
		run.sourceSessionId,
		run.sourceSessionGeneration,
	]);
}

export class ReviewFindingsChats {
	private readonly state: ReviewFindingsChatState;
	/** The leases held, by chat key. */
	private readonly leases = new Map<string, Lease>();

	constructor(state: ReviewFindingsChatState) {
		this.state = state;
	}

	/**
	 * Open the authorized device's chat for `run` for `owner` (a worker connection): the linked chat, or the
	 * chat's reservation, leased to `owner`. A reservation is durable before it is answered. A chat still linked to
	 * the conversation `replaces` is reserved anew; any other is answered as it is.
	 */
	async open(
		owner: string,
		authorization: IrohRemoteClientAuthorizationSuccess,
		run: IrohRemoteReviewFindingsChatRun,
		replaces?: string,
	): Promise<ReviewFindingsChatResult<ReviewFindingsChatLink>> {
		const key = chatKey(authorization, run);
		if (this.leases.has(key)) return { ok: false, code: "busy" };
		// Held before the state is read, so a concurrent open of the same chat waits for this one.
		const lease: Lease = { key, owner, authorization, run };
		this.leases.set(key, lease);
		let opened: Awaited<ReturnType<ReviewFindingsChatState["openReviewFindingsChat"]>>;
		try {
			opened = await this.state.openReviewFindingsChat(authorization, run, uuidv7(), replaces);
		} catch (error) {
			this.end(lease);
			throw error;
		}
		if (!opened.ok) {
			this.end(lease);
			return { ok: false, code: "revoked" };
		}
		const { chat } = opened;
		if (chat.sessionGeneration !== undefined) {
			this.end(lease);
			return {
				ok: true,
				value: { state: "linked", sessionId: chat.sessionId, sessionGeneration: chat.sessionGeneration },
			};
		}
		// The owner's connection closed meanwhile: its lease ended with it, and the reservation waits for the next open.
		if (this.leases.get(key) !== lease) return { ok: false, code: "not_found" };
		lease.reserved = { leaseId: randomUUID(), sessionId: chat.sessionId };
		return { ok: true, value: { state: "reserved", ...lease.reserved } };
	}

	/** Link the chat `owner`'s lease `leaseId` reserved to its log `sessionGeneration`, ending the lease. */
	async commit(owner: string, leaseId: string, sessionGeneration: string): Promise<ReviewFindingsChatResult<void>> {
		const lease = this.leaseOf(owner, leaseId);
		if (!lease?.reserved) return { ok: false, code: "not_found" };
		try {
			const linked = await this.state.linkReviewFindingsChat(
				lease.authorization,
				lease.run,
				lease.reserved.sessionId,
				sessionGeneration,
			);
			return linked ? { ok: true, value: undefined } : { ok: false, code: "conflict" };
		} finally {
			this.end(lease);
		}
	}

	/** End `owner`'s lease `leaseId` without linking its chat. */
	release(owner: string, leaseId: string): ReviewFindingsChatResult<void> {
		const lease = this.leaseOf(owner, leaseId);
		if (!lease) return { ok: false, code: "not_found" };
		this.end(lease);
		return { ok: true, value: undefined };
	}

	/** `owner`'s connection closed: its leases end, and their reservations wait for the next open. */
	releaseOwner(owner: string): void {
		for (const lease of [...this.leases.values()]) if (lease.owner === owner) this.end(lease);
	}

	private leaseOf(owner: string, leaseId: string): Lease | undefined {
		for (const lease of this.leases.values()) {
			if (lease.owner === owner && lease.reserved?.leaseId === leaseId) return lease;
		}
		return undefined;
	}

	private end(lease: Lease): void {
		if (this.leases.get(lease.key) === lease) this.leases.delete(lease.key);
	}
}
