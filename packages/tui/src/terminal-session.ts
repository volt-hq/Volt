import { performance } from "node:perf_hooks";
import {
	canProbe,
	DEFAULT_SEQUENCE_TIMEOUT_MS,
	ESC_PAIR,
	isStatusReply,
	STATUS_PREFIX,
	type StdinBuffer,
} from "./stdin-buffer.ts";
import type { Terminal } from "./terminal.ts";

export class TerminalProbe {
	input: StdinBuffer | undefined;
	private timer: NodeJS.Timeout | undefined;
	private sentAt: number | "expired" | undefined;
	private startupRtt: number | undefined;
	private onReply: ((ms: number) => void) | undefined;

	start(terminal: Terminal, onReply: (ms: number) => void): void {
		this.pause();
		this.onReply = onReply;
		// An adapter can deliver the previous renderer's reply synchronously in start().
		if (this.startupRtt !== undefined) {
			onReply(this.startupRtt);
			this.startupRtt = undefined;
		}
		this.timer = setInterval(() => {
			if (this.sentAt !== undefined || (this.input && !canProbe(this.input))) return;
			this.sentAt = performance.now();
			try {
				terminal.write("\x1b[5n");
			} catch {
				// Profiling is optional. Don't crash the renderer or drain an unsent query.
				this.sentAt = undefined;
				this.pause();
			}
		}, 250).unref();
	}

	pause(): void {
		clearInterval(this.timer);
		this.timer = undefined;
	}

	detach(): void {
		this.pause();
		this.onReply = undefined;
		this.startupRtt = undefined;
		this.input = undefined;
	}

	expirePending(): void {
		// A reply may still arrive after resume. Don't time it or send another
		// indistinguishable query until it arrives.
		if (this.sentAt !== undefined) this.sentAt = "expired";
	}

	get awaitingReply(): boolean {
		return this.sentAt !== undefined;
	}

	get pendingMs(): number | undefined {
		return typeof this.sentAt === "number" ? Math.round(performance.now() - this.sentAt) : undefined;
	}

	consume(sequence: string): boolean {
		if ((!this.onReply && !this.awaitingReply) || !isStatusReply(sequence)) return false;
		if (typeof this.sentAt === "number") {
			const elapsed = performance.now() - this.sentAt;
			if (this.onReply) this.onReply(elapsed);
			else this.startupRtt = elapsed;
		}
		this.sentAt = undefined;
		return true;
	}
}

type Drain = {
	idleMs: number;
	phase: "releasing" | "ready" | "failed";
	promise: Promise<void>;
	adapterStarted?: boolean;
	successor?: Promise<void>;
	onData(): void;
	finish(successor?: Promise<void>): void;
};

/** One input stream can outlive several renderers. Only the probe and its possible reply survive restoration. */
export class TerminalSession {
	readonly probe = new TerminalProbe();
	private drain: Drain | undefined;
	private readonly adapterPrefix: { data: string; dispatch: ((data: string) => void) | undefined }[] = [];
	private pairSuffixTimer: NodeJS.Timeout | undefined;
	private quiet = false;

	get acceptsInput(): boolean {
		return !this.quiet && !this.drain;
	}

	get outputPaused(): boolean {
		return this.quiet;
	}

	quiesce(): void {
		this.quiet = true;
		this.probe.pause();
	}

	beginRestoration(): void {
		this.quiet = false;
		this.probe.detach();
		clearTimeout(this.pairSuffixTimer);
		// Only reply bytes survive a switch, never the old renderer's input handler.
		for (const part of this.adapterPrefix) part.dispatch = undefined;
		this.drain?.finish();
		this.drain = undefined;
	}

	private replayAdapterPrefix(): void {
		// A stale callback can disprove a prefix, but cannot take ownership of its keys.
		for (const part of this.adapterPrefix.splice(0)) {
			if (this.acceptsInput) part.dispatch?.(part.data);
		}
	}

	/** A custom parser may time out and emit a possible status reply as several events. */
	acceptAdapterInput(data: string, dispatch: ((data: string) => void) | undefined): void {
		const prefix = this.adapterPrefix;
		if (prefix.length && data) {
			clearTimeout(this.pairSuffixTimer);
			const paired = prefix[0]!.data === ESC_PAIR;
			const candidate =
				prefix
					.map((part) => part.data)
					.join("")
					.slice(paired ? 1 : 0) + data;
			const reply = candidate.slice(0, 4);
			if (isStatusReply(reply)) {
				prefix.length = 0;
				this.accept(reply);
				data = candidate.slice(reply.length);
				if (!data) return;
			} else if (!STATUS_PREFIX.test(candidate)) {
				this.replayAdapterPrefix();
			} else if (paired && this.acceptsInput) {
				// As in StdinBuffer, typing after a dispatched pair has its own timeout.
				this.pairSuffixTimer = setTimeout(() => {
					if (this.acceptsInput) this.replayAdapterPrefix();
				}, DEFAULT_SEQUENCE_TIMEOUT_MS);
			}
		}
		if (this.probe.awaitingReply && data) {
			if (data === ESC_PAIR) {
				// Preserve the original key while allowing its final Escape to introduce a reply.
				prefix.push({ data, dispatch: undefined });
			} else if (prefix.length || STATUS_PREFIX.test(data)) {
				prefix.push({ data, dispatch });
				this.onData();
				return;
			}
		}
		if (this.accept(data)) dispatch?.(data);
	}

	/** Replies still belong to this session after user input has been revoked. */
	accept(sequence: string): boolean {
		if (this.probe.consume(sequence) || !this.acceptsInput) {
			this.onData();
			return false;
		}
		return true;
	}

	onData(): void {
		this.drain?.onData();
	}

	/** Keep the reply callback attached until the reply and requested quiet period, or the deadline. */
	drainInput(
		maxMs: number,
		idleMs: number,
		{ adapter, releaseKeyboardModes }: { adapter?: Terminal; releaseKeyboardModes?: () => void },
	): Promise<void> {
		// A shell exit supersedes an editor handoff, never the other way around.
		const previous = this.drain;
		if (previous && previous.phase !== "failed" && previous.idleMs >= idleMs) return previous.promise;
		this.probe.pause();
		// Once release starts it owns the adapter. A stronger drain waits for that
		// release and keeps observing quiet time until both conditions are met.
		const shared = previous?.adapterStarted && previous.phase !== "failed" ? previous.promise : undefined;
		let waitingForRelease = !!shared;
		const deadlineAt = performance.now() + maxMs;
		const done = Promise.withResolvers<void>();
		let idle: NodeJS.Timeout | undefined;
		let finished = false;
		const finish = (successor?: Promise<void>) => {
			// A reply may have resolved the wait but not yet run the queued release.
			if (successor) drain.successor = successor;
			if (finished) return;
			finished = true;
			clearTimeout(deadline);
			clearTimeout(idle);
			if (!successor) this.probe.expirePending();
			done.resolve(successor);
		};
		let expired = false;
		const deadline = setTimeout(() => {
			expired = true;
			finish();
		}, maxMs);
		const onIdle = () => {
			idle = undefined;
			if (!waitingForRelease) finish();
		};
		const onData = () => {
			if (drain.phase !== "ready" || finished || this.probe.pendingMs !== undefined) return;
			clearTimeout(idle);
			if (idleMs === 0) onIdle();
			else idle = setTimeout(onIdle, idleMs);
		};
		const drain: Drain = { idleMs, phase: "releasing", promise: done.promise, onData, finish };
		this.drain = drain;
		// Revoke input and start the deadline before writing to a potentially slow tty.
		// Only count quiet time after a successful reset. A failed reset can be retried.
		if (releaseKeyboardModes) {
			previous?.finish(drain.promise);
			try {
				releaseKeyboardModes();
			} catch (error) {
				drain.phase = "failed";
				throw error;
			}
		}
		drain.phase = "ready";
		onData();
		if (adapter) {
			const immediate = finished && !shared ? Promise.withResolvers<void>() : undefined;
			if (shared) {
				drain.adapterStarted = true;
				drain.promise = shared.then(() => {
					waitingForRelease = false;
					if (!idle) finish();
					return done.promise;
				});
			} else if (immediate) {
				// Publish the release before calling an adapter that may reenter drainInput.
				drain.adapterStarted = true;
				drain.promise = immediate.promise;
			} else {
				drain.promise = done.promise.then(() => {
					if (this.drain !== drain) return drain.successor;
					drain.adapterStarted = true;
					const remaining = expired ? 0 : Math.max(0, Math.ceil(deadlineAt - performance.now()));
					return adapter.drainInput(remaining, 0);
				});
			}
			void drain.promise.catch(() => {
				drain.phase = "failed";
				finish();
			});
			if (!shared) previous?.finish(drain.promise);
			if (immediate) {
				try {
					immediate.resolve(adapter.drainInput(maxMs, 0));
				} catch (error) {
					drain.phase = "failed";
					immediate.reject(error);
					throw error;
				}
			}
		}
		return drain.promise;
	}
}
