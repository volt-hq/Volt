import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { PlanState } from "../../../src/core/planning.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

type PlanRef = { planId: string; expectedRevision: number };

/** `id` with one character of its second segment changed, as a model miscopies it. */
function mistyped(id: string): string {
	const at = id.indexOf("-") + 1;
	return `${id.slice(0, at)}${id[at] === "0" ? "1" : "0"}${id.slice(at + 1)}`;
}

/** The planning state with everything that would record or announce a change to it. */
function planningTrace(harness: Harness) {
	return {
		state: harness.session.planningState,
		entries: harness.sessionManager.getBranch().filter((entry) => entry.type === "planning_state_change"),
		events: harness.eventsOfType("planning_state_changed"),
	};
}

async function expectConflict(
	harness: Harness,
	code: "plan_id_mismatch" | "stale_revision",
	mutate: () => Promise<unknown>,
): Promise<void> {
	const before = planningTrace(harness);
	const { plan } = before.state;
	await expect(mutate()).rejects.toMatchObject({
		code,
		current: plan && { planId: plan.id, revision: plan.revision, phase: plan.phase },
		message: expect.stringContaining("nothing was changed"),
	});
	expect(planningTrace(harness)).toEqual(before);
}

describe("planning mutations that name another plan or revision", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		for (const harness of harnesses.splice(0).reverse()) await harness.cleanup();
	});

	async function planning(): Promise<Harness> {
		const harness = await createHarness({ tools: [] });
		harnesses.push(harness);
		await harness.session.setAgentMode("plan");
		return harness;
	}

	async function drafted(): Promise<{ harness: Harness; draft: PlanState }> {
		const harness = await planning();
		const draft = await harness.session.updatePlan({
			title: "Recoverable conflicts",
			summary: "Retry a refused call.",
			steps: [{ text: "First" }, { text: "Second" }],
		});
		return { harness, draft };
	}

	async function approved(): Promise<{ harness: Harness; active: PlanState }> {
		const { harness, draft } = await drafted();
		const { session } = harness;
		const ready = await session.submitPlan({
			planId: draft.id,
			expectedRevision: draft.revision,
			title: draft.title!,
			summary: draft.summary!,
		});
		const { planning } = await session.activatePlan(ready.id, ready.revision, {
			id: "conflict-execution",
			approvedRevision: ready.revision,
			strategy: "retain_context",
			sourceSessionId: session.sessionId,
			targetSessionId: session.sessionId,
		});
		return { harness, active: planning.plan! };
	}

	it.each([
		{
			name: "a mistyped plan id",
			code: "plan_id_mismatch",
			other: "stale_revision",
			call: (plan: PlanState): PlanRef => ({ planId: mistyped(plan.id), expectedRevision: plan.revision }),
		},
		{
			name: "an earlier revision",
			code: "stale_revision",
			other: "plan_id_mismatch",
			call: (plan: PlanState): PlanRef => ({ planId: plan.id, expectedRevision: plan.revision - 1 }),
		},
		{
			name: "a guessed later revision",
			code: "stale_revision",
			other: "plan_id_mismatch",
			call: (plan: PlanState): PlanRef => ({ planId: plan.id, expectedRevision: plan.revision + 1 }),
		},
	])("gives the model enough to retry after $name", async ({ code, other, call }) => {
		const { harness, active } = await approved();
		const progress = (ref: PlanRef) =>
			fauxAssistantMessage(
				fauxToolCall("update_plan_progress", {
					...ref,
					updates: [{ id: active.steps[0]!.id, status: "in_progress" }],
				}),
				{ stopReason: "toolUse" },
			);
		const before = planningTrace(harness);
		let refusal = "";
		let afterRefusal: ReturnType<typeof planningTrace> | undefined;
		harness.setResponses([
			progress(call(active)),
			(context) => {
				refusal = getMessageText(context.messages.findLast((message) => message.role === "toolResult"));
				afterRefusal = planningTrace(harness);
				// The retry knows only what the refusal says.
				return progress({
					planId: /planId ([\w-]+), revision/.exec(refusal)?.[1] ?? "",
					expectedRevision: Number(/revision (\d+)/.exec(refusal)?.[1] ?? 0),
				});
			},
			fauxAssistantMessage("Started the first item."),
		]);

		await harness.session.prompt("Execute the approved plan");

		expect(refusal).toContain(code);
		expect(refusal).not.toContain(other);
		expect(refusal).toContain("nothing was changed");
		expect(refusal).toContain(`planId ${active.id}, revision ${active.revision}, phase active`);
		expect(afterRefusal).toEqual(before);
		expect(harness.eventsOfType("tool_execution_end").map((event) => event.isError)).toEqual([true, false]);
		const plan = harness.session.planningState.plan!;
		expect(plan).toMatchObject({ id: active.id, revision: active.revision + 1 });
		expect(plan.steps.map((step) => step.status)).toEqual(["in_progress", "pending"]);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it.each(["updatePlan", "submitPlan"] as const)("tells the two conflicts apart in %s", async (mutation) => {
		const { harness, draft } = await drafted();
		const mutate = (ref: PlanRef): Promise<unknown> =>
			mutation === "updatePlan"
				? harness.session.updatePlan({ ...ref, steps: [{ text: "Revised" }] })
				: harness.session.submitPlan({ ...ref, title: draft.title!, summary: draft.summary! });
		await expectConflict(harness, "plan_id_mismatch", () =>
			mutate({ planId: mistyped(draft.id), expectedRevision: draft.revision }),
		);
		await expectConflict(harness, "stale_revision", () =>
			mutate({ planId: draft.id, expectedRevision: draft.revision - 1 }),
		);
	});

	it.each(["updatePlanProgress", "requestReplan"] as const)(
		"tells the two conflicts apart in %s",
		async (mutation) => {
			const { harness, active } = await approved();
			const mutate = (ref: PlanRef): Promise<unknown> =>
				mutation === "updatePlanProgress"
					? harness.session.updatePlanProgress({
							...ref,
							updates: [{ id: active.steps[0]!.id, status: "in_progress" }],
						})
					: harness.session.requestReplan({ ...ref, reason: "Another item is needed." });
			await expectConflict(harness, "plan_id_mismatch", () =>
				mutate({ planId: mistyped(active.id), expectedRevision: active.revision }),
			);
			await expectConflict(harness, "stale_revision", () =>
				mutate({ planId: active.id, expectedRevision: active.revision - 1 }),
			);
			// The id is reported first, with the revision the retry also needs.
			await expectConflict(harness, "plan_id_mismatch", () =>
				mutate({ planId: mistyped(active.id), expectedRevision: active.revision - 1 }),
			);
		},
	);

	it("reports that there is no plan to match", async () => {
		const harness = await planning();
		const submit = () =>
			harness.session.submitPlan({
				planId: "11111111-1111-4111-8111-111111111111",
				expectedRevision: 1,
				title: "Missing",
				summary: "No plan was created.",
			});
		await expectConflict(harness, "plan_id_mismatch", submit);
		await expect(submit()).rejects.toThrow("There is no current plan");
	});
});
