import type { ReviewSnapshot } from "../review-snapshot.ts";
import type { ProbeAdmission } from "./admission.ts";
import { type ProbePermission, probeCheckoutRoot } from "./policy.ts";

/** One executor owns the abort latch, not a pass, client connection or disposable snapshot. */
export class ProbeRun {
	readonly admission: ProbeAdmission;
	private readonly work: AbortSignal;
	private readonly controller = new AbortController();
	readonly signal: AbortSignal = this.controller.signal;
	private timer?: NodeJS.Timeout;
	private disposed = false;
	private claimed = false;

	constructor(admission: ProbeAdmission, work: AbortSignal) {
		this.admission = admission;
		this.work = work;
		work.addEventListener("abort", this.revoke, { once: true });
		admission.revoked.addEventListener("abort", this.revoke, { once: true });
		if (this.current()) {
			this.timer = setInterval(() => this.current(), 1000);
			this.timer.unref();
		}
	}

	/** Work cancellation still permits a result-free accounting record until the executor detaches. */
	attached(): boolean {
		return !this.disposed && this.admission.attached(this.work);
	}

	current(): boolean {
		if (this.disposed || this.signal.aborted) return false;
		if (!this.attached() || this.work.aborted || this.admission.revoked.aborted || !this.admission.current())
			this.revoke();
		return !this.signal.aborted;
	}

	/** At most one admitted pair per run, across repairs, concurrent calls and the follow-up round. */
	get pairClaimed(): boolean {
		return this.claimed;
	}

	/** Take the run's only pair slot. A refusal after this still spends it: no retry after admission. */
	claimPair(): boolean {
		if (this.claimed || !this.current()) return false;
		this.claimed = true;
		return true;
	}

	/** At verifier exposure check the actual snapshot, not a previously emitted description of it. */
	checkSnapshot(runId: string | undefined, snapshot: Pick<ReviewSnapshot, "root" | "identity">): boolean {
		const { revision, policy } = this.admission;
		const { identity } = snapshot;
		if (
			runId !== this.admission.runId ||
			probeCheckoutRoot(snapshot.root, policy.platform) !== policy.root.path ||
			identity.baseTree !== revision.baseTree ||
			identity.headTree !== revision.headTree ||
			identity.baseCommit !== revision.baseCommit ||
			identity.mergeBaseCommit !== revision.mergeBaseCommit ||
			identity.headCommit !== revision.headCommit
		)
			this.revoke();
		return this.current();
	}

	/** Check at invocation, again before each side, and before accepting a reply. No cached positive decision. */
	allows(choice: ProbePermission): boolean {
		return (
			this.current() &&
			this.admission.policy.permissions.some(
				(item) =>
					item.packId === choice.packId &&
					item.recipeId === choice.recipeId &&
					item.fixtureSetId === choice.fixtureSetId,
			)
		);
	}

	private readonly revoke = (): void => {
		this.stopWatching();
		this.controller.abort();
	};

	private stopWatching(): void {
		clearInterval(this.timer);
		this.work.removeEventListener("abort", this.revoke);
		this.admission.revoked.removeEventListener("abort", this.revoke);
	}

	dispose(): void {
		this.disposed = true;
		this.stopWatching();
	}
}
