import type { ReviewSnapshotSide } from "../review-snapshot.ts";
import {
	createProbeReplyReader,
	encodeProbeRequest,
	ProbeFrameError,
	type ProbeHelperRequest,
	type ProbeOpenRecord,
	probeResultObservation,
} from "./frames.ts";
import type { ProbePlan } from "./plan.ts";
import {
	type ProbeInputFile,
	type ProbePair,
	type ProbeRefusal,
	type ProbeRunner,
	ProbeRunnerFailure,
	probeOpenRecord,
} from "./runner.ts";
import { type ProbeResponse, ProbeTranscript } from "./transcript.ts";
import type { ProbeClock, ProbeTransport, StartProbeTransport } from "./transport.ts";

// Helper profile ceilings plus the independent two-second host backstop, in milliseconds.
const LIMITS = {
	"linux-slice": { pair: 122_000, side: 52_000, reserve: 10_000 },
	"darwin-product": { pair: 302_000, side: 122_000, reserve: 20_000 },
};
const DRAIN_BYTES = 64;
type Interruption = "cancelled" | "timeout" | "protocol";

/** Internal only. No production host supplies the helper transport. */
export function createHelperProbeRunner(start: StartProbeTransport, clock: ProbeClock): ProbeRunner {
	return {
		async open(plan, signal, identity) {
			if (signal.aborted) throw new DOMException("Review probe cancelled.", "AbortError");
			const record = probeOpenRecord(plan, identity);
			const pair = new HelperPair(plan, record, start, clock, signal);
			return pair.open();
		},
	};
}

class HelperPair implements ProbePair {
	private readonly plan: ProbePlan;
	private readonly record: ProbeOpenRecord;
	private readonly transport: ProbeTransport;
	private readonly transcript: ProbeTranscript;
	private readonly reader: ReturnType<typeof createProbeReplyReader>;
	private readonly clock: ProbeClock;
	private readonly signal: AbortSignal;
	private readonly pairDeadline: number;
	private deadline: number;
	private cancelAlarm?: () => void;
	private readonly interrupted = Promise.withResolvers<void>();
	private readonly ended = Promise.withResolvers<void>();
	private pending?: PromiseWithResolvers<ProbeResponse | undefined>;
	private submitted = false;
	private eof = false;
	private exited = false;
	private exitOk = false;
	private released = false;
	private lostFraming = false;
	private disposed = false;
	private aborted?: Interruption;
	private sideFailure?: ProbeRunnerFailure["initiatedBy"];
	private remaining = DRAIN_BYTES;

	constructor(
		plan: ProbePlan,
		record: ProbeOpenRecord,
		start: StartProbeTransport,
		clock: ProbeClock,
		signal: AbortSignal,
	) {
		this.plan = plan;
		this.record = record;
		this.transcript = new ProbeTranscript(plan, record);
		this.reader = createProbeReplyReader(record);
		this.signal = signal;
		this.clock = clock;
		this.pairDeadline = clock.now() + LIMITS[plan.recipe.scope].pair;
		this.deadline = this.pairDeadline;
		this.transport = start({
			readable: (read) => this.readable(read),
			eof: () => {
				this.check();
				this.eof = true;
				if (!this.transcript.terminal) this.abort("protocol");
				this.settle();
			},
			exit: (code, signal) => {
				this.exited = true;
				this.exitOk = code === 0 && signal === null;
				this.check();
				if (!this.exitOk || !this.pending) this.abort("protocol");
				this.settle();
			},
			failed: () => {
				this.check();
				this.abort("protocol");
			},
		});
		signal.addEventListener("abort", this.cancel, { once: true });
		this.arm(this.pairDeadline);
	}

	private readonly cancel = () => {
		if (this.aborted) this.aborted = "cancelled";
		else this.abort("cancelled");
	};

	private arm(deadline: number) {
		this.cancelAlarm?.();
		this.deadline = deadline;
		this.cancelAlarm = this.clock.scheduleAt(deadline, () => this.check());
	}

	/** A queued success can run ahead of an expired timer on wake. */
	private check() {
		if (this.disposed) return;
		if (!this.aborted && this.signal.aborted) this.cancel();
		if (this.clock.now() < this.deadline) return;
		if (!this.aborted) {
			this.abort("timeout");
			return;
		}
		// The reserve is one absolute deadline for both drain and exit. Never wait again after kill.
		this.lostFraming = true;
		try {
			if (!this.exited) this.transport.kill();
		} catch {
			// An unsuccessful kill cannot extend the wait or establish release.
		}
		this.dispose();
		this.ended.resolve();
	}

	private dispose() {
		if (this.disposed) return;
		this.disposed = true;
		this.cancelAlarm?.();
		this.signal.removeEventListener("abort", this.cancel);
		try {
			this.transport.dispose();
		} catch {
			// Disposing local handles cannot replace the release evidence or leak adapter errors.
		}
	}

	private settle() {
		if (!this.exited || !(this.eof || this.lostFraming)) return;
		if (this.aborted) this.dispose();
		this.ended.resolve();
	}

	private abort(reason: Interruption) {
		if (this.aborted || this.disposed) return;
		this.aborted = reason;
		this.arm(this.clock.now() + LIMITS[this.plan.recipe.scope].reserve);
		this.interrupted.resolve();
		this.pending?.resolve(undefined);
		try {
			this.transport.closeRequest();
		} catch {
			// Liveness still has to close if the request pipe broke.
		}
		try {
			this.transport.closeLiveness();
		} catch {
			// Continue enforcing the same cleanup deadline.
		}
		this.settle();
	}

	private async afterAbort(): Promise<never> {
		await this.ended.promise;
		if (this.aborted === "cancelled" || this.signal.aborted)
			throw new DOMException("Review probe cancelled.", "AbortError");
		const reason = this.aborted ?? "protocol";
		if (!this.released || !this.eof || !this.exitOk || this.lostFraming) {
			throw new ProbeRunnerFailure("cleanup", this.sideFailure ?? reason);
		}
		throw new ProbeRunnerFailure(reason);
	}

	private readable(read: (limit: number) => Uint8Array) {
		this.check();
		if (this.disposed || this.lostFraming) return false;
		try {
			if (!this.remaining || this.eof || this.transcript.terminal) throw new ProbeFrameError("trailing");
			const bytes = read(this.remaining);
			if (this.aborted) this.remaining -= bytes.length;
			// Preserve partial frames across abort. Never search a truncated result for a finished suffix.
			for (let i = 0; i < bytes.length; i++) {
				if (!this.aborted && (!this.submitted || !this.transcript.expectsReply))
					throw new ProbeFrameError("sequence");
				const [message] = this.reader.push(bytes.subarray(i, i + 1));
				if (!message) continue;
				let response: ProbeResponse;
				try {
					response = this.transcript.received(message, !!this.aborted);
				} catch (error) {
					// A valid result answering the wrong side is a protocol fault at a known frame boundary.
					// The same decoder can still confirm an ensuing abort release.
					if (
						!this.aborted &&
						error instanceof ProbeFrameError &&
						error.kind === "identity" &&
						i + 1 === bytes.length
					) {
						this.abort("protocol");
						return true;
					}
					throw error;
				}
				if (response.type === "finished") this.released = response.outcome === "released";
				if (!this.aborted) this.pending?.resolve(response);
				if (this.transcript.terminal && i + 1 < bytes.length) throw new ProbeFrameError("trailing");
			}
			return true;
		} catch {
			this.lostFraming = true;
			this.abort("protocol");
			this.settle();
			return false;
		}
	}

	private async write(chunks: readonly Uint8Array[]) {
		for (const [index, chunk] of chunks.entries()) {
			await this.transport.writeRequest(chunk, (last) => {
				this.check();
				if (this.aborted) return false;
				// A reply can race the final write callback, but never the submission itself.
				this.submitted = last && index === chunks.length - 1;
				return true;
			});
		}
	}

	private async exchange(message: ProbeHelperRequest): Promise<ProbeResponse> {
		this.check();
		if (this.aborted) return this.afterAbort();
		if (this.pending || this.disposed || this.exited) throw new ProbeFrameError("sequence");
		// An empty last file has no body; the helper can reply as soon as it receives its header.
		const chunks = encodeProbeRequest(message).filter((chunk) => chunk.length > 0);
		this.transcript.sent(message);
		const pending = Promise.withResolvers<ProbeResponse | undefined>();
		this.pending = pending;
		if (message.type === "side")
			this.arm(Math.min(this.pairDeadline, this.clock.now() + LIMITS[this.plan.recipe.scope].side));
		try {
			await Promise.race([this.write(chunks), this.interrupted.promise]);
			this.check();
			const response = await pending.promise;
			this.check();
			if (this.transcript.terminal) await this.ended.promise;
			this.check();
			if (this.aborted || !response) return this.afterAbort();
			if (this.transcript.terminal) this.dispose();
			else if (this.exited) {
				this.abort("protocol");
				return this.afterAbort();
			}
			return response;
		} catch {
			this.check();
			this.abort("protocol");
			return this.afterAbort();
		} finally {
			if (message.type === "side" && !this.aborted) this.arm(this.pairDeadline);
			this.pending = undefined;
			this.submitted = false;
		}
	}

	async open(): Promise<ProbePair | { refused: ProbeRefusal }> {
		const response = await this.exchange({ type: "open", record: this.record });
		if (response.type === "refused") return { refused: response.reason };
		return this;
	}

	async run(side: ReviewSnapshotSide, files: readonly ProbeInputFile[], signal: AbortSignal) {
		if (signal.aborted) this.cancel();
		const listen = signal !== this.signal && !this.pending;
		if (listen) signal.addEventListener("abort", this.cancel, { once: true });
		const { nonces, planDigest, recipeId, fixtureSetId } = this.record;
		const { selector } = this.plan;
		try {
			const response = await this.exchange({
				type: "side",
				request: {
					side,
					files,
					nonce: nonces[side],
					planDigest,
					recipeId,
					fixtureSetId,
					subject: selector.subject,
					range: selector[side],
				},
			});
			if (response.type !== "observation") throw new ProbeFrameError("sequence");
			const { status } = response.observation;
			if (status !== "success" && status !== "cancelled") this.sideFailure = status;
			return response.observation;
		} catch (error) {
			if (error instanceof ProbeRunnerFailure && error.reason === "timeout") {
				return probeResultObservation({ type: "result", lifecycle: "timeout" }, side, this.record);
			}
			throw error;
		} finally {
			if (listen) signal.removeEventListener("abort", this.cancel);
		}
	}

	async finish() {
		const response = await this.exchange({ type: "finish" });
		if (response.type !== "finished" || response.outcome !== "released") {
			throw new ProbeRunnerFailure("cleanup", this.sideFailure);
		}
	}
}
