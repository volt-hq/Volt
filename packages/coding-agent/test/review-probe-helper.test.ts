import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { encodeProbeReply, type ProbeHelperResult } from "../src/core/review-probe/frames.ts";
import { client, files, identity, probePlan, release, success } from "./utilities/probe-client.ts";

it.each([true, false])("streams one ordered pair with expected primary %s and waits for release", async (expected) => {
	const { helper, plan, ready, signal } = client(probePlan(expected));
	const pair = await ready();
	expect(helper.requests).toEqual([
		{
			type: "open",
			record: {
				...identity,
				policyDigest: plan.digests.policy,
				planDigest: plan.digest,
				nonces: plan.nonces,
				recipeId: plan.recipe.id,
				fixtureSetId: plan.recipe.fixture,
			},
		},
	]);
	await expect(pair.run("head", files, signal)).rejects.toMatchObject({ kind: "sequence" });
	const base = pair.run("base", files, signal);
	await expect(pair.run("base", files, signal)).rejects.toMatchObject({ kind: "sequence" });
	await expect(pair.finish()).rejects.toMatchObject({ kind: "sequence" });
	expect(await helper.request(1)).toMatchObject({
		type: "side",
		request: {
			side: "base",
			nonce: plan.nonces.base,
			range: plan.selector.base,
			files: [{ path: files[0].path, content: files[0].content }],
		},
	});
	const baseline = success(plan, "base", [expected, true, false]);
	for (const byte of encodeProbeReply(baseline)) helper.send(Buffer.from([byte]));
	expect(await base).toMatchObject({ status: "success", side: "base" });
	await expect(pair.run("base", files, signal)).rejects.toMatchObject({ kind: "sequence" });
	const empty = {
		...files[0],
		path: "Support.swift",
		role: "support" as const,
		content: Buffer.alloc(0),
		sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
	};
	helper.onRequest = (message) => {
		if (message.type === "side") helper.reply(success(plan, "head", [!expected, true, false]));
	};
	expect(await pair.run("head", [...files, empty], signal)).toMatchObject({ status: "success", side: "head" });
	expect(helper.requests[2]).toMatchObject({
		type: "side",
		request: { side: "head", nonce: plan.nonces.head, range: plan.selector.head },
	});
	expect(helper.writes).toBeGreaterThan(helper.requests.length);
	await expect(pair.run("head", files, signal)).rejects.toMatchObject({ kind: "sequence" });
	let finished = false;
	const finish = pair.finish().then(() => {
		finished = true;
	});
	expect(await helper.request(3)).toEqual({ type: "finish" });
	if (expected) helper.exit();
	helper.reply({ type: "finished", outcome: "released" });
	if (!expected) helper.eof();
	await Promise.resolve();
	expect(finished).toBe(false);
	if (expected) helper.eof();
	else helper.exit();
	await finish;
	expect(helper.disposed).toBe(true);
	await expect(pair.finish()).rejects.toThrow();
	expect(helper.requests).toHaveLength(4);
});

it.each(["busy", "budget", "unavailable"] as const)("refusal %s has no finish or retry", async (reason) => {
	const { open, helper } = client();
	const opening = open();
	helper.reply({ type: "refused", reason });
	helper.exit();
	expect(helper.disposed).toBe(false);
	helper.eof();
	await expect(opening).resolves.toEqual({ refused: reason });
	expect(helper.requests.map((r) => r.type)).toEqual(["open"]);
	expect(helper.disposed).toBe(true);
});

const plan = probePlan();
const rejected: [string, ProbeHelperResult][] = [
	["unexpected primary", success(plan, "base", [false, true, false])],
	["failed control", success(plan, "base", [true, false, false])],
	["unstable", success(plan, "base", [true, true, false], [false, true, false])],
	["reported guest protocol failure", { type: "result", lifecycle: "protocol" }],
	["reported timeout", { type: "result", lifecycle: "timeout" }],
];
it.each(rejected)("requires finish, not head, for %s", async (_name, response) => {
	const { helper, ready, signal } = client(plan);
	const pair = await ready();
	const base = pair.run("base", files, signal);
	await helper.request(1);
	helper.reply(response);
	await base;
	await expect(pair.run("head", files, signal)).rejects.toMatchObject({ kind: "sequence" });
	const finish = pair.finish();
	expect(await helper.request(2)).toEqual({ type: "finish" });
	release(helper);
	await finish;
});

it.each(["released", "quarantined"] as const)(
	"never releases after quarantine even with finished %s",
	async (outcome) => {
		const { helper, ready, signal } = client();
		const pair = await ready();
		const base = pair.run("base", files, signal);
		await helper.request(1);
		helper.reply({ type: "result", lifecycle: "cleanup" });
		expect(await base).toMatchObject({ status: "cleanup" });
		await expect(pair.run("head", files, signal)).rejects.toThrow();
		const finish = pair.finish();
		expect(await helper.request(2)).toEqual({ type: "finish" });
		helper.reply({ type: "finished", outcome });
		helper.eof();
		helper.exit();
		await expect(finish).rejects.toThrow();
	},
);

describe("rejects invalid transcripts", () => {
	it.each(["wrong side", "duplicate result", "premature result", "malformed"])(
		"%s cannot produce an observation",
		async (variant) => {
			const { helper, ready, signal, plan } = client();
			const pair = await ready();
			const base = pair.run("base", files, signal);
			if (variant !== "premature result") await helper.request(1);
			const bytes = encodeProbeReply(success(plan, variant === "wrong side" ? "head" : "base"));
			if (variant === "malformed") bytes[1] = 255;
			helper.send(variant === "duplicate result" ? Buffer.concat([bytes, bytes]) : bytes);
			helper.eof();
			helper.exit();
			await expect(base).rejects.toThrow();
			await expect(pair.finish()).rejects.toThrow();
		},
	);

	it.each(["missing finished", "trailing byte", "nonzero exit", "signal", "quarantine"])(
		"does not release on %s",
		async (variant) => {
			const { helper, ready } = client();
			const pair = await ready();
			const finish = pair.finish();
			await helper.request(1);
			if (variant !== "missing finished")
				helper.reply({ type: "finished", outcome: variant === "quarantine" ? "quarantined" : "released" });
			if (variant === "trailing byte") helper.send(Buffer.from([0x21]));
			helper.eof();
			if (variant === "signal") helper.exit(null, "SIGKILL");
			else helper.exit(variant === "nonzero exit" ? 1 : 0);
			await expect(finish).rejects.toThrow();
		},
	);
});
