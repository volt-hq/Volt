import { Buffer } from "node:buffer";
import { getEventListeners } from "node:events";
import { expect, it } from "vitest";
import { encodeProbeReply } from "../src/core/review-probe/frames.ts";
import { client, files, probePlan, release, success } from "./utilities/probe-client.ts";

const finished = encodeProbeReply({ type: "finished", outcome: "released" });
const profiles = [
	{ scope: "linux-slice", side: 52000, pair: 122000, reserve: 10000 },
	{ scope: "darwin-product", side: 122000, pair: 302000, reserve: 20000 },
] as const;

it.each(profiles)(
	"$scope bounds an unanswered open and stalled exit with separate deadlines",
	async ({ scope, pair, reserve }) => {
		const { helper, clock, open, signal } = client(probePlan(true, scope));
		const opening = open();
		clock.advance(pair - 1);
		expect(helper.livenessClosed).toBe(false);
		clock.advance(1);
		expect(helper.livenessClosed && helper.requestClosed).toBe(true);
		helper.send(finished);
		helper.eof();
		clock.advance(reserve - 1);
		expect(helper.kills).toBe(0);
		clock.advance(1);
		await expect(opening).rejects.toThrow(/cleanup/i);
		expect(helper.kills).toBe(1);
		expect(helper.disposed).toBe(true);
		expect(clock.pending).toBe(0);
		expect(getEventListeners(signal, "abort")).toHaveLength(0);
	},
);

it.each(profiles)("$scope starts each side clock at its first write, not open or drain", async ({ scope, side }) => {
	const { helper, clock, ready, signal, plan } = client(probePlan(true, scope));
	const pair = await ready();
	clock.advance(1000);
	helper.stallWrite = 2;
	const running = pair.run("base", files, signal);
	expect(helper.writes).toBe(2);
	clock.advance(side - 1);
	expect(helper.requestClosed).toBe(false);
	clock.advance(1);
	expect(helper.requestClosed).toBe(true);
	release(helper);
	await expect(running).resolves.toEqual({
		status: "timeout",
		side: "base",
		nonce: plan.nonces.base,
		planDigest: plan.digest,
	});
	await expect(pair.finish()).rejects.toMatchObject({ reason: "timeout" });
	expect(helper.requests).toHaveLength(1);
	expect(helper.kills).toBe(0);
	expect(clock.pending).toBe(0);
});

it("uses the earlier pair deadline on head even if the side limit has not elapsed", async () => {
	const { helper, clock, open, signal, plan } = client();
	const opening = open();
	clock.advance(80_000);
	helper.reply({ type: "ready" });
	const pair = await opening;
	if ("refused" in pair) throw new Error("Expected admission");
	const base = pair.run("base", files, signal);
	await helper.request(1);
	clock.advance(20_000);
	helper.reply(success(plan, "base"));
	await base;
	const head = pair.run("head", files, signal);
	await helper.request(2);
	clock.advance(22_000, false);
	helper.reply(success(plan, "head"));
	expect(helper.requestClosed).toBe(true);
	release(helper);
	await expect(head).resolves.toEqual({
		status: "timeout",
		side: "head",
		nonce: plan.nonces.head,
		planDigest: plan.digest,
	});
	expect(clock.pending).toBe(0);
});

it.each([0, 1, 5, 61, 62])("discards a late result split at %i but recognizes a framed release", async (split) => {
	const { helper, clock, ready, signal, plan } = client();
	const pair = await ready();
	const base = pair.run("base", files, signal);
	await helper.request(1);
	const result = encodeProbeReply(success(plan, "base"));
	helper.send(result.subarray(0, split));
	clock.advance(52000, false);
	const before = helper.bytesRead;
	helper.send(Buffer.concat([result.subarray(split), finished]));
	helper.exit();
	helper.eof();
	await expect(base).resolves.toEqual({
		status: "timeout",
		side: "base",
		nonce: plan.nonces.base,
		planDigest: plan.digest,
	});
	expect(helper.bytesRead - before).toBe(64 - split);
	expect(helper.requests).toHaveLength(2);
	expect(clock.pending).toBe(0);
});

it.each(["truncated", "trailing", "quarantine", "flood", "missing EOF"])(
	"never confirms cleanup on %s after a side abort",
	async (variant) => {
		const { helper, clock, ready, signal, plan } = client();
		const pair = await ready();
		const base = pair.run("base", files, signal);
		await helper.request(1);
		const result = encodeProbeReply(success(plan, "base"));
		if (variant === "truncated") helper.send(result.subarray(0, 5));
		clock.advance(52000);
		const before = helper.bytesRead;
		if (variant === "flood") helper.send(Buffer.concat([result, finished, Buffer.alloc(1024 * 1024)]));
		else {
			if (variant === "quarantine") helper.reply({ type: "result", lifecycle: "cleanup" });
			helper.send(finished);
			if (variant === "trailing") helper.send(Buffer.from([0x31]));
		}
		helper.exit();
		if (variant !== "missing EOF") helper.eof();
		else clock.advance(10000);
		await expect(base).rejects.toMatchObject({ reason: "cleanup", initiatedBy: "timeout" });
		expect(helper.bytesRead - before).toBeLessThanOrEqual(64);
		expect(helper.kills).toBe(0);
		expect(clock.pending).toBe(0);
	},
);

it.each(["request", "reply", "idle", "finish"])(
	"cancels mid-%s, joins teardown and never writes again",
	async (stage) => {
		const { helper, control, signal, clock, ready, plan } = client();
		const pair = await ready();
		const sideSignal = new AbortController();
		if (stage === "request") helper.stallWrite = 3;
		const running =
			stage === "idle" ? undefined : stage === "finish" ? pair.finish() : pair.run("base", files, sideSignal.signal);
		const bytes = encodeProbeReply(success(plan, "base"));
		if (stage === "reply") {
			await helper.request(1);
			helper.send(bytes.subarray(0, 31));
		}
		if (stage === "request") {
			await Promise.resolve();
			expect(helper.writes).toBe(3);
			sideSignal.abort();
		} else control.abort();
		expect(helper.requestClosed && helper.livenessClosed).toBe(true);
		const writes = helper.writes;
		const completion = stage === "finish" ? running : pair.finish();
		if (stage === "reply") helper.send(bytes.subarray(31));
		release(helper);
		if (running) await expect(running).rejects.toMatchObject({ name: "AbortError" });
		await expect(completion).rejects.toMatchObject({ name: "AbortError" });
		expect(helper.writes).toBe(writes);
		expect(helper.kills).toBe(0);
		expect(clock.pending).toBe(0);
		expect(getEventListeners(signal, "abort")).toHaveLength(0);
		expect(getEventListeners(sideSignal.signal, "abort")).toHaveLength(0);
	},
);

it("keeps a single cleanup reserve across failure, cancellation and a hung drain", async () => {
	const { helper, control, clock, open } = client();
	const opening = open();
	helper.fail();
	clock.advance(9000);
	control.abort();
	clock.advance(1000);
	await expect(opening).rejects.toMatchObject({ name: "AbortError" });
	expect(helper.kills).toBe(1);
	expect(clock.pending).toBe(0);
});

it("can confirm cleanup after a complete wrong-side result, never accepting that result", async () => {
	const { helper, clock, ready, plan, signal } = client();
	const pair = await ready();
	const base = pair.run("base", files, signal);
	await helper.request(1);
	helper.reply(success(plan, "head"));
	expect(helper.livenessClosed).toBe(true);
	release(helper);
	await expect(base).rejects.toThrow(/protocol/i);
	expect(clock.pending).toBe(0);
});

it("bounds a stuck write even if the adapter fails to unblock it or kill the helper", async () => {
	const { helper, clock, open } = client();
	helper.writeRequest = () => new Promise(() => {});
	helper.closeRequest = () => {
		throw new Error("broken pipe");
	};
	helper.kill = () => {
		throw new Error("already gone");
	};
	const opening = open();
	clock.advance(122000);
	expect(helper.livenessClosed).toBe(true);
	clock.advance(10000);
	await expect(opening).rejects.toThrow(/cleanup/i);
	expect(clock.pending).toBe(0);
});

it("rejects a late open on cancellation even after a clean abort release", async () => {
	const { helper, control, clock, open } = client();
	const opening = open();
	control.abort();
	helper.reply({ type: "ready" });
	release(helper);
	await expect(opening).rejects.toMatchObject({ name: "AbortError" });
	expect(helper.requests).toHaveLength(1);
	expect(clock.pending).toBe(0);
});

it("expires before accepting buffered terminal bytes after sleep", async () => {
	const { helper, clock, ready } = client();
	const pair = await ready();
	const finishing = pair.finish();
	clock.advance(122000, false);
	release(helper);
	await expect(finishing).rejects.toMatchObject({ reason: "timeout" });
	expect(clock.pending).toBe(0);
});
