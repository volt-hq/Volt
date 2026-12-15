import { Buffer } from "node:buffer";
import { expect, it, vi } from "vitest";
import { encodeProbeRequest, type ProbeOpenRecord } from "../src/core/review-probe/frames.ts";
import { FakeProbeHelper, ManualProbeClock } from "./utilities/probe-helper.ts";

const record: ProbeOpenRecord = {
	principal: { uid: 501 },
	policyDigest: "1".repeat(64),
	planDigest: "2".repeat(64),
	nonces: { base: "3".repeat(32), head: "4".repeat(32) },
	projectId: "project",
	packId: "pack",
	recipeId: "recipe",
	fixtureSetId: "fixture",
};

it("delivers fragmented requests, bounded results and independent exit and EOF events", async () => {
	const helper = new FakeProbeHelper();
	const events: string[] = [];
	const transport = helper.start({
		readable(read) {
			events.push(Buffer.from(read(1)).toString("hex"));
			return true;
		},
		eof: () => events.push("EOF"),
		exit: (code, signal) => events.push(`${code}:${signal}`),
		failed: () => events.push("failed"),
	});
	const message = { type: "open", record } as const;
	for (const byte of encodeProbeRequest(message)[0]) await transport.writeRequest(Buffer.from([byte]));
	expect(await helper.request(0)).toEqual(message);
	helper.reply({ type: "refused", reason: "busy" });
	helper.exit(null, "SIGTERM");
	expect(events).toEqual(["12", "02", "null:SIGTERM"]);
	helper.eof();
	expect(events.at(-1)).toBe("EOF");
	transport.dispose();
});

it("interrupts a backpressured request without losing liveness or result delivery", async () => {
	const helper = new FakeProbeHelper();
	helper.stallWrite = 1;
	const transport = helper.start({
		readable: (read) => {
			read(64);
			return true;
		},
		eof: vi.fn(),
		exit: vi.fn(),
		failed: vi.fn(),
	});
	const writing = transport.writeRequest(encodeProbeRequest({ type: "open", record })[0]);
	transport.closeRequest();
	await expect(writing).rejects.toThrow("interrupted");
	expect(helper.requests).toHaveLength(0);
	expect(helper.livenessClosed).toBe(false);
	transport.closeLiveness();
	helper.send(Buffer.alloc(65));
	expect(helper.bytesRead).toBe(65);
	transport.dispose();
	helper.reply({ type: "ready" });
	expect(helper.bytesRead).toBe(65);
});

it("lets elapsed time cross deadlines before timers are delivered", () => {
	const clock = new ManualProbeClock();
	const wake = vi.fn();
	const cancel = clock.scheduleAt(5, wake);
	clock.scheduleAt(10, wake);
	clock.advance(11, false);
	expect(clock.now()).toBe(11);
	expect(wake).not.toHaveBeenCalled();
	cancel();
	clock.advance(0);
	expect(wake).toHaveBeenCalledTimes(1);
	expect(clock.pending).toBe(0);
});
