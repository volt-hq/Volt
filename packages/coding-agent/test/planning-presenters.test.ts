import {
	PRESENTATION_MAX_SERIALIZED_BYTES,
	PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES,
	type ToolPresentation,
	type UiNode,
} from "@hansjm10/volt-protocol";
import { type TUI, visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	createPlanExecutionMessage,
	derivePlanStepStatus,
	getPlanLeafSteps,
	PLAN_ITEM_TEXT_MAX_CHARS,
	type PlanningState,
	type PlanPhase,
	type PlanState,
} from "../src/core/planning.ts";
import { initTheme } from "../src/core/theme/runtime.ts";
import {
	canonicalizePlanSteps,
	createPlanningToolDefinitions,
	type PlanningToolController,
} from "../src/core/tools/planning.ts";
import { type PlanningToolName, presentPlanExecution, presentPlanning } from "../src/core/tools/planning-presenters.ts";
import { BUILTIN_PRESENTERS } from "../src/core/tools/presenters.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";
import {
	HOST_UI_POLICY,
	presentCustomMessage,
	presentToolCall,
	resultText,
	serializedBytes,
	type ToolPresenter,
	type ToolPresentInput,
} from "../src/core/ui/presentation.ts";
import { PlanInspectorComponent } from "../src/modes/interactive/components/plan-inspector.ts";
import { ToolCallRow } from "../src/modes/interactive/components/tool-call-row.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { builtinSessionPresenters } from "./utilities/test-presenters.ts";

function createPlan(phase: PlanPhase = "draft"): PlanState {
	return {
		id: "plan-rendering",
		revision: 7,
		phase,
		title: "Readable planning tools",
		summary: "Replace serialized state with semantic rendering and retain the complete expanded summary.",
		steps: [
			{
				id: "step-1",
				text: "Render the first long planning step without losing EXPANDED_STEP_TAIL",
				status: "completed",
				note: "Confirmed by a focused tool-card test EXPANDED_NOTE_TAIL",
			},
			{ id: "step-2", text: "Render the active planning step", status: "in_progress" },
			{ id: "step-3", text: "Render the final pending planning step", status: "pending" },
		],
		...(phase === "active" || phase === "completed" || phase === "handed_off"
			? {
					execution: {
						id: "execution-1",
						approvedRevision: 6,
						strategy: "retain_context" as const,
						sourceSessionId: "source",
						targetSessionId: "target",
					},
				}
			: {}),
	};
}

function createController(planning: PlanningState): PlanningToolController {
	return {
		getPlanningState: () => planning,
		updatePlan: async () => planning.plan!,
		submitPlan: async () => planning.plan!,
		updatePlanProgress: async () => planning.plan!,
		requestReplan: async () => planning,
	};
}

const EXECUTION = {
	id: "execution-1",
	approvedRevision: 6,
	strategy: "retain_context" as const,
	sourceSessionId: "source",
	targetSessionId: "target",
};

const EXECUTION_NOTE = "12 fetch tests pass; backoff capped at 8s";

/** An executing plan: three of its six leaves done, its second outcome in progress. */
function createExecutingPlan(): PlanState {
	return {
		id: "plan-execution",
		revision: 12,
		phase: "active",
		title: "Retry transient fetch errors",
		summary: "Retry idempotent requests on transient failures.",
		steps: [
			{ id: "a", text: "Parse config", status: "completed" },
			{
				id: "b",
				text: "Fetch client",
				status: "in_progress",
				substeps: [
					{ id: "b1", text: "Add retry", status: "completed" },
					{ id: "b2", text: "Retry transient errors", status: "completed", note: EXECUTION_NOTE },
					{ id: "b3", text: "Surface retry count", status: "in_progress" },
				],
			},
			{
				id: "c",
				text: "Docs",
				status: "pending",
				substeps: [
					{ id: "c1", text: "Update README", status: "pending" },
					{ id: "c2", text: "Add changelog", status: "pending" },
				],
			},
		],
		execution: EXECUTION,
	};
}

/** The executing plan's checklist as a draft without progress. */
function createDraftPlan(): PlanState {
	const { execution: _execution, ...plan } = createExecutingPlan();
	return {
		...plan,
		revision: 4,
		phase: "draft",
		steps: plan.steps.map(({ note: _note, ...step }) => ({
			...step,
			status: "pending" as const,
			...(step.substeps
				? {
						substeps: step.substeps.map(({ note: _subnote, ...substep }) => ({
							...substep,
							status: "pending" as const,
						})),
					}
				: {}),
		})),
	};
}

function progressArgs(updates: Array<Record<string, unknown>>): Record<string, unknown> {
	return { planId: "plan-execution", expectedRevision: 11, updates };
}

function done(details: unknown, args: Record<string, unknown> = {}): ToolPresentInput {
	return {
		args,
		argsComplete: true,
		state: "done",
		result: { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: false, partial: false },
		cwd: process.cwd(),
	};
}

/** The presentation `presentToolCall` sends for a planning tool: its presenter's own, normalized. */
function presented(name: PlanningToolName, input: ToolPresentInput, maxBytes = PRESENTATION_MAX_SERIALIZED_BYTES) {
	const presentation = presentToolCall(
		{ present: presentPlanning(name), policy: HOST_UI_POLICY },
		name,
		input,
		maxBytes,
	);
	// The generic presentation's title is the bare tool name.
	expect(presentation.title).not.toBe(name);
	return presentation;
}

/** A plan item's id, as long as the UUIDs the host gives. */
function longId(name: string): string {
	return name.padEnd(36, "-");
}

/** Plans whose checklists no card holds whole: long texts in few groups, and short ones in many. */
const LARGE_PLANS = {
	wide: { outcomes: 100, substeps: 2, text: "語".repeat(64), title: "題".repeat(300), summary: "要".repeat(2_000) },
	many: { outcomes: 200, substeps: 1, text: "Short", title: "Large plan", summary: "A one-line summary." },
};
type LargePlanShape = keyof typeof LARGE_PLANS;

function largePlan(shape: LargePlanShape, revision: number, phase: PlanPhase): PlanState {
	const { outcomes, substeps, text, title, summary } = LARGE_PLANS[shape];
	return {
		id: longId("plan"),
		revision,
		phase,
		title,
		summary,
		steps: Array.from({ length: outcomes }, (_, index) => ({
			id: longId(`outcome-${index}`),
			text,
			status: "pending" as const,
			substeps: Array.from({ length: substeps }, (_, subindex) => ({
				id: longId(`substep-${index}-${subindex}`),
				text,
				status: "pending" as const,
			})),
		})),
		...(phase === "active" ? { execution: EXECUTION } : {}),
	};
}

/**
 * A progress update that left the first `completed` leaves of a large plan
 * done and the next one started. It moved the leaves from `from` to `to`,
 * each with `note`.
 */
function largeProgress(
	shape: LargePlanShape,
	{ completed, from, to, note }: { completed: number; from: number; to: number; note: string },
): ToolPresentInput {
	const plan = largePlan(shape, 40, "active");
	const moved = getPlanLeafSteps(plan).slice(0, completed + 1);
	for (const [index, leaf] of moved.entries()) {
		leaf.status = index < completed ? "completed" : "in_progress";
		if (index >= from && index <= to) leaf.note = note;
	}
	for (const outcome of plan.steps) outcome.status = derivePlanStepStatus(outcome.substeps ?? []);
	const updates = moved.slice(from, to + 1).map(({ id, status }) => ({ id, status, note }));
	return done({ mode: "build", plan } satisfies PlanningState, progressArgs(updates));
}

/** Every planning card, of a plan too large for it and with a maximal summary; a replan's reason in Latin and CJK text. */
const LARGE_CARDS: ReadonlyArray<{
	readonly card: string;
	present(shape: LargePlanShape, maxBytes: number): Partial<ToolPresentation> | undefined;
}> = [
	{
		card: "new draft",
		present: (shape, maxBytes) =>
			presented("update_plan", done({ mode: "plan", plan: largePlan(shape, 1, "draft") }), maxBytes),
	},
	{
		card: "draft update",
		present: (shape, maxBytes) => {
			const plan = largePlan(shape, 2, "draft");
			// Without their ids, all of the outcomes are new.
			const steps = plan.steps.map(({ text }) => ({ text }));
			return presented("update_plan", done({ mode: "plan", plan }, { steps }), maxBytes);
		},
	},
	{
		card: "submit_plan",
		present: (shape, maxBytes) => {
			const plan = largePlan(shape, 3, "ready");
			const args = { title: plan.title, summary: plan.summary };
			return presented("submit_plan", done({ mode: "plan", plan }, args), maxBytes);
		},
	},
	{
		card: "progress of one item",
		present: (shape, maxBytes) =>
			presented(
				"update_plan_progress",
				largeProgress(shape, { completed: 2, from: 1, to: 1, note: "語".repeat(1_000) }),
				maxBytes,
			),
	},
	{
		card: "progress of two items across outcomes",
		present: (shape, maxBytes) =>
			presented(
				"update_plan_progress",
				largeProgress(shape, { completed: 2, from: 1, to: 2, note: "語".repeat(1_000) }),
				maxBytes,
			),
	},
	{
		card: "progress of a batch",
		present: (shape, maxBytes) =>
			presented(
				"update_plan_progress",
				largeProgress(shape, { completed: 18, from: 0, to: 17, note: "語".repeat(300) }),
				maxBytes,
			),
	},
	...["r", "語"].map((char) => ({
		card: `request_replan with a reason of ${char}`,
		present: (shape: LargePlanShape, maxBytes: number) => {
			const plan = largePlan(shape, 41, "draft");
			return presented("request_replan", done({ mode: "plan", plan }, { reason: char.repeat(2_000) }), maxBytes);
		},
	})),
	{
		card: "execution message",
		present: (shape, maxBytes) => {
			// As the log holds the host's message: JSON data.
			const message = JSON.parse(JSON.stringify(createPlanExecutionMessage(largePlan(shape, 4, "active"))));
			return presentCustomMessage(builtinSessionPresenters().message(message.customType), message, maxBytes);
		},
	},
];

function nodeText(nodes: readonly UiNode[] | undefined): string {
	return JSON.stringify(nodes ?? []);
}

/** The plain text of the text nodes among `nodes`. */
function texts(nodes: readonly UiNode[] | undefined): string[] {
	return (nodes ?? []).flatMap((node) =>
		node.type === "text"
			? [typeof node.text === "string" ? node.text : node.text.map((span) => span.text).join("")]
			: [],
	);
}

function plainTitle(presentation: ToolPresentation): string {
	return typeof presentation.title === "string"
		? presentation.title
		: presentation.title.map((span) => span.text).join("");
}

function row(name: PlanningToolName, input: ToolPresentInput): ToolCallRow {
	const component = new ToolCallRow(name, { requestRender: () => undefined } as unknown as TUI);
	component.update({
		presentation: presentToolCall(BUILTIN_PRESENTERS.tool(name), name, input, PRESENTATION_MAX_SERIALIZED_BYTES),
		state: input.state,
		isError: input.result?.isError === true,
		content: input.result?.content ?? [],
	});
	return component;
}

function rendered(component: ToolCallRow, width = 120): string {
	const lines = component.render(width).lines;
	for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	return lines.map(stripAnsi).join("\n");
}

describe("planning tool presenters", () => {
	beforeAll(() => initTheme("dark"));
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("draws a checklist in the plan pane exactly as the plan's card draws it in the transcript", () => {
		vi.stubEnv("TERM", "xterm-256color");
		vi.stubEnv("TERM_PROGRAM", "iTerm.app");
		vi.stubEnv("VOLT_ASCII", "0");
		const plan = createPlan("active");
		// A card puts a note beside its item; the pane, below it.
		delete plan.steps[0]!.note;
		const planning: PlanningState = { mode: "build", plan };
		const card = row("update_plan", done(planning, { steps: plan.steps.map(({ id, text }) => ({ id, text })) }));
		card.setExpanded(true);
		const cardLines = rendered(card, 160)
			.split("\n")
			.map((line) => line.trim());

		const pane = new PlanInspectorComponent({
			planning,
			onAction: () => undefined,
			onReturnFocus: () => undefined,
			onToggleFocus: () => undefined,
			requestRender: () => undefined,
		});
		pane.setViewportRows(30);
		const paneLines = pane
			.render(160)
			.lines.map((line) => stripAnsi(line).trim())
			.filter((line) => /^([✓●○] \d|Checklist ·)/.test(line));
		expect(paneLines).toEqual([
			"Checklist · 1/3 complete",
			"✓ 1 Render the first long planning step without losing EXPANDED_STEP_TAIL",
			"● 2 Render the active planning step",
			"○ 3 Render the final pending planning step",
		]);
		for (const line of paneLines) expect(cardLines).toContain(line);
	});

	it("keeps a draft update that added nothing to its title and shows the checklist on expansion", () => {
		const planning: PlanningState = { mode: "plan", plan: createPlan() };
		const component = row(
			"update_plan",
			done(planning, {
				title: planning.plan!.title,
				steps: planning.plan!.steps.map((step) => ({ id: step.id, text: step.text })),
			}),
		);

		const collapsed = rendered(component);
		expect(collapsed).toContain("✓ update plan · 3 steps");
		expect(collapsed).not.toContain("new");
		expect(collapsed).not.toContain("revision");
		expect(collapsed).not.toContain("DRAFT");
		expect(collapsed).not.toContain("planId");
		expect(collapsed).not.toContain("EXPANDED_STEP_TAIL");
		expect(collapsed).not.toContain("Readable planning tools");

		component.setExpanded(true);
		const expanded = rendered(component, 160);
		expect(expanded).not.toContain("revision");
		expect(expanded).toContain("Checklist · 1/3 complete");
		expect(expanded).toContain("EXPANDED_STEP_TAIL");
		expect(expanded).toContain("2 Render the active planning step");
		expect(expanded).not.toContain("complete expanded summary");
		expect(expanded).not.toContain("planId");
		rendered(component, 80);
	});

	it.each([
		{
			name: "update_plan" as const,
			args: {
				title: "Improve the viewer",
				steps: [
					{ text: "Implement wrapping", substeps: [{ text: "Render groups" }, { text: "Render leaves" }] },
					{ text: "Verify" },
				],
			},
			expected: "update plan · 2 outcomes · 3 tasks",
		},
		{
			name: "submit_plan" as const,
			args: { planId: "plan-rendering", expectedRevision: 7, title: "Improve the viewer", summary: "Ready" },
			expected: "submit plan · Improve the viewer",
		},
		{
			name: "update_plan_progress" as const,
			args: {
				planId: "plan-rendering",
				expectedRevision: 7,
				updates: [
					{ id: "step-1", status: "completed" },
					{ id: "step-2", status: "in_progress" },
				],
			},
			expected: "plan progress · 1 done · 1 started",
		},
		{
			name: "request_replan" as const,
			args: { planId: "plan-rendering", expectedRevision: 7, reason: "The implementation\nevidence changed" },
			expected: "request replan · The implementation evidence changed",
		},
	])("titles a $name call from its arguments", ({ name, args, expected }) => {
		const input: ToolPresentInput = { args, argsComplete: true, state: "pending", cwd: process.cwd() };
		const presentation = presented(name, input);
		expect(plainTitle(presentation)).toBe(expected);
		expect(presentation.summary).toBeUndefined();
		expect(presentation.body).toBeUndefined();
		expect(rendered(row(name, input))).toContain(`○ ${expected}`);
	});

	it("titles streaming arguments that are incomplete or of the wrong type", () => {
		for (const args of [{}, { steps: null }, { steps: [null, { substeps: "x" }] }, { updates: [7, { status: 1 }] }]) {
			for (const name of ["update_plan", "update_plan_progress", "submit_plan", "request_replan"] as const) {
				const presentation = presented(name, { args, argsComplete: false, state: "pending", cwd: process.cwd() });
				expect(plainTitle(presentation)).toMatch(/^(update plan|plan progress|submit plan|request replan)/);
			}
		}
	});

	it("hides a planning call the plan rejected until the agent has had two tries to correct it", async () => {
		const planning: PlanningState = { mode: "plan", plan: createPlan() };
		const definition = createPlanningToolDefinitions({
			...createController(planning),
			// As the session does before it commits anything.
			updatePlan: async (input) => ({
				...planning.plan!,
				steps: canonicalizePlanSteps(input.steps, planning.plan!),
			}),
		})[0];
		const tool = wrapToolDefinition(definition);
		const args = { steps: [{ text: `Remote, daemon, protocol: ${"#108, ".repeat(8)}#466` }] };
		const call = async (): Promise<ToolPresentInput> => {
			const result = await tool.execute("call", args);
			return {
				args,
				argsComplete: true,
				state: "done",
				result: { ...result, isError: result.isError === true, partial: false },
				cwd: process.cwd(),
			};
		};
		for (const consecutive of [1, 2]) {
			const input = await call();
			// The agent still reads why, as the call's error.
			expect(input.result).toMatchObject({ isError: true, details: { rejection: { consecutive } } });
			expect(resultText(input.result)).toContain(`at most ${PLAN_ITEM_TEXT_MAX_CHARS} characters`);
			expect(presented("update_plan", input).hidden).toBe(true);
			const card = row("update_plan", input);
			expect(card.render(80).lines).toEqual([]);
		}
		// A third rejection in a row shows, with what the plan refused.
		const third = await call();
		const shown = presented("update_plan", third);
		expect(shown.hidden).toBeUndefined();
		expect(nodeText(shown.summary)).toContain("move the specifics to its detail");
		expect(rendered(row("update_plan", third), 80)).toContain("update plan");
	});

	it("shows planning errors readably, never as fallback JSON", () => {
		const input: ToolPresentInput = {
			args: { steps: [] },
			argsComplete: true,
			state: "done",
			result: {
				content: [{ type: "text", text: "Plan changed; apply the latest planning state and retry" }],
				isError: true,
				partial: false,
			},
			cwd: process.cwd(),
		};
		const presentation = presented("update_plan", input);
		expect(nodeText(presentation.summary)).toContain("Plan changed; apply the latest planning state and retry");
		expect(nodeText(presentation.summary)).toContain('"token":"error"');
		expect(presentation.body).toBeUndefined();

		const empty = presented("submit_plan", {
			args: {},
			argsComplete: true,
			state: "done",
			result: { content: [], isError: true, partial: false },
			cwd: process.cwd(),
		});
		expect(nodeText(empty.summary)).toContain("Planning tool failed");

		const component = row("update_plan", input);
		const text = rendered(component);
		expect(text).toContain("✗ update plan");
		expect(text).toContain("Plan changed; apply the latest planning state and retry");
		expect(text).not.toContain("planId");
	});

	it("numbers the checklist's steps and shows their notes", () => {
		const presentation = presented("update_plan", done({ mode: "plan", plan: createPlan() }));
		const steps = presentation.body?.find((node) => node.type === "progress");
		expect(steps).toEqual({
			type: "progress",
			kind: "steps",
			key: "steps:id:step-1",
			steps: [
				{
					key: "id:step-1",
					label: "1 Render the first long planning step without losing EXPANDED_STEP_TAIL",
					status: "done",
					detail: "Confirmed by a focused tool-card test EXPANDED_NOTE_TAIL",
				},
				{ key: "id:step-2", label: "2 Render the active planning step", status: "active" },
				{ key: "id:step-3", label: "3 Render the final pending planning step", status: "pending" },
			],
		});
		expect(nodeText(presentation.body)).not.toContain("revision");
	});

	it("heads a checklist without progress with its size", () => {
		const plan: PlanState = {
			...createPlan(),
			steps: createPlan().steps.map(({ note: _note, ...step }) => ({ ...step, status: "pending" as const })),
		};
		const presentation = presented("update_plan", done({ mode: "plan", plan }));
		expect(texts(presentation.body)).toContain("Checklist · 3 steps");
	});

	it("groups outcomes with substeps under their own titles, in order", () => {
		const plan: PlanState = {
			id: "plan-grouped",
			revision: 2,
			phase: "draft",
			steps: [
				{ id: "a", text: "First outcome", status: "completed" },
				{
					id: "b",
					text: "Grouped outcome",
					status: "in_progress",
					substeps: [
						{ id: "b1", text: "Done part", status: "completed", note: "verified" },
						{ id: "b2", text: "Open part", status: "pending" },
					],
				},
				{ id: "c", text: "Last outcome", status: "pending" },
			],
		};
		const presentation = presented("update_plan", done({ mode: "plan", plan }));
		const progress = (presentation.body ?? []).filter((node) => node.type === "progress");
		expect(progress.map((node) => node.key)).toEqual(["steps:id:a", "outcome:id:b", "steps:id:c"]);
		expect(progress[1]).toMatchObject({
			title: "2 Grouped outcome",
			steps: [
				{ key: "id:b1", label: "2.1 Done part", status: "done", detail: "verified" },
				{ key: "id:b2", label: "2.2 Open part", status: "pending" },
			],
		});
		expect(texts(presentation.body)).toContain("Checklist · 2/4 complete");
	});

	it("shows each unfinished item's detail under it in an expanded checklist, and none collapsed", () => {
		const leafDetail =
			"Retry idempotent requests on 502, 503, and 504 with capped backoff; the fetch tests cover each.";
		const plan: PlanState = {
			id: "plan-detailed",
			revision: 3,
			phase: "ready",
			title: "Retry transient fetch errors",
			summary: "Retry idempotent requests on transient failures.",
			steps: [
				{ id: "a", text: "Parse config", detail: "FINISHED_DETAIL", status: "completed", note: "verified" },
				{
					id: "b",
					text: "Fetch client",
					detail: "Retries are bounded\n and observable.",
					status: "in_progress",
					substeps: [
						{ id: "b1", text: "Add retry", detail: "FINISHED_LEAF_DETAIL", status: "completed" },
						{ id: "b2", text: "Retry transient errors", detail: leafDetail, status: "pending" },
						{ id: "b3", text: "Surface retry count", status: "pending" },
					],
				},
				{ id: "c", text: "Docs", detail: "Document the retry flag.", status: "pending" },
			],
		};
		const input = done({ mode: "plan", plan } satisfies PlanningState, { title: plan.title, summary: plan.summary });
		const presentation = presented("submit_plan", input);
		expect((presentation.body ?? []).filter((node) => node.type === "progress")).toEqual([
			{
				type: "progress",
				kind: "steps",
				key: "steps:id:a",
				steps: [{ key: "id:a", label: "1 Parse config", status: "done", detail: "verified" }],
			},
			{
				type: "progress",
				kind: "steps",
				key: "outcome:id:b",
				title: "2 Fetch client",
				description: "Retries are bounded and observable.",
				steps: [
					{ key: "id:b1", label: "2.1 Add retry", status: "done" },
					{ key: "id:b2", label: "2.2 Retry transient errors", status: "pending", description: leafDetail },
					{ key: "id:b3", label: "2.3 Surface retry count", status: "pending" },
				],
			},
			{
				type: "progress",
				kind: "steps",
				key: "steps:id:c",
				steps: [{ key: "id:c", label: "3 Docs", status: "pending", description: "Document the retry flag." }],
			},
		]);
		expect(nodeText(presentation.summary)).not.toContain("description");

		// Expanded in the TUI, a detail wraps under its item's text; collapsed, the card has none.
		const card = row("submit_plan", input);
		expect(rendered(card, 60)).not.toContain("capped backoff");
		card.setExpanded(true);
		const expanded = rendered(card, 60);
		expect(expanded).toMatch(
			/^( +)○ 2\.2 Retry transient errors\n\1 {2}Retry idempotent requests on 502, 503, and 504 with\n\1 {2}capped backoff; the fetch tests cover each\.$/m,
		);
		expect(expanded).toMatch(/^( +)2 Fetch client \(1\/3\)\n\1Retries are bounded and observable\.$/m);
		expect(expanded).not.toMatch(/FINISHED_DETAIL|FINISHED_LEAF_DETAIL/);

		// The approved plan's card and a progress update's checklist show them the same way.
		const active: PlanState = { ...plan, phase: "active", execution: EXECUTION };
		// As the log holds the host's message: JSON data.
		const execution = presentPlanExecution(
			JSON.parse(JSON.stringify({ role: "custom", ...createPlanExecutionMessage(active), timestamp: 0 })),
		);
		expect(nodeText(execution.body)).toContain(leafDetail);
		expect(nodeText(execution.summary)).not.toContain("description");
		const progress = presented(
			"update_plan_progress",
			done({ mode: "build", plan: active }, progressArgs([{ id: "b2", status: "pending" }])),
		);
		expect(progress.body?.find((node) => node.key === "steps:id:c")).toMatchObject({
			steps: [{ label: "3 Docs", description: "Document the retry flag." }],
		});
		expect(nodeText(progress.summary)).not.toContain("description");
	});

	it("leaves item details out of a checklist they would cut short, and says so", () => {
		const plan: PlanState = {
			id: "plan-long-details",
			revision: 1,
			phase: "ready",
			title: "Many detailed steps",
			summary: "Each step carries a long detail.",
			steps: Array.from({ length: 60 }, (_, index) => ({
				id: `step-${index}`,
				text: `Step ${index}`,
				detail: `DETAIL_${index} ${"d".repeat(300)}`,
				status: "pending" as const,
			})),
		};
		const input = done({ mode: "plan", plan } satisfies PlanningState, { title: plan.title, summary: plan.summary });
		const presentation = presented("submit_plan", input);
		const listed = (presentation.body ?? []).flatMap((node) =>
			node.type === "progress" && node.kind === "steps" ? node.steps : [],
		);
		// Every item is still named; the details would have left most of them out.
		expect(listed).toHaveLength(60);
		expect(nodeText(presentation.body)).not.toContain("DETAIL_");
		expect(texts(presentation.body)).toContain("Item details left out to fit; the plan view shows them");
		expect(presentation.body?.some((node) => node.key === "more")).toBe(false);
		expect(serializedBytes(presentation)).toBeLessThanOrEqual(PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
	});

	it("shows a submitted plan's status and synopsis collapsed and its title and summary as Markdown expanded", () => {
		const plan: PlanState = {
			...createPlan("ready"),
			summary:
				"Replace serialized state with semantic rendering and retain the complete expanded summary.\n\nSECOND_PARAGRAPH",
		};
		const presentation = presented(
			"submit_plan",
			done(
				{ mode: "plan", plan },
				{ planId: "plan-rendering", expectedRevision: 7, title: "Readable planning tools" },
			),
		);
		expect(plainTitle(presentation)).toBe("submit plan · Readable planning tools");
		expect(presentation.summary).toEqual([
			{
				type: "text",
				key: "status",
				text: [
					{ text: "READY", bold: true, token: "warning" },
					{ text: " · submitted for approval · 3 steps", token: "muted" },
				],
			},
			{
				type: "text",
				key: "synopsis",
				text: "Replace serialized state with semantic rendering and retain the complete expanded summary.",
			},
		]);
		expect(nodeText(presentation.body)).toContain("SECOND_PARAGRAPH");
		expect(texts(presentation.body)).toContain("Checklist · 1/3 complete");
	});

	it("titles a replan with its return to a draft and shows its reason", () => {
		const reason = "The schema changed, so the approved migration order no longer holds. ".repeat(3).trim();
		const replan = presented("request_replan", done({ mode: "plan", plan: createPlan("draft") }, { reason }));
		expect(replan.title).toEqual([
			{ text: "request replan", bold: true },
			{ text: " · ", token: "muted" },
			{ text: "back to draft", token: "warning" },
			{ text: " · 1/3 done", token: "muted" },
		]);
		expect(replan.summary).toEqual([{ type: "text", key: "reason", text: reason }]);
		expect(replan.body).toContainEqual({
			type: "markdown",
			key: "plan",
			markdown:
				"### Readable planning tools\n\nReplace serialized state with semantic rendering and retain the complete expanded summary.",
		});
		expect(texts(replan.body)).toContain("Checklist · 1/3 complete");
	});

	it.each([
		{ script: "Latin", reason: "r".repeat(2_000), shown: "r".repeat(2_000) },
		// 3 KiB of UTF-8: 1,023 characters of three bytes, and the three of the ellipsis.
		{ script: "CJK", reason: "語".repeat(2_000), shown: `${"語".repeat(1_023)}…` },
	])("shows a replan's longest $script reason up to its byte limit, cut at a character", ({ reason, shown }) => {
		const input = done({ mode: "plan", plan: createPlan("draft") }, { reason });
		const replan = presented("request_replan", input, PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
		const node = { type: "text", key: "reason", text: shown };
		expect(replan.summary).toEqual([node]);
		expect(replan.body?.[0]).toEqual(node);
	});

	it("shows a draft's title and summary as Markdown only for a submitted or replanned plan", () => {
		const planning: PlanningState = { mode: "plan", plan: createPlan("ready") };
		const presentation = presented("submit_plan", done(planning, { title: "Readable planning tools" }));
		expect(presentation.body).toContainEqual({
			type: "markdown",
			key: "plan",
			markdown:
				"### Readable planning tools\n\nReplace serialized state with semantic rendering and retain the complete expanded summary.",
		});

		const draft = presented("update_plan", done({ mode: "plan", plan: createPlan() }));
		expect(nodeText(draft.body)).not.toContain("complete expanded summary");
	});

	it("shows no plan, and planning details it cannot read, as no active plan", () => {
		for (const details of [{ mode: "plan", plan: null }, { mode: "plan", plan: { id: 3 } }, "garbage", undefined]) {
			const presentation = presented("update_plan", done(details));
			expect(presentation.summary).toEqual([
				{ type: "text", key: "status", text: "No active plan", token: "muted" },
			]);
			expect(presentation.body).toBeUndefined();
		}
	});

	it("bounds a large plan's checklist within the remote bound and counts what it leaves out", () => {
		// Within the 128 KB planning state bound: 200 outcomes of two substeps each.
		const plan: PlanState = {
			id: "plan-large",
			revision: 1,
			phase: "draft",
			title: "T".repeat(300),
			summary: "S".repeat(4_000),
			steps: Array.from({ length: 200 }, (_, index) => ({
				id: `outcome-${index}`,
				text: `Outcome ${index} ${"o".repeat(100)}`,
				status: "pending" as const,
				substeps: Array.from({ length: 2 }, (_, subindex) => ({
					id: `substep-${index}-${subindex}`,
					text: `Substep ${subindex} ${"s".repeat(100)}`,
					status: "pending" as const,
				})),
			})),
		};
		expect(JSON.stringify(plan).length).toBeLessThan(128 * 1024);
		const planning: PlanningState = { mode: "plan", plan };
		const input = done(planning, { title: plan.title, summary: plan.summary });
		const local = presented("submit_plan", input);
		const remote = presented("submit_plan", input, PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
		expect(serializedBytes(local)).toBeLessThanOrEqual(PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
		expect(remote).toEqual(local);
		const more = local.body?.at(-1);
		expect(more).toMatchObject({ type: "text", key: "more", token: "muted" });
		expect(nodeText([more as UiNode])).toMatch(/… \d+ more items/);
		expect(texts(local.body)).toContain("Checklist · 200 outcomes · 400 tasks");
		expect(nodeText(local.summary)).toContain("DRAFT");
	});

	it("bounds a checklist by its encoded size, so a plan in a non-Latin script fits the remote bound too", () => {
		const plan: PlanState = {
			id: "plan-wide",
			revision: 1,
			phase: "draft",
			title: "計画",
			summary: "概要",
			steps: Array.from({ length: 200 }, (_, index) => ({
				id: `outcome-${index}`,
				text: `成果 ${index} ${"語".repeat(100)}`,
				status: "pending" as const,
			})),
		};
		const input = done({ mode: "plan", plan } satisfies PlanningState, { title: plan.title, summary: plan.summary });
		const remote = presented("submit_plan", input, PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
		expect(serializedBytes(remote)).toBeLessThanOrEqual(PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
		expect(texts(remote.body)).toContain("Checklist · 200 steps");
	});

	it("numbers a single progress update in its title and shows its row and note, never the phase or revision", () => {
		const planning: PlanningState = { mode: "build", plan: createExecutingPlan() };
		const args = progressArgs([{ id: " b2 ", status: "completed", note: EXECUTION_NOTE }]);
		const presentation = presented("update_plan_progress", done(planning, args));
		expect(presentation.title).toEqual([
			{ text: "plan progress", bold: true },
			{ text: " · ", token: "muted" },
			{ text: "done", token: "success" },
			{ text: " 2.2" },
			{ text: " · ", token: "muted" },
			{ text: "3/6", token: "muted" },
		]);
		const summary = [
			{
				type: "progress",
				kind: "steps",
				key: "change:id:b2",
				steps: [{ key: "id:b2", label: "2.2 Retry transient errors", status: "done" }],
			},
			{ type: "text", key: "note:id:b2", text: EXECUTION_NOTE, token: "muted" },
		];
		expect(presentation.summary).toEqual(summary);
		// Expanded: the row and its note, then the checklist with only the outcome the update touched open.
		expect(presentation.body).toEqual([
			...summary,
			{
				type: "text",
				key: "checklist",
				text: [
					{ text: "Checklist", bold: true },
					{ text: " · 3/6 complete", token: "muted" },
				],
			},
			{
				type: "progress",
				kind: "steps",
				key: "steps:id:a",
				steps: [{ key: "id:a", label: "1 Parse config", status: "done" }],
			},
			{
				type: "progress",
				kind: "steps",
				key: "outcome:id:b",
				title: "2 Fetch client",
				steps: [
					{ key: "id:b1", label: "2.1 Add retry", status: "done" },
					{
						key: "id:b2",
						label: "2.2 Retry transient errors",
						status: "done",
						detail: EXECUTION_NOTE,
					},
					{ key: "id:b3", label: "2.3 Surface retry count", status: "active" },
				],
			},
			{
				type: "progress",
				kind: "steps",
				key: "steps:id:c",
				steps: [{ key: "id:c", label: "3 Docs", status: "pending", detail: "0/2 tasks" }],
			},
		]);

		const component = row("update_plan_progress", done(planning, args));
		const collapsed = rendered(component, 80);
		expect(collapsed).toContain("✓ plan progress · done 2.2 · 3/6");
		expect(collapsed).toMatch(/^ +✓ 2\.2 Retry transient errors$/m);
		expect(collapsed).toContain("backoff capped at 8s");
		expect(collapsed).not.toMatch(/EXECUTING|revision|Checklist/);
	});

	it("keeps a routine progress update without a note to its title and one row", () => {
		const planning: PlanningState = { mode: "build", plan: createExecutingPlan() };
		const presentation = presented(
			"update_plan_progress",
			done(planning, progressArgs([{ id: "b3", status: "in_progress" }])),
		);
		expect(plainTitle(presentation)).toBe("plan progress · started 2.3 · 3/6");
		expect(presentation.summary).toEqual([
			{
				type: "progress",
				kind: "steps",
				key: "change:id:b3",
				steps: [{ key: "id:b3", label: "2.3 Surface retry count", status: "active" }],
			},
		]);
		expect(texts(presentation.body)).toContain("Checklist · 3/6 complete");
	});

	it("calls a progress update that returns the current item to pending a pause", () => {
		const plan = createExecutingPlan();
		const paused: PlanState = {
			...plan,
			steps: plan.steps.map((step) =>
				step.substeps
					? {
							...step,
							substeps: step.substeps.map((leaf) =>
								leaf.id === "b3" ? { ...leaf, status: "pending" as const } : leaf,
							),
						}
					: step,
			),
		};
		const presentation = presented(
			"update_plan_progress",
			done({ mode: "build", plan: paused }, progressArgs([{ id: "b3", status: "pending" }])),
		);
		expect(presentation.title).toContainEqual({ text: "paused", token: "warning" });
		expect(plainTitle(presentation)).toBe("plan progress · paused 2.3 · 3/6");
	});

	it("titles an item finished as the next starts with both numbers and gives each a row that fits", () => {
		const plan = createExecutingPlan();
		// Within an outcome: the finished item and its note, then the started one.
		const within = presented(
			"update_plan_progress",
			done(
				{ mode: "build", plan },
				progressArgs([
					{ id: "b3", status: "in_progress" },
					{ id: "b2", status: "completed", note: EXECUTION_NOTE },
				]),
			),
		);
		expect(within.title).toEqual([
			{ text: "plan progress", bold: true },
			{ text: " · ", token: "muted" },
			{ text: "2.2", token: "success" },
			{ text: " → ", token: "muted" },
			{ text: "2.3", token: "accent" },
			{ text: " · ", token: "muted" },
			{ text: "3/6", token: "muted" },
		]);
		expect(within.summary?.map((node) => node.key)).toEqual(["change:id:b2", "note:id:b2", "change:id:b3"]);

		// Into the next outcome: the outcome the finished item completed, then the one the started item opens.
		const longest = "Surface retry count ".padEnd(PLAN_ITEM_TEXT_MAX_CHARS, "x");
		const moved: PlanState = {
			...plan,
			steps: [
				plan.steps[0]!,
				{
					...plan.steps[1]!,
					status: "completed",
					substeps: plan.steps[1]!.substeps!.map((substep) => ({
						...substep,
						status: "completed" as const,
						...(substep.id === "b3" ? { text: longest, note: "Count shown in the fetch summary" } : {}),
					})),
				},
				{
					...plan.steps[2]!,
					status: "in_progress",
					substeps: [{ ...plan.steps[2]!.substeps![0]!, status: "in_progress" }, plan.steps[2]!.substeps![1]!],
				},
			],
		};
		const args = progressArgs([
			{ id: "b3", status: "completed", note: "Count shown in the fetch summary" },
			{ id: "c1", status: "in_progress" },
		]);
		const across = presented("update_plan_progress", done({ mode: "build", plan: moved }, args));
		expect(plainTitle(across)).toBe("plan progress · 2.3 → 3.1 · 4/6");
		expect(across.summary?.map((node) => node.key)).toEqual([
			"change:id:b3",
			"note:id:b3",
			"milestone:id:b",
			"opened:id:c",
			"change:id:c1",
		]);
		expect(texts(across.summary)).toEqual([
			"Count shown in the fetch summary",
			"Outcome 2 complete · Fetch client",
			"Outcome 3 · Docs",
		]);
		// At 80 columns nothing is cut: an item's text is at most one row long.
		const collapsed = rendered(row("update_plan_progress", done({ mode: "build", plan: moved }, args)), 80);
		expect(collapsed).not.toContain("…");
		expect(collapsed).toContain(`✓ 2.3 ${longest}`);
		expect(collapsed).toMatch(/^ +● 3\.1 Update README$/m);
	});

	it("calls out an outcome once, after both rows, when the two moved items both finished it", () => {
		const plan = createExecutingPlan();
		const finished: PlanState = {
			...plan,
			steps: [
				plan.steps[0]!,
				{
					...plan.steps[1]!,
					status: "completed",
					substeps: plan.steps[1]!.substeps!.map((substep) => ({ ...substep, status: "completed" as const })),
				},
				plan.steps[2]!,
			],
		};
		// One call may complete the last substep and edit the evidence of an earlier completed one.
		const args = progressArgs([
			{ id: "b3", status: "completed" },
			{ id: "b2", status: "completed", note: EXECUTION_NOTE },
		]);
		const presentation = presented("update_plan_progress", done({ mode: "build", plan: finished }, args));
		expect(plainTitle(presentation)).toBe("plan progress · 2 done · 4/6");
		expect(presentation.summary?.map((node) => node.key)).toEqual([
			"change:id:b3",
			"change:id:b2",
			"note:id:b2",
			"milestone:id:b",
		]);
		expect(texts(presentation.summary)).toEqual([EXECUTION_NOTE, "Outcome 2 complete · Fetch client"]);
	});

	it("lists several progress updates, finished work first, and calls out an outcome they complete", () => {
		const plan = createExecutingPlan();
		const moved: PlanState = {
			...plan,
			steps: [
				plan.steps[0]!,
				{
					...plan.steps[1]!,
					status: "completed",
					substeps: plan.steps[1]!.substeps!.map((substep) => ({ ...substep, status: "completed" as const })),
				},
				{
					...plan.steps[2]!,
					status: "in_progress",
					substeps: [{ ...plan.steps[2]!.substeps![0]!, status: "in_progress" }, plan.steps[2]!.substeps![1]!],
				},
			],
		};
		const args = progressArgs([
			{ id: "c1", status: "in_progress" },
			{ id: "b2", status: "completed", note: EXECUTION_NOTE },
			{ id: "b3", status: "completed" },
		]);
		const presentation = presented("update_plan_progress", done({ mode: "build", plan: moved }, args));
		expect(plainTitle(presentation)).toBe("plan progress · 2 done · 1 started · 4/6");
		expect(presentation.summary).toEqual([
			{
				type: "progress",
				kind: "steps",
				key: "changes",
				steps: [
					{ key: "id:b2", label: "2.2 Retry transient errors", status: "done", detail: EXECUTION_NOTE },
					{ key: "id:b3", label: "2.3 Surface retry count", status: "done" },
					{ key: "id:c1", label: "3.1 Update README", status: "active" },
				],
			},
			{
				type: "text",
				key: "milestone:id:b",
				text: [
					{ text: "Outcome 2 complete", bold: true, token: "success" },
					{ text: " · Fetch client", token: "muted" },
				],
			},
		]);
		// Both touched outcomes open in the expanded checklist; the untouched one stays one step.
		const groups = (presentation.body ?? []).filter((node) => node.type === "progress").map((node) => node.key);
		expect(groups).toEqual(["changes", "steps:id:a", "outcome:id:b", "outcome:id:c"]);
	});

	it("marks the progress update that completes the plan", () => {
		const plan = createExecutingPlan();
		const complete: PlanState = {
			...plan,
			phase: "completed",
			steps: plan.steps.map((step) => ({
				...step,
				status: "completed" as const,
				...(step.substeps
					? { substeps: step.substeps.map((substep) => ({ ...substep, status: "completed" as const })) }
					: {}),
			})),
		};
		const presentation = presented(
			"update_plan_progress",
			done({ mode: "build", plan: complete }, progressArgs([{ id: "c2", status: "completed" }])),
		);
		expect(presentation.title).toContainEqual({ text: "COMPLETE 6/6", bold: true, token: "success" });
		expect(plainTitle(presentation)).toBe("plan progress · done 3.2 · COMPLETE 6/6");
		expect(texts(presentation.summary)).toEqual(["Outcome 3 complete · Docs"]);
	});

	it("bounds a progress update of a large plan within the remote bound and counts what it leaves out", () => {
		const plan: PlanState = {
			id: "plan-large",
			revision: 40,
			phase: "completed",
			execution: EXECUTION,
			steps: Array.from({ length: 200 }, (_, index) => ({
				id: `outcome-${index}`,
				text: `Outcome ${index} ${"o".repeat(100)}`,
				status: "completed" as const,
				substeps: Array.from({ length: 2 }, (_, subindex) => ({
					id: `substep-${index}-${subindex}`,
					text: `Substep ${subindex} ${"s".repeat(100)}`,
					status: "completed" as const,
				})),
			})),
		};
		expect(JSON.stringify(plan).length).toBeLessThan(128 * 1024);
		const updates = plan.steps.flatMap((step) =>
			(step.substeps ?? []).map((substep) => ({ id: substep.id, status: "completed" })),
		);
		const input = done({ mode: "build", plan } satisfies PlanningState, progressArgs(updates));
		const local = presented("update_plan_progress", input);
		const remote = presented("update_plan_progress", input, PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
		expect(serializedBytes(local)).toBeLessThanOrEqual(PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
		expect(remote).toEqual(local);
		expect(plainTitle(local)).toBe("plan progress · 400 done · COMPLETE 400/400");
		const listed = local.summary?.find((node) => node.type === "progress");
		expect(listed?.type === "progress" && listed.kind === "steps" ? listed.steps.length : 0).toBeLessThanOrEqual(8);
		expect(texts(local.summary).some((text) => /^… \d+ more updates$/.test(text))).toBe(true);
		expect(texts(local.summary)).toContain("… 192 more outcomes complete");
		expect(nodeText(local.body)).toMatch(/… \d+ more items/);
	});

	it("bounds the notes of two moved items by their encoded size, so long non-Latin notes fit the remote bound", () => {
		const note = "語".repeat(1_000);
		const plan: PlanState = {
			id: "plan-wide",
			revision: 40,
			phase: "active",
			execution: EXECUTION,
			steps: Array.from({ length: 200 }, (_, index) => ({
				id: `outcome-${index}`,
				text: `成果 ${index} ${"語".repeat(30)}`,
				status:
					index === 0 ? ("completed" as const) : index === 1 ? ("in_progress" as const) : ("pending" as const),
				substeps: Array.from({ length: 2 }, (_, subindex) => ({
					id: `substep-${index}-${subindex}`,
					text: `手順 ${subindex} ${"語".repeat(20)}`,
					status:
						index === 0 || (index === 1 && subindex === 0)
							? ("completed" as const)
							: index === 1
								? ("in_progress" as const)
								: ("pending" as const),
					...(index === 0 && subindex === 1 ? { note } : {}),
					...(index === 1 && subindex === 0 ? { note } : {}),
				})),
			})),
		};
		const args = progressArgs([
			{ id: "substep-0-1", status: "completed", note },
			{ id: "substep-1-0", status: "completed", note },
		]);
		const input = done({ mode: "build", plan } satisfies PlanningState, args);
		const remote = presented("update_plan_progress", input, PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
		expect(serializedBytes(remote)).toBeLessThanOrEqual(PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
		expect(remote.summary?.map((node) => node.key)).toEqual([
			"change:id:substep-0-1",
			"note:id:substep-0-1",
			"milestone:id:outcome-0",
			"change:id:substep-1-0",
			"note:id:substep-1-0",
		]);
		// Each note is cut, at a character, to its share of the budget.
		const notes = texts(remote.summary).filter((text) => text.startsWith("語"));
		expect(notes).toHaveLength(2);
		for (const shown of notes) {
			expect(shown).toMatch(/^語+…$/);
			expect(shown.length).toBeLessThan(note.length);
		}
		expect(texts(remote.body)).toContain("Checklist · 3/400 complete");
	});

	it.each(
		LARGE_CARDS.flatMap(({ card, present }) =>
			(["wide", "many"] as const).map((shape) => ({ card, shape, present })),
		),
	)(
		"holds every planning card within the remote bound with maximal summaries: $card, $shape",
		({ shape, present }) => {
			const remote = present(shape, PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
			const local = present(shape, PRESENTATION_MAX_SERIALIZED_BYTES);
			// A card over the bound gets the generic presentation, and a message none.
			expect(serializedBytes(local)).toBeLessThanOrEqual(PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
			expect(remote).toEqual(local);
			expect(local?.summary).toBeDefined();
			expect(texts(local?.body).at(-1)).toMatch(/^… \d+ more items$/);
			expect(local?.body?.at(-1)?.key).toBe("more");
		},
	);

	it.each([
		{
			card: "submit_plan with a long summary",
			name: "submit_plan" as const,
			summary: "要".repeat(2_000),
			args: { title: "Large plan" },
			phase: "ready" as const,
		},
		{
			card: "a noted progress update",
			name: "update_plan_progress" as const,
			summary: "A one-line summary.",
			args: progressArgs([{ id: longId("step-0"), status: "in_progress", note: EXECUTION_NOTE }]),
			phase: "active" as const,
		},
	])("fills the card with the checklist: $card", ({ name, summary, args, phase }) => {
		const plan: PlanState = {
			id: longId("plan"),
			revision: 7,
			phase,
			title: "Large plan",
			summary,
			steps: Array.from({ length: 250 }, (_, index) => ({
				id: longId(`step-${index}`),
				text: `Step ${index + 1}`,
				status: "pending" as const,
			})),
		};
		if (phase === "active") {
			plan.execution = EXECUTION;
			plan.steps[0] = { ...plan.steps[0]!, status: "in_progress", note: EXECUTION_NOTE };
		}
		const input = done({ mode: phase === "active" ? "build" : "plan", plan } satisfies PlanningState, args);
		const card = presented(name, input, PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
		expect(serializedBytes(card)).toBeGreaterThanOrEqual(14 * 1024);
		expect(serializedBytes(card)).toBeLessThanOrEqual(PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
		const body = card.body ?? [];
		const listed = body
			.slice(body.findIndex((node) => node.key === "checklist"))
			.flatMap((node) => (node.type === "progress" && node.kind === "steps" ? node.steps : []));
		const omitted = Number(/^… (\d+) more items$/.exec(texts(body).at(-1) ?? "")?.[1]);
		expect(listed.length + omitted).toBe(250);
	});

	it("titles a new draft with its size and lists its title and outcomes", () => {
		const plan: PlanState = { ...createDraftPlan(), revision: 1 };
		const presentation = presented("update_plan", done({ mode: "plan", plan }, { steps: [] }));
		expect(plainTitle(presentation)).toBe("update plan · new draft · 3 outcomes · 6 tasks");
		expect(presentation.summary).toEqual([
			{ type: "text", key: "plan-title", text: [{ text: "Retry transient fetch errors", bold: true }] },
			{
				type: "progress",
				kind: "steps",
				key: "outcomes",
				steps: [
					{ key: "id:a", label: "1 Parse config", status: "pending" },
					{ key: "id:b", label: "2 Fetch client", status: "pending", detail: "0/3 tasks" },
					{ key: "id:c", label: "3 Docs", status: "pending", detail: "0/2 tasks" },
				],
			},
		]);
		// Expanded, the outcomes show once, in the checklist.
		const keys = (presentation.body ?? []).map((node) => node.key);
		expect(keys).toEqual(["plan-title", "checklist", "steps:id:a", "outcome:id:b", "outcome:id:c"]);
	});

	it("counts and lists the items a draft update added", () => {
		const draft = createDraftPlan();
		const plan: PlanState = {
			...draft,
			steps: [
				draft.steps[0]!,
				{ id: "fresh", text: "Handle rate limits", status: "pending" },
				{
					...draft.steps[2]!,
					substeps: [draft.steps[2]!.substeps![0]!, { id: "c3", text: "Document the flag", status: "pending" }],
				},
			],
		};
		const args = {
			planId: plan.id,
			expectedRevision: 3,
			steps: [
				{ id: " a ", text: "Parse config" },
				// An id the plan did not keep is a new item too.
				{ id: "gone", text: "Handle rate limits" },
				{ id: "c", text: "Docs", substeps: [{ id: "c1", text: "Update README" }, { text: "Document the flag" }] },
			],
		};
		const presentation = presented("update_plan", done({ mode: "plan", plan }, args));
		expect(plainTitle(presentation)).toBe("update plan · 3 outcomes · 4 tasks · 2 new");
		expect(presentation.summary).toEqual([
			{
				type: "progress",
				kind: "steps",
				key: "added",
				steps: [
					{ key: "id:fresh", label: "2 Handle rate limits", status: "pending" },
					// A new substep is named by its number and text, without its outcome's.
					{ key: "id:c3", label: "3.2 Document the flag", status: "pending" },
				],
			},
		]);

		// So a row holds the longest text an item may have at 80 columns.
		const longest = "Document the flag ".padEnd(PLAN_ITEM_TEXT_MAX_CHARS, "x");
		const grouped = plan.steps[2]!;
		const long: PlanState = {
			...plan,
			steps: [
				plan.steps[0]!,
				plan.steps[1]!,
				{ ...grouped, substeps: [grouped.substeps![0]!, { id: "c3", text: longest, status: "pending" }] },
			],
		};
		const collapsed = rendered(row("update_plan", done({ mode: "plan", plan: long }, args)), 80);
		expect(collapsed).toContain(`○ 3.2 ${longest}`);
		expect(collapsed).not.toContain("…");
	});

	it("still serializes the canonical planning state for the model", async () => {
		const planning: PlanningState = { mode: "plan", plan: createPlan() };
		const definition = createPlanningToolDefinitions(createController(planning))[0];
		const result = await definition.execute(
			"plan-tool-payload",
			{ title: "Readable planning tools", steps: [{ text: "Render semantic cards" }] },
			undefined,
			undefined,
			{} as never,
		);
		const content = result.content[0];
		expect(content?.type).toBe("text");
		if (content?.type !== "text") throw new Error("Expected text planning result");
		expect(JSON.parse(content.text)).toMatchObject({
			mode: "plan",
			planId: "plan-rendering",
			revision: 7,
			phase: "draft",
		});
	});

	it("hands update_plan's item details to the plan, trimmed, and an empty one as none", async () => {
		const planning: PlanningState = { mode: "plan", plan: createPlan() };
		const updatePlan = vi.fn<PlanningToolController["updatePlan"]>(async () => planning.plan!);
		const definition = createPlanningToolDefinitions({ ...createController(planning), updatePlan })[0];
		await definition.execute(
			"plan-tool-detail",
			{
				steps: [
					{
						text: " Fetch client ",
						detail: " Retries are bounded. ",
						substeps: [{ text: "Add retry", detail: "   " }, { text: "Surface retry count" }],
					},
				],
			},
			undefined,
			undefined,
			{} as never,
		);
		expect(updatePlan).toHaveBeenCalledExactlyOnceWith({
			steps: [
				{
					id: undefined,
					text: "Fetch client",
					detail: "Retries are bounded.",
					substeps: [
						{ id: undefined, text: "Add retry", detail: undefined },
						{ id: undefined, text: "Surface retry count", detail: undefined },
					],
				},
			],
		});
	});

	it("is the presenter the planning tool definitions carry", () => {
		const planning: PlanningState = { mode: "plan", plan: createPlan() };
		const definitions = createPlanningToolDefinitions(createController(planning));
		for (const definition of definitions) {
			expect(definition.present).toBeDefined();
			const input = done(planning);
			const present = definition.present as ToolPresenter | undefined;
			expect(present?.(input)).toEqual(BUILTIN_PRESENTERS.tool(definition.name)?.present(input));
		}
	});
});
