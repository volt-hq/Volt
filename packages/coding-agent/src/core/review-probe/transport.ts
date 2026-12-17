/** Elapsed milliseconds, monotonic across system sleep. Timers may fire late, even after I/O on wake. */
export interface ProbeClock {
	now(): number;
	/** Schedule one wake-up and return its cancellation function. */
	scheduleAt(deadline: number, wake: () => void): () => void;
}

export interface ProbeTransportEvents {
	/**
	 * Bytes are available. Pull once, synchronously, up to the supplied bound. Offer remaining bytes
	 * again, without buffering an unbounded queue. Returning false stops further result delivery.
	 */
	readable(read: (limit: number) => Uint8Array): boolean;
	/** True result EOF, after all bytes have been consumed. Not a stream error or process exit. */
	eof(): void;
	exit(code: number | null, signal: string | null): void;
	/** A channel or process error. No diagnostics cross this boundary. */
	failed(): void;
}

/** One helper. The adapter drives liveness independently of request backpressure. */
export interface ProbeTransport {
	/**
	 * Immediately before each physical write, call beforeSlice with whether it ends this chunk.
	 * Reject without writing if it returns false. Resolve only when ready for the next chunk.
	 */
	writeRequest(chunk: Uint8Array, beforeSlice?: (last: boolean) => boolean): Promise<void>;
	/** Immediately interrupt outstanding writes. Both closes are idempotent and leave results readable. */
	closeRequest(): void;
	closeLiveness(): void;
	kill(): void;
	/** Stop all delivery and release local handles, without waiting for the helper. */
	dispose(): void;
}

/** Start one transport synchronously. Events begin only after the factory returns. */
export type StartProbeTransport = (events: ProbeTransportEvents) => ProbeTransport;
