import type { RpcGitContext } from "@hansjm10/volt-protocol/git-context";
import type {
	GitContextListener,
	GitContextObservation,
	GitContextObservationListener,
	GitContextProvider,
	GitContextSubscriptionOptions,
} from "../git-context-provider.ts";

/** One subscription or retained observation, taken again on each provider the session moves to. */
interface GitContextHold {
	readonly take: (provider: GitContextProvider) => () => void;
	release: (() => void) | undefined;
}

/** Throw the one error, or all of them together. */
function throwCollected(errors: unknown[]): void {
	if (errors.length === 1) throw errors[0];
	if (errors.length > 1) throw new AggregateError(errors, "Git context subscription cleanup did not complete");
}

/**
 * The Git context of the directory a session works in. The object stays the
 * same for the session's life, while the provider behind it changes when the
 * conversation moves into a worktree or back home: what is subscribed or
 * retained through it moves to the new provider, so no observer keeps
 * watching a directory the conversation left. Hold on through this object,
 * never through `provider`.
 */
export class SessionGitContext {
	private current: GitContextProvider;
	private readonly holds = new Set<GitContextHold>();
	private closed = false;

	constructor(provider: GitContextProvider) {
		this.current = provider;
	}

	/** The provider of the directory the session works in now. It changes when the session moves. */
	get provider(): GitContextProvider {
		return this.current;
	}

	getSnapshot(): RpcGitContext | null {
		return this.current.getSnapshot();
	}

	refresh(signal?: AbortSignal): Promise<GitContextObservation> {
		return this.current.refresh(signal);
	}

	scheduleRefresh(delayMs?: number): void {
		this.current.scheduleRefresh(delayMs);
	}

	subscribe(listener: GitContextListener, options: GitContextSubscriptionOptions = {}): () => void {
		return this.hold((provider) => provider.subscribe(listener, options));
	}

	subscribeObservations(listener: GitContextObservationListener): () => void {
		return this.hold((provider) => provider.subscribeObservations(listener));
	}

	retainObservation(): () => void {
		return this.hold((provider) => provider.retainObservation());
	}

	/**
	 * Move every subscription and retained observation to `provider`. Throws,
	 * once all are on `provider`, what releasing them from the previous one threw.
	 */
	replace(provider: GitContextProvider): void {
		if (provider === this.current) return;
		const errors: unknown[] = [];
		for (const hold of [...this.holds].reverse()) {
			try {
				this.releaseHold(hold);
			} catch (error) {
				errors.push(error);
			}
		}
		this.current = provider;
		for (const hold of this.holds) hold.release = hold.take(provider);
		throwCollected(errors);
	}

	/** End every subscription and retained observation: the session closed. Later ones take nothing. */
	close(): void {
		this.closed = true;
		const errors: unknown[] = [];
		for (const hold of [...this.holds].reverse()) {
			this.holds.delete(hold);
			try {
				this.releaseHold(hold);
			} catch (error) {
				errors.push(error);
			}
		}
		throwCollected(errors);
	}

	private hold(take: (provider: GitContextProvider) => () => void): () => void {
		if (this.closed) return () => undefined;
		const hold: GitContextHold = { take, release: take(this.current) };
		this.holds.add(hold);
		return () => {
			if (this.holds.delete(hold)) this.releaseHold(hold);
		};
	}

	private releaseHold(hold: GitContextHold): void {
		const release = hold.release;
		hold.release = undefined;
		release?.();
	}
}
