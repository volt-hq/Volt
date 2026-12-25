import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	createProbeReplyReader,
	createProbeRequestReader,
	encodeProbeReply,
	ProbeFrameError,
	type ProbeFrameErrorKind,
} from "../src/core/review-probe/frames.ts";
import { ProbeTranscript } from "../src/core/review-probe/transcript.ts";
import { client, files, probePlan, success } from "./utilities/probe-client.ts";

interface Vector {
	name: string;
	steps: string[];
	terminal?: "released" | "quarantined" | "refused";
	error?: ProbeFrameErrorKind;
}
const fixture: { frames: Record<string, { fd: 3 | 4; hex: string }>; vectors: Vector[] } = JSON.parse(
	readFileSync(new URL("./fixtures/review-probe/vrh1-transcript.json", import.meta.url), "utf8"),
);

function replay(steps: string[], delivery: "whole" | "fragmented" | "coalesced") {
	const [first] = createProbeRequestReader({ single: true }).push(Buffer.from(fixture.frames.open.hex, "hex"));
	if (first.type !== "open") throw new Error("Expected fixture open");
	const { record } = first;
	// Fixed wire identities, not new random nonces. The fixture's accepted baseline is 110 twice.
	const plan = { ...probePlan(), digest: record.planDigest, nonces: record.nonces };
	const transcript = new ProbeTranscript(plan, record);
	const requests = createProbeRequestReader();
	const replies = createProbeReplyReader(record);
	const chunks: { fd: 3 | 4; bytes: Buffer }[] = [];
	for (const name of steps) {
		const { fd, hex } = fixture.frames[name];
		const bytes = Buffer.from(hex, "hex");
		const last = chunks.at(-1);
		if (delivery === "coalesced" && last?.fd === fd) last.bytes = Buffer.concat([last.bytes, bytes]);
		else if (delivery === "fragmented") for (const byte of bytes) chunks.push({ fd, bytes: Buffer.from([byte]) });
		else chunks.push({ fd, bytes });
	}
	let terminal: Vector["terminal"];
	let count = 0;
	try {
		for (const { fd, bytes } of chunks) {
			if (fd === 3) {
				for (const message of requests.push(bytes)) {
					transcript.sent(message);
					count++;
				}
			} else {
				for (const message of replies.push(bytes)) {
					const response = transcript.received(message);
					if (response.type === "finished") terminal = response.outcome;
					if (response.type === "refused") terminal = "refused";
					count++;
				}
			}
		}
		requests.end();
		replies.end();
		return { terminal, count };
	} catch (error) {
		if (!(error instanceof ProbeFrameError)) throw error;
		return { error: error.kind, count };
	}
}

describe.each(["whole", "fragmented", "coalesced"] as const)("shared VRH1 transcripts (%s)", (delivery) => {
	it.each(fixture.vectors)("$name", ({ steps, error, terminal }) => {
		expect(replay(steps, delivery)).toEqual(
			error ? { error, count: steps.length - 1 } : { terminal, count: steps.length },
		);
	});
});

it.each(["open", "refusal", "ready", "base", "after base", "head", "after head", "finish"])(
	"EOF at %s does not release the pair",
	async (stage) => {
		const { helper, plan, signal, ready, open, clock } = client();
		function end() {
			helper.eof();
			helper.exit();
		}
		if (stage === "open" || stage === "refusal") {
			const opening = open();
			if (stage === "refusal") helper.send(Buffer.from([0x12]));
			end();
			await expect(opening).rejects.toMatchObject({ reason: "cleanup" });
		} else {
			const pair = await ready();
			if (stage !== "ready") {
				for (const side of ["base", "head"] as const) {
					const pending = pair.run(side, files, signal);
					await helper.request(side === "base" ? 1 : 2);
					const bytes = encodeProbeReply(success(plan, side));
					if (stage === side) {
						helper.send(bytes.subarray(0, 61));
						end();
						await expect(pending).rejects.toMatchObject({ reason: "cleanup" });
						break;
					}
					helper.send(bytes);
					await pending;
					if (stage === `after ${side}`) break;
				}
			}
			if (stage === "finish") {
				const finishing = pair.finish();
				helper.send(Buffer.from([0x31]));
				end();
				await expect(finishing).rejects.toMatchObject({ reason: "cleanup" });
			} else {
				if (!helper.disposed) end();
				await expect(pair.finish()).rejects.toMatchObject({ reason: "cleanup" });
			}
		}
		expect(helper.disposed).toBe(true);
		expect(clock.pending).toBe(0);
	},
);

it.each([true, false])("never queues a duplicate ready for the next exchange (coalesced: %s)", async (coalesced) => {
	const { open, helper } = client();
	const opening = open();
	if (coalesced) helper.send(Buffer.from([0x11, 0x11]));
	else {
		helper.reply({ type: "ready" });
		helper.reply({ type: "ready" });
	}
	helper.eof();
	helper.exit();
	await expect(opening).rejects.toMatchObject({ reason: "cleanup" });
	expect(helper.requests.map((r) => r.type)).toEqual(["open"]);
});
