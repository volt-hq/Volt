import { LspOperationError } from "./outcome.ts";

/** A baseline collection syncs content the file on disk no longer holds; a current one does not. */
export type CollectionKind = "baseline" | "current";

interface CollectionWaiter {
	kind: CollectionKind;
	admit: () => void;
}

/**
 * Admission for diagnostics collections on one language server. Baseline
 * collections leave documents at content the disk no longer holds, so the
 * server never runs them alongside current collections. Collections share the
 * server with their own kind; the kinds take turns, oldest waiter first.
 */
export class CollectionGate {
	private kind: CollectionKind | undefined;
	private active = 0;
	private waiters: CollectionWaiter[] = [];

	/** Wait until the server admits a collection of this kind; the returned function leaves. */
	async enter(kind: CollectionKind, signal?: AbortSignal): Promise<() => void> {
		if (signal?.aborted) throw new LspOperationError("cancelled", "aborted", "Diagnostics collection aborted");
		// Join a running turn only when nobody waits, so neither kind starves.
		if (this.waiters.length === 0 && (this.active === 0 || this.kind === kind)) {
			this.kind = kind;
			this.active++;
		} else {
			await new Promise<void>((resolve, reject) => {
				const onAbort = (): void => {
					this.waiters = this.waiters.filter((entry) => entry !== waiter);
					this.admitWaiters();
					reject(new LspOperationError("cancelled", "aborted", "Diagnostics collection aborted"));
				};
				const waiter: CollectionWaiter = {
					kind,
					admit: () => {
						signal?.removeEventListener("abort", onAbort);
						resolve();
					},
				};
				this.waiters.push(waiter);
				signal?.addEventListener("abort", onAbort, { once: true });
			});
		}
		return () => {
			if (--this.active === 0) this.admitWaiters();
		};
	}

	/** Admit every waiter of the oldest waiter's kind, once the server is free or runs that kind. */
	private admitWaiters(): void {
		const kind = this.waiters[0]?.kind;
		if (!kind || (this.active > 0 && this.kind !== kind)) return;
		const admitted = this.waiters.filter((waiter) => waiter.kind === kind);
		this.waiters = this.waiters.filter((waiter) => waiter.kind !== kind);
		this.kind = kind;
		this.active += admitted.length;
		for (const waiter of admitted) waiter.admit();
	}
}
