import { performance } from "node:perf_hooks";
import { isStatusReply } from "./stdin-buffer.ts";
import type { Terminal } from "./terminal.ts";

export class TerminalProbe {
	private timer: NodeJS.Timeout | undefined;
	private sentAt: number | "expired" | undefined;
	private onReply: ((ms: number) => void) | undefined;

	start(terminal: Terminal, onReply: (ms: number) => void): void {
		this.pause();
		this.onReply = onReply;
		this.timer = setInterval(() => {
			if (this.sentAt !== undefined) return;
			this.sentAt = performance.now();
			terminal.write("\x1b[5n");
		}, 250).unref();
	}

	pause(): void {
		clearInterval(this.timer);
		this.timer = undefined;
	}

	detach(): void {
		this.pause();
		this.onReply = undefined;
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
		if (this.probe.consume(sequence)) {
			this.onData();
			return false;
		}
		return this.acceptsInput;
	}

	onData(): void {
		this.drain?.onData();
	}

	/** A custom adapter may detach its only reply callback as soon as drainInput is called. */
	handoff(terminal: Terminal, maxMs: number): Promise<void> {
		if (this.drain) return this.drain.promise;
		const drain = this.startDrain(maxMs, 0);
		if (this.probe.pendingMs === undefined) {
			// Without a reply to wait for, release the adapter in the shortcut's turn.
			drain.promise = terminal.drainInput(maxMs, 0);
			return drain.promise;
		}
		const deadline = performance.now() + maxMs;
		drain.promise = drain.promise.then(() => {
			// A stop/restart while waiting must not detach the next renderer.
			if (this.drain !== drain) return;
			const remaining = Math.max(0, Math.ceil(deadline - performance.now()));
			return terminal.drainInput(remaining, 0);
		});
		return drain.promise;
	}

	drainInput(maxMs: number, idleMs: number): Promise<void> {
		if (this.drain && this.drain.idleMs >= idleMs) return this.drain.promise;
		return this.startDrain(maxMs, idleMs).promise;
	}

	private startDrain(maxMs: number, idleMs: number): Drain {
		// A shell exit supersedes an editor handoff, even if its promise has already settled.
		// Never let a subsequent handoff weaken the shell's quiet period.
		const previous = this.drain;
		this.probe.pause();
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
		const deadline = setTimeout(finish, maxMs);
		const onData = () => {
			if (finished || this.probe.pendingMs !== undefined) return;
			clearTimeout(idle);
			if (idleMs === 0) finish();
			else idle = setTimeout(finish, idleMs);
		};
		this.drain = { idleMs, promise: done.promise, onData, finish };
		// Clear the old timers without expiring the reply the successor is waiting for.
		previous?.finish(done.promise);
		onData();
		return this.drain;
	}
}
