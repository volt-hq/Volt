import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { InMemoryConversationLog } from "@hansjm10/volt-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import type { PlanState } from "@hansjm10/volt-protocol";
import type { TuiMode } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import { isCheckpointOfObjective } from "../../../src/core/goal.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import type { CustomEditor } from "../../../src/modes/interactive/components/custom-editor.ts";
import { getMessageText } from "../harness.ts";
import { ResumingConnector } from "../resuming-connector.ts";
import {
	choose,
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

const ALT_P = "\x1bp";
const ENTER = "\r";
const ESCAPE = "\x1b";
const TITLE = "Format USD";
const SUMMARY = "Show cents.";
const DISCUSSION = "We discussed showing cents.";
const OBJECTIVE = "Verify cents";
const COMMAND = `/goal ${OBJECTIVE}`;
const layouts = [
	{ tuiMode: "regular", columns: 110 },
	{ tuiMode: "regular", columns: 160 },
	{ tuiMode: "fullscreen", columns: 110 },
	{ tuiMode: "fullscreen", columns: 160 },
] as const;

const harnesses: TuiHarness[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const harness of harnesses.splice(0)) await harness.cleanup();
});

async function start(
	options: {
		tuiMode?: TuiMode;
		columns?: number;
		binding?: string | string[];
		untitled?: boolean;
		discuss?: boolean;
		reconnect?: boolean;
	} = {},
) {
	const harness = await createTuiHarness({ globalSettings: { theme: "dark", retry: { enabled: false } } });
	harnesses.push(harness);
	if (options.binding !== undefined) {
		writeFileSync(
			join(harness.tempDir, "keybindings.json"),
			JSON.stringify({ "app.plan.togglePane": options.binding }),
		);
	}
	const { session } = harness.startup;
	const connector = options.reconnect ? new ResumingConnector(harness.connector) : undefined;
	const tui = await harness.startMode({
		connector,
		tuiMode: options.tuiMode ?? "regular",
		columns: options.columns ?? 110,
		rows: 36,
	});
	const { defaultEditor: editor } = tui.mode as unknown as { defaultEditor: CustomEditor };
	await tui.submit("/plan");
	const input = { ...(options.untitled ? {} : { title: TITLE }), summary: SUMMARY, steps: [{ text: "Two digits" }] };
	if (options.discuss) {
		harness.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("update_plan", input), { stopReason: "toolUse" }),
			fauxAssistantMessage(DISCUSSION),
		]);
		await session.prompt("draft cents");
		await session.waitForIdle();
	} else {
		await session.updatePlan(input);
	}
	await waitForScreen(tui, "PLAN · DRAFT", "Two digits");
	const draft = session.planningState.plan!;
	return { harness, session, tui, editor, draft, connector };
}

function submitPlan(session: AgentSession, draft: PlanState) {
	return session.submitPlan({ planId: draft.id, expectedRevision: draft.revision, title: TITLE, summary: SUMMARY });
}

async function question(tui: TuiModeFixture, draft: PlanState) {
	const screen = await waitForScreen(
		tui,
		`Discard draft "${draft.title ?? "Untitled plan"}" (revision ${draft.revision})?`,
		"→ Keep draft",
	);
	// The refusal in the transcript can also name Discard Draft. Check the selector rows together.
	expect(screen).toMatch(/→ Keep draft.*\n\s*Discard Draft/);
	expect(tui.store.state.planning?.plan).toEqual(draft);
}

async function askFromView(tui: TuiModeFixture, draft: PlanState, key = ALT_P) {
	tui.terminal.sendInput(key);
	await waitForScreen(tui, "[ Discard Draft ]", "enter discard draft");
	tui.terminal.sendInput(ENTER);
	await question(tui, draft);
}

/** The next model request stays open until the terminal aborts it. */
function holdRequest(harness: TuiHarness) {
	const started = Promise.withResolvers<string[]>();
	harness.faux.setResponses([
		(context, options) =>
			new Promise<never>((_, reject) => {
				options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				started.resolve(context.messages.map(getMessageText));
			}),
	]);
	return started.promise;
}

describe("#1990: discard a draft without leaving the conversation", () => {
	it.each(layouts)(
		"keeps the draft and editor from either entry point ($tuiMode, $columns columns)",
		async (layout) => {
			const { tui, editor, session, draft } = await start(layout);
			const intent = vi.spyOn(tui.store.client, "intent");
			for (const mode of ["plan", "build"] as const) {
				if (mode === "build") await tui.submit("/build");
				const before = session.planningState;
				expect(before).toEqual({ mode, plan: draft });
				for (const entry of ["command", "view"]) {
					for (const cancel of [ENTER, ESCAPE]) {
						editor.setText(COMMAND);
						intent.mockClear();
						const pending = entry === "command" ? tui.submit("/plan-close") : undefined;
						if (pending) await question(tui, draft);
						else await askFromView(tui, draft);
						tui.terminal.sendInput(cancel);
						await pending;
						await waitForScreen(tui, "PLAN · DRAFT", COMMAND);
						expect(tui.ui.getFocusedComponent()).toBe(editor);
						expect(editor.getText()).toBe(COMMAND);
						tui.terminal.sendInput("!");
						expect(editor.getText()).toBe(`${COMMAND}!`);
						expect(intent).not.toHaveBeenCalled();
						expect(session.planningState).toEqual(before);
					}
				}
			}
		},
	);

	it.each(["select", "confirm"] as const)(
		"returns to the visible editor after a host %s over the question",
		async (kind) => {
			const { harness, tui, editor, draft, session } = await start();
			await tui.submit(COMMAND);
			await askFromView(tui, draft);
			const title = "Host question";
			const answer = harness.startup.liveState.request(
				kind === "select" ? { kind, title, options: ["First", "Second"] } : { kind, title, message: "Proceed?" },
			);
			await waitForScreen(tui, title);
			tui.terminal.sendInput(ENTER);
			expect(await answer).toMatchObject({
				status: "answered",
				response: kind === "select" ? { value: "First" } : { confirmed: false },
			});
			await question(tui, draft);
			tui.terminal.sendInput(ESCAPE);
			expect(tui.ui.getFocusedComponent()).toBe(editor);
			expect(editor.getText()).toBe(COMMAND);
			tui.terminal.sendInput("!");
			const screen = await renderedScreen(tui);
			expect(screen).not.toContain("Keep draft");
			expect(screen).toContain("PLAN · DRAFT");
			expect(screen).toContain(`${COMMAND}!`);
			expect(session.planningState.plan).toEqual(draft);
		},
	);

	it.each(["plan", "build"] as const)("confirms an untitled draft with /plan-close in %s mode", async (mode) => {
		const { tui, session, editor, draft } = await start({ untitled: true });
		if (mode === "build") await tui.submit("/build");
		const pending = tui.submit("/plan-close");
		await question(tui, draft);
		await choose(tui, "Discard Draft");
		await pending;
		await waitForScreen(tui, "Draft discarded");
		expect(tui.ui.getFocusedComponent()).toBe(editor);
		expect(session.planningState).toEqual({ mode, plan: null });
	});

	it.each(
		layouts.flatMap((layout) => ["direct", "build", "ready", "active"].map((origin) => ({ ...layout, origin }))),
	)("delivers the restored goal after discarding a $origin draft ($tuiMode, $columns columns)", async (scenario) => {
		const { harness, session, tui, editor, draft } = await start({ ...scenario, discuss: true });
		const conversation = tui.store.conversation;
		expect(conversation).toBe(session.sessionId);
		if (scenario.origin === "build") {
			await tui.submit("/build");
			expect(session.planningState).toEqual({ mode: "build", plan: draft });
		} else if (scenario.origin === "ready" || scenario.origin === "active") {
			const ready = await submitPlan(session, draft);
			await waitForScreen(tui, "Execute Plan", "Change Plan");
			tui.terminal.sendInput(ESCAPE);
			if (scenario.origin === "active") {
				await session.activatePlan(ready.id, ready.revision, {
					id: "execution",
					approvedRevision: ready.revision,
					strategy: "retain_context",
					sourceSessionId: session.sessionId,
					targetSessionId: session.sessionId,
				});
				await waitForScreen(tui, "PLAN · EXECUTING");
			}
			const before = session.planningState;
			await tui.submit("/plan-close");
			await waitForScreen(tui, scenario.origin === "ready" ? "This plan is ready" : "still executing");
			await tui.submit(COMMAND);
			const refusal = await waitForScreen(tui, `the ${scenario.origin} plan`, "/plan-close");
			expect(refusal.replace(/\s+/g, " ")).toMatch(
				scenario.origin === "ready"
					? /starting a goal.*Change Plan.*Discard Draft/
					: /starting a goal.*\/plan .*Discard Draft/,
			);
			expect(session.planningState).toEqual(before);
			if (scenario.origin === "ready") {
				tui.terminal.sendInput(ALT_P);
				tui.terminal.sendInput("\x1b[D");
				await waitForScreen(
					tui,
					scenario.tuiMode === "fullscreen" && scenario.columns === 160 ? "› Change Plan" : "[ Change Plan ]",
				);
				tui.terminal.sendInput(ENTER);
				await waitForScreen(tui, "Describe the changes", "PLAN · DRAFT");
				expect(editor.getText()).toBe(COMMAND);
			} else {
				await tui.submit("/plan");
			}
		}

		await waitForScreen(tui, "PLAN · DRAFT");
		const { mode, plan } = session.planningState;
		expect(plan?.phase).toBe("draft");
		const history = () =>
			session.sessionManager.getEntries().filter((entry) => entry.type === "planning_state_change");
		const entries = history();
		const messages = session.messages;
		expect(messages.map(getMessageText)).toContain(DISCUSSION);
		const calls = harness.faux.state.callCount;
		const intent = vi.spyOn(tui.store.client, "intent");
		await tui.submit(COMMAND);
		const refusal = await waitForScreen(tui, "the draft plan", "/plan-close", COMMAND);
		expect(refusal.replace(/\s+/g, " ")).toMatch(/the draft plan.*(Alt|Option)\+P.*Discard Draft/);
		expect(editor.getText()).toBe(COMMAND);
		await askFromView(tui, plan!);
		expect(history()).toEqual(entries);
		await choose(tui, "Discard Draft");
		const shown = await waitForScreen(tui, "Draft discarded", COMMAND);
		expect(shown).not.toContain("PLAN · DRAFT");
		expect(shown).not.toContain("[ Discard Draft ]");
		expect(tui.store.conversation).toBe(conversation);
		expect(tui.ui.getFocusedComponent()).toBe(editor);
		expect(editor.getText()).toBe(COMMAND);
		expect(session.planningState).toEqual({ mode, plan: null });
		expect(tui.store.state.planning?.plan ?? null).toBeNull();
		expect(session.messages).toEqual(messages);
		expect(history()).toEqual([...entries, expect.objectContaining({ planning: { mode, plan: null } })]);
		expect(intent.mock.calls.map(([name]) => name)).toEqual(["start_goal", "plan_discard"]);
		expect(harness.faux.state.callCount).toBe(calls);

		const request = holdRequest(harness);
		tui.terminal.sendInput(ENTER);
		try {
			const context = await request;
			expect(context).toContain("draft cents");
			expect(context).toContain(DISCUSSION);
			expect(context.some((text) => isCheckpointOfObjective(text, OBJECTIVE))).toBe(true);
			expect(tui.store.conversation).toBe(conversation);
			expect(session.planningState).toMatchObject({
				mode: "build",
				goal: { objective: OBJECTIVE, status: "active" },
			});
			await waitForScreen(tui, "─ GOAL ─", OBJECTIVE);
		} finally {
			await tui.store.client.intent("abort", {});
		}
	});

	it("uses the configured shortcut, preserves newer typing, and leaves other goal errors alone", async () => {
		const { tui, editor, draft, session } = await start({ binding: "alt+x" });
		await tui.submit("/goal");
		expect(await waitForScreen(tui, "There is no goal to resume")).not.toContain("Discard Draft");
		expect(editor.getText()).toBe("/goal");
		vi.spyOn(session, "runGoal").mockRejectedValueOnce(new Error("Model unavailable"));
		await tui.submit(COMMAND);
		expect(await waitForScreen(tui, "Model unavailable")).not.toContain("Discard Draft");
		const refused = tui.submit(COMMAND);
		tui.terminal.sendInput("newer input");
		await refused;
		const screen = await waitForScreen(tui, "the draft plan", "newer input");
		expect(screen.replace(/\s+/g, " ")).toMatch(/the draft plan.*(Alt|Option)\+X.*Discard Draft/);
		expect(editor.getText()).toBe("newer input");
		await askFromView(tui, draft, "\x1bx");
		tui.terminal.sendInput(ESCAPE);
		await waitForScreen(tui, "newer input");
	});

	it("names /plan-details when the shortcut is unbound", async () => {
		const { tui, draft } = await start({ binding: [] });
		await tui.submit(COMMAND);
		await waitForScreen(tui, "Open the plan with /plan-details", "Discard Draft", "/plan-close");
		await tui.submit("/plan-details");
		await waitForScreen(tui, "[ Discard Draft ]");
		tui.terminal.sendInput(ENTER);
		await question(tui, draft);
		tui.terminal.sendInput(ESCAPE);
	});

	it.each(["before", "during", "dispatch"])("rejects a turn running at %s confirmation", async (when) => {
		const { harness, session, tui, draft } = await start({ tuiMode: "fullscreen" });
		const intent = vi.spyOn(tui.store.client, "intent");
		if (when === "during") await askFromView(tui, draft);
		const started = holdRequest(harness);
		const run = session.prompt("Keep researching");
		await started;
		try {
			await vi.waitFor(() => expect(tui.store.phase?.operation).toBe("turn"));
			if (when === "dispatch") {
				await expect(
					tui.store.client.intent("plan_discard", { planId: draft.id, expectedRevision: draft.revision }),
				).rejects.toMatchObject({ reason: { code: "busy" } });
			} else {
				if (when === "before") {
					tui.terminal.sendInput(ALT_P);
					await waitForScreen(tui, "[ Discard Draft ]");
					tui.terminal.sendInput(ENTER);
				} else await choose(tui, "Discard Draft");
				const shown = await waitForScreen(tui, "Wait for the current run", "PLAN · DRAFT");
				expect(shown).not.toContain("Draft discarded");
				expect(intent).not.toHaveBeenCalled();
			}
			expect(session.planningState.plan).toEqual(draft);
		} finally {
			await tui.store.client.intent("abort", {});
			await run;
		}
	});

	it.each(["revised", "replaced", "submitted", "removed"])(
		"does not send a discard after the draft is %s",
		async (change) => {
			const { tui, session, draft } = await start();
			const intent = vi.spyOn(tui.store.client, "intent");
			const closing = tui.submit("/plan-close");
			await question(tui, draft);
			if (change === "revised") {
				await session.updatePlan({
					planId: draft.id,
					expectedRevision: draft.revision,
					steps: [{ text: "Three digits" }],
				});
			} else if (change === "submitted") {
				await submitPlan(session, draft);
			} else {
				await session.sessionWriter.appendPlanningState({
					mode: "plan",
					plan: change === "removed" ? null : { ...draft, id: "replacement" },
				});
			}
			const current = session.planningState;
			await vi.waitFor(() => expect(tui.store.state.planning).toEqual(current));
			await choose(tui, "Discard Draft");
			await closing;
			expect(await waitForScreen(tui, "draft changed")).not.toContain("Draft discarded");
			expect(intent).not.toHaveBeenCalled();
			expect(session.planningState).toEqual(current);
		},
	);

	it("dismisses the question when moving to another conversation", async () => {
		const { tui, harness, draft } = await start();
		const other = await harness.storeSession();
		const intent = vi.spyOn(tui.store.client, "intent");
		const closing = tui.submit("/plan-close");
		await question(tui, draft);
		expect(await tui.resume(other)).toEqual({ cancelled: false, sessionId: other.sessionId });
		await closing;
		expect(tui.store.conversation).toBe(other.sessionId);
		expect(await renderedScreen(tui)).not.toMatch(/Keep draft|Draft discarded/);
		expect(intent.mock.calls.some(([name]) => name === "plan_discard")).toBe(false);
	});

	it.each(["while disconnected", "after reconnecting"])(
		"rejects confirmation %s to a recreated log with the same draft ID and revision",
		async (when) => {
			const { harness, connector, tui, draft } = await start({ reconnect: true });
			const { client } = tui.store;
			const intent = vi.spyOn(client, "intent");
			const generation = client.sessionGeneration;
			const closing = tui.submit("/plan-close");
			await question(tui, draft);
			const reopen = Promise.withResolvers<void>();
			connector!.reopen = reopen.promise;
			connector!.lose();
			await vi.waitFor(() => expect(harness.startup.closed).toBe(true));
			const { id, cwd } = harness.startup;
			const manager = await SessionManager.openInMemory(new InMemoryConversationLog(id), cwd);
			const replacement = { ...draft, title: "A different draft" };
			await manager.logWriter.appendPlanningState({ mode: "plan", plan: replacement });
			const recreated = await harness.host.open({ kind: "adopt", sessionManager: manager });
			if (recreated.cancelled) throw new Error("Adopting the recreated log was cancelled");
			if (when === "while disconnected") await choose(tui, "Discard Draft");
			reopen.resolve();
			await client.caughtUp();
			expect(tui.store.conversation).toBe(id);
			expect(client.sessionGeneration).not.toBe(generation);
			if (when === "after reconnecting") await choose(tui, "Discard Draft");
			await closing;
			expect(intent.mock.calls.some(([name]) => name === "plan_discard")).toBe(false);
			expect(recreated.conversation.session.planningState.plan).toEqual(replacement);
			expect(await waitForScreen(tui, "draft changed", replacement.title)).not.toContain("Draft discarded");
		},
	);

	it.each(["unchanged", "append", "branch"])(
		"fences an identical draft at the original branch position (%s)",
		async (move) => {
			const { tui, session, draft } = await start();
			const { sessionWriter, sessionManager } = session;
			const shared = sessionManager.getLeafId()!;
			await sessionWriter.appendCustomEntry("sibling");
			const sibling = sessionManager.getLeafId()!;
			await session.navigateTree(shared, { summarize: false });
			await sessionWriter.appendCustomEntry("original");
			await vi.waitFor(() => expect(tui.store.state.leafId).toBe(sessionManager.getLeafId()));
			const intent = vi.spyOn(tui.store.client, "intent");
			const expectedOrdinal = tui.store.state.ordinal;
			const conversation = tui.store.conversation;
			const closing = tui.submit("/plan-close");
			await question(tui, draft);
			if (move === "branch") {
				await tui.store.client.intent("navigate_tree", { entryId: sibling });
				await vi.waitFor(() => expect(tui.store.state.leafId).toBe(sibling));
			} else if (move === "append") {
				await sessionWriter.appendCustomEntry("unrelated");
				await vi.waitFor(() => expect(tui.store.state.ordinal).toBeGreaterThan(expectedOrdinal));
			}
			expect(tui.store.state.planning?.plan).toEqual(draft);
			await choose(tui, "Discard Draft");
			await closing;
			expect(intent).toHaveBeenCalledWith(
				"plan_discard",
				{ planId: draft.id, expectedRevision: draft.revision },
				{ conversation, expectedOrdinal },
			);
			if (move === "branch") {
				expect(await waitForScreen(tui, "moved to another branch", "PLAN · DRAFT")).not.toContain(
					"Draft discarded",
				);
				expect(sessionManager.getLeafId()).toBe(sibling);
				expect(session.planningState.plan).toEqual(draft);
			} else {
				await waitForScreen(tui, "Draft discarded");
				expect(session.planningState.plan).toBeNull();
			}
		},
	);

	it("shows a host rejection in the conversation and keeps the draft and restored objective", async () => {
		const { tui, editor, draft, session } = await start({ tuiMode: "fullscreen" });
		await tui.submit(COMMAND);
		await askFromView(tui, draft);
		vi.spyOn(session, "discardPlan").mockRejectedValueOnce(new Error("Plan revision is stale"));
		await choose(tui, "Discard Draft");
		const screen = await waitForScreen(tui, "Error: Plan revision is stale", "PLAN · DRAFT", COMMAND);
		expect(screen).not.toContain("Draft discarded");
		expect(session.planningState.plan).toEqual(draft);
		expect(tui.ui.getFocusedComponent()).toBe(editor);
		expect(editor.getText()).toBe(COMMAND);
	});
});
