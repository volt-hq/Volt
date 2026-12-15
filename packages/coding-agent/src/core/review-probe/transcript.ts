import type { ReviewSnapshotSide } from "../review-snapshot.ts";
import { checkProbeBase, type ProbeObservation } from "./compare.ts";
import {
	ProbeFrameError,
	type ProbeHelperReply,
	type ProbeHelperRequest,
	type ProbeOpenRecord,
	probeResultObservation,
} from "./frames.ts";
import type { ProbePlan } from "./plan.ts";

type Request = "open" | ReviewSnapshotSide | "finish";
export type ProbeResponse =
	| Exclude<ProbeHelperReply, { type: "result" }>
	| { type: "observation"; observation: ProbeObservation };

/** One conversation, on decoded messages. The codec owns framing and open-record identity. */
export class ProbeTranscript {
	private readonly plan: ProbePlan;
	private readonly record: ProbeOpenRecord;
	private next: Request | "end" = "open";
	private waiting?: Request;
	private quarantined = false;

	constructor(plan: ProbePlan, record: ProbeOpenRecord) {
		this.plan = plan;
		this.record = record;
	}

	get terminal() {
		return this.next === "end";
	}

	get expectsReply() {
		return this.waiting !== undefined;
	}

	sent(message: ProbeHelperRequest) {
		const request = message.type === "side" ? message.request.side : message.type;
		const mayFinish = request === "finish" && this.next !== "open" && !this.terminal;
		if (this.waiting || (request !== this.next && !mayFinish)) throw new ProbeFrameError("sequence");
		this.waiting = request;
	}

	received(message: ProbeHelperReply, aborting = false): ProbeResponse {
		// Liveness EOF replaces a finish request on abort. It never supersedes a terminal reply.
		const request = aborting && message.type === "finished" && !this.terminal ? "finish" : this.waiting;
		this.waiting = undefined;
		switch (message.type) {
			case "ready":
			case "refused":
				if (request !== "open") throw new ProbeFrameError("sequence");
				this.next = message.type === "ready" ? "base" : "end";
				return message;
			case "result": {
				if (request !== "base" && request !== "head") throw new ProbeFrameError("sequence");
				const observation = probeResultObservation(message, request, this.record);
				this.quarantined = message.lifecycle === "cleanup";
				// Latch eligibility before exposing rows to the caller. The tool still decides whether to proceed.
				this.next =
					!aborting && request === "base" && checkProbeBase(this.plan, observation).kind === "ready"
						? "head"
						: "finish";
				return { type: "observation", observation };
			}
			case "finished":
				if (request !== "finish" || (this.quarantined && message.outcome !== "quarantined")) {
					throw new ProbeFrameError("sequence");
				}
				this.next = "end";
				return message;
		}
	}
}
