import {
	createProbeRequestReader,
	encodeProbeReply,
	type ProbeHelperReply,
	type ProbeHelperRequest,
} from "../../src/core/review-probe/frames.ts";
import type {
	ProbeClock,
	ProbeTransport,
	ProbeTransportEvents,
	StartProbeTransport,
} from "../../src/core/review-probe/transport.ts";

/** Move elapsed time independently of delivering queued wake-ups, as when waking from sleep. */
export class ManualProbeClock implements ProbeClock {
	private elapsed = 0;
	private readonly alarms = new Set<{ deadline: number; wake: () => void }>();

	now() {
		return this.elapsed;
	}

	get pending() {
		return this.alarms.size;
	}

	scheduleAt(deadline: number, wake: () => void) {
		const alarm = { deadline, wake };
		this.alarms.add(alarm);
		return () => this.alarms.delete(alarm);
	}

	advance(ms: number, deliver = true) {
		this.elapsed += ms;
		if (!deliver) return;
		for (const alarm of [...this.alarms]) {
			if (alarm.deadline <= this.elapsed && this.alarms.delete(alarm)) alarm.wake();
		}
	}
}

/** Byte-level helper for testing the client, not a substitute for the runner under test. */
export class FakeProbeHelper implements ProbeTransport {
	private readonly reader = createProbeRequestReader();
	private events?: ProbeTransportEvents;
	private received = Promise.withResolvers<void>();
	private blocked?: PromiseWithResolvers<void>;
	private reading = true;
	readonly requests: ProbeHelperRequest[] = [];
	readonly clock = new ManualProbeClock();
	requestClosed = false;
	livenessClosed = false;
	disposed = false;
	kills = 0;
	bytesRead = 0;
	writes = 0;
	stallWrite?: number;
	onRequest?: (request: ProbeHelperRequest) => void;
	onClose?: () => void;

	readonly start: StartProbeTransport = (events) => {
		if (this.events) throw new Error("Helper started twice");
		this.events = events;
		return this;
	};

	async request(index: number) {
		while (this.requests.length <= index) await this.received.promise;
		return this.requests[index];
	}

	async writeRequest(chunk: Uint8Array, beforeSlice?: (last: boolean) => boolean) {
		if (this.requestClosed || this.disposed || beforeSlice?.(true) === false) throw new Error("Request closed");
		if (++this.writes === this.stallWrite) {
			this.blocked = Promise.withResolvers<void>();
			await this.blocked.promise;
		}
		for (const message of this.reader.push(chunk)) {
			this.requests.push(message);
			this.received.resolve();
			this.received = Promise.withResolvers<void>();
			this.onRequest?.(message);
		}
	}

	reply(message: ProbeHelperReply) {
		this.send(encodeProbeReply(message));
	}

	send(bytes: Uint8Array) {
		let offset = 0;
		while (offset < bytes.length && this.events && this.reading && !this.disposed) {
			const start = offset;
			this.reading = this.events.readable((limit) => {
				const chunk = bytes.subarray(offset, offset + limit);
				offset += chunk.length;
				this.bytesRead += chunk.length;
				return chunk;
			});
			if (this.reading && offset === start) throw new Error("Result reader made no progress");
		}
	}

	eof() {
		if (this.reading && !this.disposed) this.events?.eof();
	}

	exit(code: number | null = 0, signal: string | null = null) {
		if (!this.disposed) this.events?.exit(code, signal);
	}

	fail() {
		if (!this.disposed) this.events?.failed();
	}

	closeRequest() {
		this.requestClosed = true;
		this.blocked?.reject(new Error("Write interrupted"));
	}

	closeLiveness() {
		if (this.livenessClosed) return;
		this.livenessClosed = true;
		this.onClose?.();
	}

	kill() {
		this.kills++;
	}

	dispose() {
		this.disposed = true;
		this.closeRequest();
		this.closeLiveness();
	}
}
