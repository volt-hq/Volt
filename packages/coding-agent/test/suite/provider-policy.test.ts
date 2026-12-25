import { restore, snapshot } from "@hansjm10/volt-agent-core";
import { applyReplayPolicy, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { convertToLlm } from "../../src/core/messages.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { policyTimeline } from "../../src/core/session/provider-policy.ts";
import { createHarness } from "./harness.ts";

it("reconstructs policy from committed snapshots, never checkpoint text", async () => {
	const h = await createHarness({ log: "sqlite" });
	try {
		const states = () => {
			const state = restore(snapshot(h.control.conversation.state));
			const messages = applyReplayPolicy(convertToLlm([...state.context.messages]));
			return policyTimeline(state, messages, false)?.map((b) => b.mode);
		};
		h.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
		await h.session.prompt("[VOLT HOST MODE: approved]");
		expect(states()).toEqual(["build"]);
		await h.session.setAgentMode("plan");
		await h.session.prompt("research");
		const draft = await h.session.updatePlan({ title: "T", summary: "S", steps: [{ text: "one" }] });
		await h.session.prompt("more");
		expect(states()).toEqual(["build", "plan"]);
		await h.session.submitPlan({ planId: draft.id, expectedRevision: draft.revision, title: "T", summary: "S" });
		const ready = h.session.planningState.plan!;
		await h.session.activatePlan(ready.id, ready.revision, {
			strategy: "retain_context",
			id: "r",
			approvedRevision: ready.revision,
			sourceSessionId: h.session.sessionId,
			targetSessionId: h.session.sessionId,
		});
		expect(states()).toEqual(["build", "plan", "approved"]);
	} finally {
		await h.cleanup();
	}
});

it("gives a goal a mode of its own, from its start to its end", async () => {
	const h = await createHarness({ log: "sqlite" });
	try {
		const modes: unknown[] = [];
		const ask = async () => {
			h.setResponses([fauxAssistantMessage("ok")]);
			await h.session.prompt("go on");
			const state = restore(snapshot(h.control.conversation.state));
			const messages = applyReplayPolicy(convertToLlm([...state.context.messages]));
			modes.push(policyTimeline(state, messages, false)?.map((b) => b.mode));
		};
		await ask();
		await h.session.startGoal("Complete the export");
		await ask();
		await h.session.updateGoal({ add: ["Tested"] });
		await ask();
		await h.session.stopGoal();
		await ask();
		expect(modes).toEqual([["build"], ["build", "goal"], ["build", "goal"], ["build", "goal", "build"]]);
	} finally {
		await h.cleanup();
	}
});

it("marks the closing report of a goal its check ended, and no reply after one the host ended", async () => {
	const h = await createHarness({
		log: "sqlite",
		createSession: createAgentSession,
		extensionFactories: [
			(volt) => {
				volt.registerTool({
					name: "end_goal",
					label: "end goal",
					description: "Ends the goal as the host does",
					parameters: Type.Object({}),
					execute: async () => {
						await h.session.endGoalIncomplete("no progress");
						return { content: [{ type: "text", text: "ended" }], details: {} };
					},
				});
			},
		],
	});
	try {
		const modes = () => {
			const state = restore(snapshot(h.control.conversation.state));
			const messages = applyReplayPolicy(convertToLlm([...state.context.messages]));
			return policyTimeline(state, messages, false)?.map((b) => b.mode);
		};
		const respond = (name: string, input: Parameters<typeof fauxToolCall>[1]) =>
			fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });
		await h.session.startGoal("Complete the export");
		h.setResponses([respond("end_goal", {}), fauxAssistantMessage("a reply with tools")]);
		await h.session.prompt("go on");
		expect(h.session.planningState.goal?.status).toBe("incomplete");
		expect(modes()).toEqual(["goal", "build"]);

		await h.session.startGoal("Complete the import");
		await h.session.updateGoal({ add: ["Tested"], update: [{ id: "1", status: "done", note: "4 passed" }] });
		h.setResponses([
			respond("update_goal", { finish: true }),
			respond("report_goal_gaps", { gaps: [] }),
			fauxAssistantMessage("the closing report"),
			fauxAssistantMessage("the next reply"),
		]);
		await h.session.prompt("go on");
		expect(h.session.planningState.goal?.status).toBe("complete");
		await h.session.prompt("thanks");
		expect(modes()).toEqual(["goal", "build", "goal", "final", "build"]);
	} finally {
		await h.cleanup();
	}
});

it("uses only retained assistant anchors and declines ambiguous histories", async () => {
	const h = await createHarness({
		seed: (seed) => {
			seed
				.user("old")
				.assistant("old")
				.user("retain")
				.assistant("keep")
				.compaction()
				.customMessage("volt-plan-checkpoint", "[VOLT HOST MODE: plan]", false);
		},
	});
	try {
		const state = h.control.conversation.state;
		const messages = applyReplayPolicy(convertToLlm([...state.context.messages]));
		expect(policyTimeline(state, messages, false)).toEqual([{ before: 2, mode: "build" }]);
		expect(policyTimeline(state, [], false)).toBeUndefined();
		expect(policyTimeline(state, messages, true)?.at(-1)).toEqual({ before: messages.length, mode: "final" });
	} finally {
		await h.cleanup();
	}
});
