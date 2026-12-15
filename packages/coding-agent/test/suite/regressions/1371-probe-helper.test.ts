import { type Context, fauxAssistantMessage, fauxToolCall, type JsonObject } from "@hansjm10/volt-ai";
import { expect, it } from "vitest";
import { createHelperProbeRunner } from "../../../src/core/review-probe/helper-runner.ts";
import { PROBE_TOOL_NAME } from "../../../src/core/review-probe/tool.ts";
import { getReviewRun } from "../../../src/core/review-state.ts";
import { release } from "../../utilities/probe-client.ts";
import { FakeProbeHelper } from "../../utilities/probe-helper.ts";
import { PROBE_SELECTOR, PROBE_SUBJECT_PATH, supportsProbeGit } from "../../utilities/probe-host.ts";
import { getMessageText } from "../harness.ts";
import { probeFixture } from "../probe-fixture.ts";

const CANARY = "private_transport_error_1371";
const call = (name: string, args: JsonObject) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const cases = [
	["changed", "difference"],
	["refusal", "busy"],
	["open timeout", "budget"],
	["side timeout", "budget"],
	["finish timeout", "budget"],
	["failed drain after timeout", "cleanup"],
	["write failure", "protocol"],
	["quarantine", "cleanup"],
] as const;

async function verify(scenario: (typeof cases)[number][0] | "cancel") {
	const f = await probeFixture("local", { swift: true });
	const helper = new FakeProbeHelper();
	let starts = 0;
	f.host.runner = () =>
		createHelperProbeRunner((events) => {
			starts++;
			return helper.start(events);
		}, helper.clock);
	helper.onClose = () => {
		if (!helper.disposed && scenario !== "failed drain after timeout") release(helper);
	};
	helper.onRequest = (message) => {
		switch (message.type) {
			case "open":
				if (scenario === "refusal") {
					helper.reply({ type: "refused", reason: "busy" });
					helper.eof();
					helper.exit();
				} else if (scenario === "open timeout") helper.clock.advance(122000);
				else helper.reply({ type: "ready" });
				break;
			case "side": {
				if (scenario === "write failure") throw new Error(CANARY);
				if (scenario === "side timeout" || scenario === "failed drain after timeout") {
					helper.clock.advance(52000);
					if (scenario === "failed drain after timeout") helper.clock.advance(10000);
					break;
				}
				const { side, nonce, planDigest } = message.request;
				const row = [side === "base", true, false] as const;
				helper.reply({
					type: "result",
					lifecycle: "replied",
					reply: { side, nonce, planDigest, status: "success", rows: [row, row] },
				});
				break;
			}
			case "finish":
				if (scenario === "cancel") break;
				if (scenario === "finish timeout") helper.clock.advance(122000);
				else if (scenario === "quarantine") {
					helper.reply({ type: "finished", outcome: "quarantined" });
					helper.eof();
					helper.exit();
				} else release(helper);
		}
	};
	const results: unknown[] = [];
	const record = (next: ReturnType<typeof call>) => (context: Context) => {
		const last = context.messages.at(-1);
		if (last?.role === "toolResult" && last.toolName === PROBE_TOOL_NAME) {
			const text = getMessageText(last);
			results.push(JSON.parse(text.slice(text.indexOf("{"))));
		}
		return next;
	};
	f.harness.faux.setResponses([
		call("review_changed_files", {}),
		call("review_diff", { path: PROBE_SUBJECT_PATH }),
		call("report_review_candidates", { summary: "None.", candidates: [], limitations: [] }),
		call("review_changed_files", {}),
		call("review_diff", { path: PROBE_SUBJECT_PATH }),
		call(PROBE_TOOL_NAME, PROBE_SELECTOR),
		record(call(PROBE_TOOL_NAME, PROBE_SELECTOR)),
		record(
			call("report_review_verification", {
				summary: "Checked.",
				assessment: "complete",
				decisions: [],
				priorFindingDecisions: [],
				limitations: [],
			}),
		),
	]);
	const id = await f.start({ target: "uncommitted", engineParams: { streamlined: true } });
	if (scenario === "cancel") {
		expect(await helper.request(3)).toEqual({ type: "finish" });
		await f.source.work.cancel(id);
	}
	await f.source.work.settled(id);
	expect(starts).toBe(1);
	expect(helper.disposed).toBe(true);
	expect(helper.clock.pending).toBe(0);
	const recordText = JSON.stringify([f.frames, f.source.session.sessionManager.getEntries()]);
	expect(recordText).not.toContain(CANARY);
	expect(recordText).not.toContain("Untrusted advisory probe result");
	const open = helper.requests[0];
	if (open.type !== "open") throw new Error("Expected open");
	expect(recordText).not.toContain(open.record.planDigest);
	return { results, run: getReviewRun(f.source.session.sessionManager, id) };
}

it.runIf(supportsProbeGit).each(cases)("#1371 reports %s as %s without retry", async (scenario, reason) => {
	const { results } = await verify(scenario);
	expect(results).toEqual([
		reason === "difference"
			? {
					kind: "difference",
					scope: "linux-slice",
					primary: [true, false],
					controls: "stable",
					repeats: 2,
					advisory: true,
				}
			: { kind: "inconclusive", reason, advisory: true },
		{ kind: "inconclusive", reason: "budget", advisory: true },
	]);
});

it.runIf(supportsProbeGit)("#1371 cancellation during finish prevents publication despite clean release", async () => {
	const { results, run } = await verify("cancel");
	expect(results).toEqual([]);
	expect(run?.status).toBe("cancelled");
	expect(run?.result).toBeUndefined();
});
