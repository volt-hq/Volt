import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import type { HostedConversation } from "../../../src/core/host/hosted-conversation.ts";
import { executePlan } from "../../../src/core/host/plan-handoff.ts";
import type { HostClient } from "../../../src/core/host/targets.ts";
import { getPlanLeafSteps, PLAN_EXECUTION_CUSTOM_TYPE, type PlanState } from "../../../src/core/planning.ts";
import { findSessionInfoById, SessionManager, type SessionReference } from "../../../src/core/session-manager.ts";
import { connectTestClient, type TestClient } from "../../utilities/host-client.ts";
import { createHostHarness, type HostHarness } from "../host-harness.ts";
import { createTuiHarness, waitForScreen } from "../tui-harness.ts";

const title = "Format USD";
const cents = { text: "Use cents", detail: "Format prices in price.js" };
const docs = { text: "Write docs" };
const note = "Checked examples in price.js.";
const completed = { ...cents, id: "cents", status: "completed", note } as const;
const ready: PlanState = { id: "usd", title, summary: "Only cents.", revision: 8, phase: "ready", steps: [completed] };

function snapshots(session: AgentSession) {
	return session.sessionManager
		.getBranch()
		.flatMap((entry) => (entry.type === "planning_state_change" ? [entry.planning] : []));
}

function executionMessages(session: AgentSession) {
	return session.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom_message" && entry.customType === PLAN_EXECUTION_CUSTOM_TYPE);
}

async function openStored(harness: HostHarness, ref: SessionReference) {
	const opened = await harness.host.open({ kind: "session", ref });
	if (opened.cancelled) throw new Error("Expected the stored session to open");
	return opened.conversation;
}

async function approveByRedirect(harness: HostHarness, source: HostedConversation, plan: PlanState) {
	const dir = source.session.sessionManager.getSessionDir();
	const redirects: string[] = [];
	const phone: HostClient = {
		id: "phone",
		move: { kind: "redirect", redirect: (id) => void redirects.push(id) },
	};
	await harness.host.attach(phone, source);
	const result = await executePlan(harness.host, phone, plan.id, plan.revision, "new_session");
	expect(redirects).toEqual([result.selectedSessionId]);
	const info = await findSessionInfoById(dir, result.selectedSessionId);
	if (!info) throw new Error("Expected the redirected session to be stored");
	return { result, opened: await openStored(harness, info.ref) };
}

type Revision = "complete" | "retained pending" | "added" | "changed";

/** Finish one leaf, then revise the two-leaf plan without touching the recorded progress. */
async function revise(
	harness: HostHarness,
	source: TestClient,
	grouped: boolean,
	revision: Revision,
	viaTool: boolean,
) {
	const { session } = source;
	await session.setAgentMode("plan");
	const leaves = [cents, docs];
	const draft = await session.updatePlan({ steps: grouped ? [{ text: title, substeps: leaves }] : leaves });
	const planId = draft.id;
	const initial = await session.submitPlan({
		planId,
		expectedRevision: 1,
		title,
		summary: "Use cents and update docs.",
	});
	await source.executePlan(planId, initial.revision, "retain_context");
	await session.waitForIdle();
	const [first, second] = getPlanLeafSteps(initial);
	const id = first!.id;
	await session.updatePlanProgress({ planId, expectedRevision: 3, updates: [{ id, status: "in_progress" }] });
	const active = await session.updatePlanProgress({
		planId,
		expectedRevision: 4,
		updates: [{ id, status: "completed", note }],
	});
	const retained = { ...cents, id };
	const revisedLeaves: { id?: string; text: string; detail?: string }[] =
		revision === "changed" ? [{ ...retained, detail: "Round prices to whole dollars" }] : [retained];
	if (revision === "retained pending") revisedLeaves.push({ ...docs, id: second!.id });
	if (revision === "added") revisedLeaves.push({ text: "Check rounding" });
	const steps = grouped ? [{ text: title, id: draft.steps[0]!.id, substeps: revisedLeaves }] : revisedLeaves;
	const summary = revision === "complete" ? "Only cents, no docs." : `Revised work: ${revision}`;
	const update = { planId, expectedRevision: 6, steps, summary };
	const submit = { planId, expectedRevision: 7, title, summary };
	if (viaTool) {
		const path = join(harness.tempDir, "price.js");
		writeFileSync(path, "// Only cents are required.");
		const call = (name: string, args: JsonObject) =>
			fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
		harness.faux.setResponses([
			call("request_replan", { planId, expectedRevision: 5, reason: summary }),
			call("read", { path }),
			call("update_plan", update),
			call("submit_plan", submit),
			fauxAssistantMessage("Reapproved execution"),
		]);
		await session.prompt("Narrow the plan");
		expect(harness.faux.getPendingResponseCount()).toBe(1);
	} else {
		await session.setAgentMode("plan");
		await session.updatePlan(update);
		await session.submitPlan(submit);
	}
	const revised = session.planningState.plan!;
	expect(revised).toMatchObject({ id: planId, phase: "ready", revision: 8, summary });
	expect(revised.execution).toBeUndefined();
	expect(snapshots(session).slice(-2)).toEqual([
		{ mode: "plan", plan: { ...revised, phase: "draft", revision: 7 } },
		{ mode: "plan", plan: revised },
	]);
	const revisedItems = getPlanLeafSteps(revised);
	if (revision !== "changed") expect(revisedItems[0]).toEqual({ ...retained, status: "completed", note });
	if (revision === "complete") {
		expect(revisedItems).toHaveLength(1);
		if (grouped) expect(revised.steps[0]).toMatchObject({ id: draft.steps[0]!.id, status: "completed" });
	} else {
		expect(revisedItems.at(-1)).toEqual({
			...revisedLeaves.at(-1),
			id: revisedLeaves.at(-1)!.id ?? expect.any(String),
			status: "pending",
		});
	}
	expect(executionMessages(session)).toHaveLength(1);
	expect(harness.faux.state.callCount).toBe(viaTool ? 5 : 1);
	return { revised, previousExecution: active.execution! };
}

describe("#1991: approval of a revised checklist", () => {
	let harness: HostHarness;
	afterEach(async () => {
		vi.restoreAllMocks();
		await harness.cleanup();
	});

	for (const layout of ["flat", "grouped"]) {
		for (const delivery of ["retain_context", "new_session", "redirect"] as const) {
			const strategy = delivery === "redirect" ? "new_session" : delivery;
			it.each([
				["complete", "manual"],
				["complete", "request_replan"],
				["retained pending", "manual"],
				["added", "manual"],
				["changed", "manual"],
			] as const)(`${layout}, ${delivery}: %s (%s)`, async (revision, route) => {
				harness = await createHostHarness();
				const { host, faux } = harness;
				const source = await connectTestClient(host, await harness.openStartup());
				const { revised, previousExecution } = await revise(
					harness,
					source,
					layout === "grouped",
					revision,
					route === "request_replan",
				);
				const { session } = source;
				const sourceSessionId = session.sessionId;
				const stored = () =>
					SessionManager.list(session.sessionManager.getCwd(), session.sessionManager.getSessionDir(), undefined, {
						includeMessageFreeDurable: true,
					});
				const before = snapshots(session);
				const calls = faux.state.callCount;
				const starts = revision !== "complete";
				const approve = (client: TestClient) => client.executePlan(revised.id, revised.revision, strategy);
				let target: TestClient;
				let result: Awaited<ReturnType<typeof executePlan>>;
				if (delivery === "redirect") {
					const { result: redirected, opened } = await approveByRedirect(harness, source.conversation, revised);
					result = redirected;
					const inputs = opened.session.sessionManager.getConversationState().clientInputs.inputs;
					expect(inputs.size).toBe(starts ? 1 : 0);
					expect(faux.state.callCount).toBe(calls);
					target = await connectTestClient(host, opened);
					await target.startRecoveredClientInputs();
				} else {
					// A second, non-anchoring client can move while the observer stays on the source.
					target =
						strategy === "new_session"
							? await connectTestClient(host, source.conversation, { anchor: false })
							: source;
					result = await approve(target);
				}
				const selected = target.session;
				const targetSessionId = selected.sessionId;
				await selected.waitForIdle();
				expect(result).toMatchObject({ started: starts, selectedSessionId: targetSessionId });
				const execution = selected.planningState.plan!.execution!;
				expect(execution).toEqual({
					id: expect.any(String),
					approvedRevision: 8,
					strategy,
					sourceSessionId,
					targetSessionId,
				});
				expect(execution.id).not.toBe(previousExecution.id);
				const approved = {
					mode: "build",
					plan: { ...revised, revision: 9, phase: starts ? "active" : "completed", execution },
				};
				const sessions = await stored();
				const moved = strategy === "new_session";
				expect(sessions).toHaveLength(moved ? 2 : 1);
				if (moved) {
					expect(targetSessionId).not.toBe(sourceSessionId);
					expect(selected.sessionManager.getHeader()?.parentSession).toEqual(session.sessionRef);
					expect(snapshots(session)).toEqual([
						...before,
						{ mode: "build", plan: { ...approved.plan, phase: "handed_off" } },
					]);
					expect(executionMessages(session)).toHaveLength(1);
				} else expect(targetSessionId).toBe(sourceSessionId);
				expect(snapshots(selected)).toEqual([...(moved ? [] : before), approved]);
				const sourceBranch = session.sessionManager.getBranch();
				const targetBranch = selected.sessionManager.getBranch();
				for (const client of new Set([source, target])) {
					await expect(approve(client)).resolves.toMatchObject({
						started: false,
						selectedSessionId: targetSessionId,
					});
					await expect(client.executePlan(revised.id, revised.revision - 1, strategy)).rejects.toMatchObject({
						code: "stale_revision",
					});
				}
				await selected.waitForIdle();
				expect(session.sessionManager.getBranch()).toEqual(sourceBranch);
				expect(selected.sessionManager.getBranch()).toEqual(targetBranch);
				expect(await stored()).toHaveLength(sessions.length);
				expect(executionMessages(selected)).toHaveLength((moved ? 0 : 1) + Number(starts));
				expect(faux.state.callCount).toBe(calls + Number(starts));
				if (starts) return;

				const ref = selected.sessionRef!;
				await target.dispose();
				const reopened = await openStored(harness, ref);
				expect(reopened.session.planningState).toEqual(approved);
				expect(reopened.session.getActiveToolNames()).not.toContain("update_plan_progress");
				expect(reopened.session.getActiveToolNames()).not.toContain("request_replan");
				await reopened.startRecoveredClientInputs();
				await reopened.session.waitForIdle();
				expect(faux.state.callCount).toBe(calls);
				await reopened.session.startGoal("Verify");
				expect(reopened.session.planningState).toMatchObject({
					mode: "build",
					plan: null,
					goal: { objective: "Verify" },
				});
			});
		}
	}

	it("returns the committed handoff when the sole redirect client leaves and the source closes", async () => {
		harness = await createHostHarness();
		const source = await harness.openStartup();
		await source.session.sessionWriter.appendPlanningState({ mode: "plan", plan: ready });
		const { result, opened } = await approveByRedirect(harness, source, ready);
		expect(source.closed).toBe(true);
		expect(opened.id).not.toBe(source.id);
		expect(result).toMatchObject({
			started: false,
			selectedSessionId: opened.id,
			planning: {
				mode: "build",
				plan: { ...ready, revision: 9, phase: "handed_off", execution: { targetSessionId: opened.id } },
			},
		});
		expect(opened.session.planningState).toEqual({
			mode: "build",
			plan: { ...result.planning.plan, phase: "completed" },
		});
		expect(opened.session.sessionManager.getConversationState().clientInputs.inputs.size).toBe(0);
		const target = await connectTestClient(harness.host, opened);
		await target.startRecoveredClientInputs();
		await target.session.waitForIdle();
		expect(executionMessages(target.session)).toHaveLength(0);
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("keeps empty submission and unchanged progress invalid", async () => {
		harness = await createHostHarness();
		const source = await connectTestClient(harness.host, await harness.openStartup());
		const { session } = source;
		await session.setAgentMode("plan");
		const empty = await session.updatePlan({ steps: [] });
		await expect(
			session.submitPlan({ planId: empty.id, expectedRevision: 1, title, summary: "Empty" }),
		).rejects.toThrow(/at least one checklist step/);
		await session.discardPlan(empty.id, empty.revision);
		const { revised } = await revise(harness, source, false, "retained pending", false);
		await source.executePlan(revised.id, revised.revision, "retain_context");
		await session.waitForIdle();
		const before = session.sessionManager.getBranch();
		await expect(
			session.updatePlanProgress({
				planId: revised.id,
				expectedRevision: 9,
				updates: [{ id: revised.steps[0]!.id, status: "completed", note }],
			}),
		).rejects.toThrow("Plan progress update made no changes");
		expect(session.sessionManager.getBranch()).toEqual(before);
	});

	it("does not repair an old active snapshot with no unfinished work on reopen", async () => {
		harness = await createHostHarness();
		const source = await harness.openStartup();
		const ref = source.session.sessionRef!;
		const execution = {
			id: "old",
			approvedRevision: 8,
			strategy: "retain_context",
			sourceSessionId: source.id,
			targetSessionId: source.id,
		} as const;
		const historical = { mode: "build", plan: { ...ready, phase: "active", revision: 9, execution } } as const;
		await source.session.sessionWriter.appendPlanningState(historical);
		await harness.host.close(source);
		const { session } = await openStored(harness, ref);
		expect(session.planningState).toEqual(historical);
		expect(snapshots(session)).toEqual([historical]);
	});

	it.each([
		["retain_context", "flat"],
		["new_session", "flat"],
		["retain_context", "grouped"],
		["new_session", "grouped"],
	] as const)("the chooser announces completion in the selected conversation (%s, %s)", async (strategy, layout) => {
		const app = await createTuiHarness();
		harness = app;
		const tui = await app.startMode({ columns: 120, rows: 40 });
		const editor = tui.ui.getFocusedComponent();
		const plan: PlanState =
			layout === "flat"
				? ready
				: {
						...ready,
						steps: [{ id: "prices", text: "Price formatting", status: "completed", substeps: [completed] }],
					};
		await app.startup.session.sessionWriter.appendPlanningState({ mode: "plan", plan });
		await waitForScreen(tui, "[ Execute Plan ]", "Execute Plan & Clear Context", "1/1 complete");
		const intent = vi.spyOn(tui.store.client, "intent");
		if (strategy === "new_session") tui.terminal.sendInput("\x1b[C");
		tui.terminal.sendInput("\r");
		await vi.waitFor(() =>
			expect(intent).toHaveBeenCalledExactlyOnceWith("plan_execute", {
				planId: ready.id,
				expectedRevision: 8,
				strategy,
			}),
		);
		const accepted = await intent.mock.results[0]!.value;
		expect(accepted.result).toEqual({ started: false });
		const notice = "Plan complete · /plan-details to view";
		const screen = await waitForScreen(tui, notice);
		expect(screen.split(notice)).toHaveLength(2);
		expect(screen).not.toMatch(/Executing plan|Plan execution|PLAN · EXECUTING/);
		expect(tui.store.conversation).toBe(accepted.conversation ?? app.startup.id);
		expect(tui.store.conversation === app.startup.id).toBe(strategy === "retain_context");
		expect(tui.store.state.planning).toMatchObject({ mode: "build", plan: { id: ready.id, phase: "completed" } });
		expect(tui.ui.getFocusedComponent()).toBe(editor);
		expect(app.faux.state.callCount).toBe(0);
		await tui.submit("/plan-details");
		const details = await waitForScreen(tui, "PLAN · COMPLETE", "1/1 complete", "Close Plan");
		expect(details).toContain(layout === "grouped" ? "1.1 Use cents" : "1 Use cents");
		expect(details).toContain(note);
		await tui.submit("/plan-close");
		await waitForScreen(tui, "Plan closed");
		expect(tui.store.state.planning?.plan).toBeNull();
	});
});
