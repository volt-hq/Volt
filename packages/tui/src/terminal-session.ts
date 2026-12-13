import { performance } from "node:perf_hooks";
import { canProbe, isStatusReply, type StdinBuffer } from "./stdin-buffer.ts";
import type { Terminal } from "./terminal.ts";

export class TerminalProbe {
	input: StdinBuffer | undefined;
	private timer: NodeJS.Timeout | undefined;
	private sentAt: number | "expired" | undefined;
	private onReply: ((ms: number) => void) | undefined;

	start(terminal: Terminal, onReply: (ms: number) => void): void {
		this.pause();
		this.onReply = onReply;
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
		if (typeof this.sentAt === "number") this.onReply?.(performance.now() - this.sentAt);
		this.sentAt = undefined;
		return true;
	}
}

type Drain = {
	idleMs: number;
	phase: "releasing" | "ready" | "failed";
	promise: Promise<void>;
	onData(): void;
	finish(successor?: Promise<void>): void;
};

/** One input stream can outlive several renderers. Only the probe survives restoration. */
export class TerminalSession {
	readonly probe = new TerminalProbe();
	private drain: Drain | undefined;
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
		this.drain?.finish();
		this.drain = undefined;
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
		const deadlineAt = performance.now() + maxMs;
		const done = Promise.withResolvers<void>();
		let idle: NodeJS.Timeout | undefined;
		let finished = false;
		const finish = (successor?: Promise<void>) => {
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
		const onData = () => {
			if (drain.phase !== "ready" || finished || this.probe.pendingMs !== undefined) return;
			clearTimeout(idle);
			if (idleMs === 0) finish();
			else idle = setTimeout(finish, idleMs);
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
			// Custom adapters may detach immediately. The session already waited for quiet,
			// so only pass on the remaining budget, with no second idle delay.
			if (finished) {
				// An editor shortcut without a pending reply releases input in the same turn.
				drain.promise = adapter.drainInput(maxMs, 0);
			} else {
				drain.promise = done.promise.then(() => {
					// A stop/restart or stronger drain must not detach the next renderer.
					if (this.drain !== drain) return;
					const remaining = expired ? 0 : Math.max(0, Math.ceil(deadlineAt - performance.now()));
					return adapter.drainInput(remaining, 0);
				});
			}
			previous?.finish(drain.promise);
		}
		return drain.promise;
	}
}
