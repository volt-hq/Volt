import { afterEach, describe, expect, it } from "vitest";
import { createTuiHarness, type TuiHarness, waitForScreen } from "../tui-harness.ts";

describe("regression #1992: the original plan is a snapshot at handoff", () => {
	let harness: TuiHarness;

	afterEach(async () => {
		await harness.cleanup();
	});

	async function preparePlan() {
		harness = await createTuiHarness({
			responses: ["Starting work."],
			globalSettings: { theme: "dark", quietStartup: true },
		});
		const source = harness.startup.session;
		await source.setAgentMode("plan");
		const draft = await source.updatePlan({ steps: [{ text: "Two digits" }] });
		const ready = await source.submitPlan({
			planId: draft.id,
			expectedRevision: draft.revision,
			title: "Format USD",
			summary: "Show cents.",
		});
		return { source, ready };
	}

	function planningEntries() {
		return harness.connector.conversation.session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "planning_state_change");
	}

	it.each(["Close Plan", "/plan-close"])(
		"leaves the completed execution alone when inspecting and using %s on the source",
		async (close) => {
			const { source, ready } = await preparePlan();
			const sourceRef = source.sessionRef!;
			const tui = await harness.startMode({ columns: 80 });
			await waitForScreen(tui, "[ Execute Plan ]");
			tui.terminal.sendInput("\x1b[C");
			await waitForScreen(tui, "[ Execute Plan & Clear Context ]");
			tui.terminal.sendInput("\r");

			const executing = await waitForScreen(tui, "Starting work.", "PLAN · EXECUTING", "⢎⡱ 1 Two digits");
			expect(executing).toMatch(/⠂{10} 0\/1/);
			expect(executing).not.toContain("Snapshot at handoff");
			const execution = harness.connector.conversation;
			const target = execution.session;
			const targetRef = target.sessionRef!;
			expect(targetRef.sessionId).not.toBe(sourceRef.sessionId);
			await target.waitForIdle();
			const active = target.planningState.plan!;
			expect(active).toMatchObject({ id: ready.id, phase: "active", steps: ready.steps });
			const step = active.steps[0]!.id;
			const running = await target.updatePlanProgress({
				planId: active.id,
				expectedRevision: active.revision,
				updates: [{ id: step, status: "in_progress" }],
			});
			await waitForScreen(tui, "⠊⠱ 1 Two digits");
			const completed = await target.updatePlanProgress({
				planId: running.id,
				expectedRevision: running.revision,
				updates: [{ id: step, status: "completed", note: "Verified in target" }],
			});
			await waitForScreen(tui, "Plan complete · /plan-details to view");
			await tui.submit("/plan-details");
			const finished = await waitForScreen(tui, "PLAN · COMPLETE", "↳ Verified in target", "[ Close Plan ]");
			expect(finished).toMatch(/⠒+ 1\/1/);
			expect(finished).toContain("Checklist · 1/1 complete");
			const targetEntries = planningEntries();
			tui.terminal.sendInput("\x1b");

			// The redirect can show the new conversation before the old one releases its log.
			await harness.startup.whenClosed();
			expect(await tui.resume(sourceRef)).toEqual({ cancelled: false, sessionId: sourceRef.sessionId });
			await execution.whenClosed();
			const resumed = harness.connector.conversation.session;
			const sourceEntries = planningEntries();
			expect(resumed.planningState.plan).toMatchObject({
				id: ready.id,
				phase: "handed_off",
				steps: ready.steps,
				execution: { sourceSessionId: sourceRef.sessionId, targetSessionId: targetRef.sessionId },
			});
			const strip = await waitForScreen(tui, "PLAN · HANDED OFF");
			await tui.submit("/plan-details");
			const details = await waitForScreen(tui, "[ Close Plan ]", "⢎⡱ 1 Two digits", "Show cents.");
			for (const screen of [strip, details]) {
				expect(screen).toContain("Snapshot at handoff");
				expect(screen).toContain(`Sent to session ${targetRef.sessionId}`);
				expect(screen).not.toMatch(/Executing in session|Verified in target|[⠂⠒]+ \d\/1|Plan complete/);
			}
			expect(details).toContain("Checklist · 1 step");
			expect(planningEntries()).toEqual(sourceEntries);

			if (close === "Close Plan") {
				tui.terminal.sendInput("\r");
			} else {
				tui.terminal.sendInput("\x1b");
				await tui.submit("/plan-close");
			}
			await waitForScreen(tui, "Plan closed");
			expect(resumed.planningState.plan).toBeNull();
			expect(planningEntries()).toHaveLength(sourceEntries.length + 1);
			expect(
				harness.events.filter((event) => event.type === "session_start" && event.sessionId === targetRef.sessionId),
			).toHaveLength(1);

			expect(await tui.resume(targetRef)).toEqual({ cancelled: false, sessionId: targetRef.sessionId });
			expect(planningEntries()).toEqual(targetEntries);
			expect(harness.connector.conversation.session.planningState.plan).toEqual(completed);
			await tui.submit("/plan-details");
			await waitForScreen(tui, "PLAN · COMPLETE", "↳ Verified in target", "[ Close Plan ]");
		},
	);

	it("shows the saved handoff even if the target does not exist", async () => {
		const { source, ready } = await preparePlan();
		await source.markPlanHandedOff(ready.id, ready.revision, {
			id: "execution",
			approvedRevision: ready.revision,
			strategy: "new_session",
			sourceSessionId: source.sessionId,
			targetSessionId: "missing-target",
		});
		const before = planningEntries();
		const tui = await harness.startMode();
		await waitForScreen(tui, "Snapshot at handoff", "Sent to session missing-target");
		await tui.submit("/plan-details");
		await waitForScreen(
			tui,
			"Snapshot at handoff",
			"Sent to session missing-target",
			"⢎⡱ 1 Two digits",
			"[ Close Plan ]",
		);
		expect(planningEntries()).toEqual(before);
		expect(harness.events.filter((event) => event.type === "session_start")).toHaveLength(1);
	});
});
