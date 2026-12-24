/**
 * Presenters of the native planning tools (RFC §8.3, Q9): update_plan,
 * submit_plan, update_plan_progress, and request_replan. A call's title names
 * what it changed, and its collapsed summary shows only what is worth reading:
 * the items a progress update moved and its evidence, the items a draft update
 * added, a submitted plan's status and synopsis, and a replan's reason. The
 * plan status above the editor shows the plan's phase and progress, so a card
 * repeats them only where the call changes them. Expanded, a card adds the
 * plan's numbered checklist; a progress update's checklist opens only the
 * outcomes it touched. The checklist takes what the rest of its card leaves of
 * the remote bound, so a large plan still presents within it; the plan
 * inspector shows the checklist whole.
 *
 * The host's plan execution message (`volt-plan-execution`) presents the same
 * way: the approved plan it starts, not the model's instructions and ids.
 */

import { Buffer } from "node:buffer";
import {
	type MessagePresentation,
	PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES,
	type ToolPresentation,
	type UiNode,
	type UiNodeStyledText,
	type UiNodeToken,
} from "@hansjm10/volt-protocol";
import {
	getPlanLeafSteps,
	type PlanItem,
	type PlanningState,
	type PlanPhase,
	type PlanState,
	type PlanStep,
	type PlanStepStatus,
	parsePlanningState,
} from "../planning.ts";
import { type MessagePresenter, resultText, type ToolPresenter, type ToolPresentInput } from "../ui/presentation.ts";
import { type Args, isFailed, isRecord, oneLine, type StyledSpans, stringArg, textNode } from "./present-utils.ts";

export type PlanningToolName = "update_plan" | "submit_plan" | "update_plan_progress" | "request_replan";

const TOOL_LABELS: Readonly<Record<PlanningToolName, string>> = {
	update_plan: "update plan",
	submit_plan: "submit plan",
	update_plan_progress: "plan progress",
	request_replan: "request replan",
};

/** Longest step or substep text a checklist shows. */
const STEP_TEXT_MAX_CHARS = 300;
/** Longest execution note a checklist shows. */
const NOTE_MAX_CHARS = 200;
/** Longest item detail a checklist shows under its item. */
const DETAIL_MAX_CHARS = 600;
/** Longest execution note a progress update shows on lines of its own. */
const NOTE_LINE_MAX_CHARS = 1_000;
/**
 * Most UTF-8 bytes of the notes a progress update shows on lines of their
 * own, shared evenly by its moved items: one longest note in any common
 * script. A card shows its summary both collapsed and expanded, so this
 * bounds its share of the remote bound however the notes are written.
 */
const NOTE_LINES_MAX_BYTES = 3 * 1024;
/** Longest plan title and summary a submitted plan shows. */
const PLAN_TITLE_MAX_CHARS = 300;
const PLAN_SUMMARY_MAX_CHARS = 2_000;
/** Longest synopsis of a submitted plan's summary a collapsed card shows. */
const SYNOPSIS_MAX_CHARS = 300;
/** Longest replan reason shown, and its most serialized bytes: a card holds it twice, in its summary and its body. */
const REASON_MAX_CHARS = 2_000;
const REASON_MAX_BYTES = 3 * 1024;
/** Longest error a failed call shows. */
const ERROR_MAX_CHARS = 2_000;
/**
 * Most serialized bytes of a whole card before the checklist items it leaves
 * out are counted instead. The 1 KiB below the remote bound holds the
 * checklist's closing lines ("… N more items", "Item details left out…") and
 * the paths that remote redaction lengthens.
 */
const CARD_MAX_BYTES = PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES - 1024;
/** Most items, and serialized bytes of them, a collapsed list shows; the rest are counted. */
const LIST_MAX_ITEMS = 8;
const LIST_MAX_BYTES = 2 * 1024;

/** How a progress update names the status it moves an item to. */
const STATUS_VERBS: Readonly<Record<PlanStepStatus, string>> = {
	completed: "done",
	in_progress: "started",
	pending: "paused",
};
const STATUS_TOKENS: Readonly<Record<PlanStepStatus, UiNodeToken>> = {
	completed: "success",
	in_progress: "accent",
	pending: "warning",
};
/** The order a progress update lists the items it moved in: finished work first. */
const STATUS_ORDER: readonly PlanStepStatus[] = ["completed", "in_progress", "pending"];

const SEPARATOR: StyledSpans[number] = { text: " · ", token: "muted" };

type StepsNode = Extract<UiNode, { type: "progress"; kind: "steps" }>;
type Step = StepsNode["steps"][number];

/** What a completed call shows; its title defaults to the one its arguments give. */
interface DonePresentation {
	readonly title?: UiNodeStyledText;
	readonly summary: UiNode[];
	/** What the body shows before the checklist. */
	readonly head: UiNode[];
	/** The outcomes whose substeps the checklist lists; all of them by default. */
	readonly open?: (outcome: PlanStep) => boolean;
}

function clip(text: string, max: number): string {
	const trimmed = text.trim();
	return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

function count(value: number, singular: string, plural = `${singular}s`): string {
	return `${value} ${value === 1 ? singular : plural}`;
}

function bytesOf(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** `value` clipped to `maxChars`, then to `maxBytes` serialized bytes, cut between characters. */
export function clipToBytes(value: string, maxChars: number, maxBytes: number): string {
	const text = clip(value, maxChars);
	// bytesOf counts the two quotes JSON wraps a string in.
	if (bytesOf(text) - 2 <= maxBytes) return text;
	let room = maxBytes - Buffer.byteLength("…", "utf8");
	let end = 0;
	for (const char of text) {
		room -= bytesOf(char) - 2;
		if (room < 0) break;
		end += char.length;
	}
	return `${text.slice(0, end).trimEnd()}…`;
}

/** What update_plan changes: its outcomes, and its tasks when outcomes have substeps. */
function updatePlanDetail(args: Args): string | undefined {
	if (!Array.isArray(args.steps)) return undefined;
	const steps = args.steps;
	const tasks = steps.reduce<number>(
		(total, step) => total + (isRecord(step) && Array.isArray(step.substeps) ? step.substeps.length : 1),
		0,
	);
	const grouped = steps.some((step) => isRecord(step) && Array.isArray(step.substeps));
	return grouped ? `${count(steps.length, "outcome")} · ${count(tasks, "task")}` : count(steps.length, "step");
}

/** What update_plan_progress changes: how many items it moves to each status. */
function progressDetail(args: Args): string | undefined {
	if (!Array.isArray(args.updates)) return undefined;
	const counts: Record<PlanStepStatus, number> = { completed: 0, in_progress: 0, pending: 0 };
	for (const update of args.updates) {
		const status = isRecord(update) ? update.status : undefined;
		if (status === "completed" || status === "in_progress" || status === "pending") counts[status] += 1;
	}
	const labels = STATUS_ORDER.filter((status) => counts[status] > 0).map(
		(status) => `${counts[status]} ${STATUS_VERBS[status]}`,
	);
	return labels.join(" · ") || count(args.updates.length, "update");
}

function callDetail(name: PlanningToolName, args: Args): string | undefined {
	switch (name) {
		case "update_plan":
			return updatePlanDetail(args);
		case "update_plan_progress":
			return progressDetail(args);
		case "submit_plan":
			return stringArg(args, "title")?.trim() || undefined;
		case "request_replan":
			return stringArg(args, "reason")?.trim() || undefined;
	}
}

function titleFor(name: PlanningToolName, detail: string | undefined): UiNodeStyledText {
	return [
		{ text: TOOL_LABELS[name], bold: true },
		...(detail === undefined ? [] : [{ text: ` · ${oneLine(detail)}`, token: "muted" as const }]),
	];
}

/** The planning state a call committed, when its details hold a valid one. */
function planningOf(details: unknown): PlanningState | undefined {
	try {
		return parsePlanningState(details);
	} catch {
		return undefined;
	}
}

function phaseLabel(phase: PlanPhase): string {
	switch (phase) {
		case "ready":
			return "READY";
		case "active":
			return "EXECUTING";
		case "completed":
			return "COMPLETE";
		case "handed_off":
			return "HANDED OFF";
		default:
			return "DRAFT";
	}
}

function phaseToken(phase: PlanPhase): UiNodeToken {
	return phase === "ready" ? "warning" : phase === "completed" ? "success" : phase === "draft" ? "muted" : "accent";
}

function progressOf(plan: PlanState): { completed: number; total: number } {
	const leaves = getPlanLeafSteps(plan);
	return { completed: leaves.filter((leaf) => leaf.status === "completed").length, total: leaves.length };
}

/** A plan's size: its outcomes and tasks when outcomes have substeps, else its steps. */
function planSize(plan: PlanState): string {
	const tasks = getPlanLeafSteps(plan).length;
	return plan.steps.some((step) => step.substeps !== undefined)
		? `${count(plan.steps.length, "outcome")} · ${count(tasks, "task")}`
		: count(tasks, "step");
}

function stepStatus(status: PlanStepStatus): Step["status"] {
	return status === "completed" ? "done" : status === "in_progress" ? "active" : "pending";
}

/** A node key of a plan item: its id, prefixed so a key never collides with a positional one. */
function itemKey(id: string, position: number | string): string {
	return id.length <= 200 ? `id:${id}` : `n:${position}`;
}

/** Item text after its checklist number, the number the model's plan checkpoint gives it. */
function numbered(number: string, text: string): string {
	return `${number} ${oneLine(text, STEP_TEXT_MAX_CHARS)}`;
}

function stepOf(key: string, label: string, item: PlanItem): Step {
	return {
		key,
		label,
		status: stepStatus(item.status),
		...(item.note ? { detail: oneLine(item.note, NOTE_MAX_CHARS) } : {}),
	};
}

/** An outcome as one step: a grouped outcome with how many of its tasks are done. */
function outcomeStep(step: PlanStep, index: number): Step {
	const key = itemKey(step.id, index);
	const label = numbered(`${index + 1}`, step.text);
	if (step.substeps === undefined) return stepOf(key, label, step);
	const done = step.substeps.filter((substep) => substep.status === "completed").length;
	return { key, label, status: stepStatus(step.status), detail: `${done}/${count(step.substeps.length, "task")}` };
}

/** A leaf of the plan: an outcome without substeps, or a substep of the outcome holding it. */
interface NumberedLeaf {
	readonly item: PlanItem;
	readonly outcome: PlanStep;
	/** "3", or "3.2" for the second substep of the third outcome. */
	readonly number: string;
	readonly outcomeNumber: string;
	readonly key: string;
	readonly outcomeKey: string;
}

function numberedLeaves(plan: PlanState): Map<string, NumberedLeaf> {
	const leaves = new Map<string, NumberedLeaf>();
	for (const [index, outcome] of plan.steps.entries()) {
		const outcomeNumber = `${index + 1}`;
		const outcomeKey = itemKey(outcome.id, index);
		if (outcome.substeps === undefined) {
			leaves.set(outcome.id, {
				item: outcome,
				outcome,
				number: outcomeNumber,
				outcomeNumber,
				key: outcomeKey,
				outcomeKey,
			});
			continue;
		}
		for (const [subindex, item] of outcome.substeps.entries()) {
			const number = `${outcomeNumber}.${subindex + 1}`;
			leaves.set(item.id, { item, outcome, number, outcomeNumber, key: itemKey(item.id, number), outcomeKey });
		}
	}
	return leaves;
}

/** Steps as one list of at most LIST_MAX_ITEMS within LIST_MAX_BYTES, then how many more there are. */
function listNodes(key: string, steps: readonly Step[], noun: string): UiNode[] {
	const shown: Step[] = [];
	let budget = LIST_MAX_BYTES;
	for (const step of steps) {
		const bytes = bytesOf(step);
		if (shown.length === LIST_MAX_ITEMS || bytes > budget) break;
		budget -= bytes;
		shown.push(step);
	}
	const nodes: UiNode[] = shown.length === 0 ? [] : [{ type: "progress", kind: "steps", key, steps: shown }];
	const omitted = steps.length - shown.length;
	if (omitted > 0) nodes.push(textNode(`${key}-more`, `… ${count(omitted, `more ${noun}`)}`, "muted"));
	return nodes;
}

/** An unfinished item's detail, as the text a checklist shows under it; a finished item keeps to its note. */
function descriptionOf(item: PlanItem): string | undefined {
	return item.detail && item.status !== "completed" ? oneLine(item.detail, DETAIL_MAX_CHARS) : undefined;
}

/**
 * The plan's checklist: its progress, or its size before any progress, then
 * its numbered outcomes as progress steps, consecutive outcomes without
 * substeps together and each outcome with substeps that `open` admits as a
 * group titled with its text. An outcome it does not open is one step with
 * its task count. Each unfinished item has its detail under it. Leaves past
 * `budget` serialized bytes are counted instead; a checklist the details
 * would cut short leaves them out and says so, so it still names every item
 * it can.
 */
function checklistNodes(plan: PlanState, budget: number, open: (outcome: PlanStep) => boolean = () => true): UiNode[] {
	const detailed = buildChecklist(plan, budget, open, true);
	if (detailed.omitted === 0 || detailed.described === 0) return detailed.nodes;
	return [
		...buildChecklist(plan, budget, open, false).nodes,
		textNode("details-omitted", "Item details left out to fit; the plan view shows them", "muted"),
	];
}

/**
 * Charges `budget` what the nodes add to a card: the header, each steps node
 * when it opens, and each step with a comma. The first step of a node has no
 * comma, which pays for the one before the node.
 */
function buildChecklist(
	plan: PlanState,
	budget: number,
	open: (outcome: PlanStep) => boolean,
	describe: boolean,
): { nodes: UiNode[]; omitted: number; described: number } {
	const leaves = getPlanLeafSteps(plan);
	const { completed, total } = progressOf(plan);
	const started = leaves.some((leaf) => leaf.status !== "pending");
	const header = textNode("checklist", [
		{ text: "Checklist", bold: true },
		{ text: ` · ${started ? `${completed}/${total} complete` : planSize(plan)}`, token: "muted" },
	]);
	budget -= bytesOf(header);
	const nodes: UiNode[] = [header];
	if (plan.steps.length === 0) {
		nodes.push(textNode("empty", "No steps yet", "muted"));
		return { nodes, omitted: 0, described: 0 };
	}
	let shown = 0;
	let described = 0;
	const descriptionFor = (item: PlanItem): { description?: string } => {
		const description = describe ? descriptionOf(item) : undefined;
		if (description === undefined) return {};
		described += 1;
		return { description };
	};
	/** Open a steps node, spending the budget on all of it but its steps. */
	const openSteps = (key: string, heading: { title?: string; description?: string } = {}): StepsNode => {
		const node: StepsNode = { type: "progress", kind: "steps", key, ...heading, steps: [] };
		budget -= bytesOf(node);
		return node;
	};
	let run: StepsNode | undefined;
	const flush = (): void => {
		if (run && run.steps.length > 0) nodes.push(run);
		run = undefined;
	};
	/** Spend the budget on `step`, which stands for `leafCount` leaves; false when it is spent. */
	const fits = (step: Step, leafCount: number): boolean => {
		const bytes = bytesOf(step) + 1;
		if (bytes > budget) return false;
		budget -= bytes;
		shown += leafCount;
		return true;
	};
	for (const [index, outcome] of plan.steps.entries()) {
		if (outcome.substeps === undefined || !open(outcome)) {
			const presented = { ...outcomeStep(outcome, index), ...descriptionFor(outcome) };
			run ??= openSteps(`steps:${itemKey(outcome.id, index)}`);
			if (!fits(presented, outcome.substeps?.length ?? 1)) break;
			run.steps.push(presented);
			continue;
		}
		flush();
		const number = `${index + 1}`;
		const group = openSteps(`outcome:${itemKey(outcome.id, index)}`, {
			title: numbered(number, outcome.text),
			...descriptionFor(outcome),
		});
		for (const [subindex, substep] of outcome.substeps.entries()) {
			const presented = {
				...stepOf(itemKey(substep.id, subindex), numbered(`${number}.${subindex + 1}`, substep.text), substep),
				...descriptionFor(substep),
			};
			if (!fits(presented, 1)) break;
			group.steps.push(presented);
		}
		if (group.steps.length > 0) nodes.push(group);
		if (group.steps.length < outcome.substeps.length) break;
	}
	flush();
	const omitted = total - shown;
	if (omitted > 0) nodes.push(textNode("more", `… ${count(omitted, "more item")}`, "muted"));
	return { nodes, omitted, described };
}

/**
 * A plan's card: `summary` collapsed, and `head` with the plan's checklist
 * expanded. The checklist gets what CARD_MAX_BYTES leaves beside all the rest.
 */
function planCard(
	plan: PlanState,
	title: UiNodeStyledText,
	{ summary, head, open }: DonePresentation,
): ToolPresentation & MessagePresentation {
	const card = { title, ...(summary.length === 0 ? {} : { summary }), body: head };
	return { ...card, body: [...head, ...checklistNodes(plan, CARD_MAX_BYTES - bytesOf(card), open)] };
}

/** A plan's title and summary, as Markdown. */
function planTextNode(plan: PlanState): UiNode[] {
	const parts = [
		...(plan.title ? [`### ${oneLine(plan.title, PLAN_TITLE_MAX_CHARS)}`] : []),
		...(plan.summary ? [clip(plan.summary, PLAN_SUMMARY_MAX_CHARS)] : []),
	];
	return parts.length === 0 ? [] : [{ type: "markdown", key: "plan", markdown: parts.join("\n\n") }];
}

/** The id an item of a call's arguments names, as the tool trims it. */
function argId(value: unknown): string | undefined {
	return isRecord(value) && typeof value.id === "string" ? value.id.trim() || undefined : undefined;
}

/**
 * The items a draft update added: those whose argument names no id or one the
 * committed plan did not keep. The plan keeps the arguments' order, so they
 * pair by position; without that pairing nothing is counted as added. A new
 * substep is a row of its number and text, which name it without its
 * outcome's.
 */
function addedSteps(args: Args, plan: PlanState): Step[] {
	if (!Array.isArray(args.steps) || args.steps.length !== plan.steps.length) return [];
	const inputs: unknown[] = args.steps;
	const added: Step[] = [];
	for (const [index, outcome] of plan.steps.entries()) {
		const input = inputs[index];
		if (argId(input) !== outcome.id) {
			added.push(outcomeStep(outcome, index));
			continue;
		}
		const substeps = isRecord(input) ? input.substeps : undefined;
		if (outcome.substeps === undefined || !Array.isArray(substeps) || substeps.length !== outcome.substeps.length) {
			continue;
		}
		const subInputs: unknown[] = substeps;
		for (const [subindex, item] of outcome.substeps.entries()) {
			if (argId(subInputs[subindex]) === item.id) continue;
			const number = `${index + 1}.${subindex + 1}`;
			added.push(stepOf(itemKey(item.id, number), numbered(number, item.text), item));
		}
	}
	return added;
}

/** update_plan: the draft's size and what it added; a new draft, its title and outcomes. */
function presentDraft(args: Args, plan: PlanState): DonePresentation {
	const created = plan.revision === 1;
	const added = created ? [] : addedSteps(args, plan);
	const title = titleFor(
		"update_plan",
		[created ? "new draft" : undefined, planSize(plan), added.length > 0 ? `${added.length} new` : undefined]
			.filter((part): part is string => part !== undefined)
			.join(" · "),
	);
	const head = created && plan.title ? [textNode("plan-title", [{ text: oneLine(plan.title), bold: true }])] : [];
	const summary = created
		? [
				...head,
				...listNodes(
					"outcomes",
					plan.steps.map((outcome, index) => outcomeStep(outcome, index)),
					"outcome",
				),
			]
		: listNodes("added", added, "new item");
	return { title, summary, head: created ? head : summary };
}

/** submit_plan: the plan's status and size, and a synopsis of its summary. */
function presentSubmitted(plan: PlanState): DonePresentation {
	const status = textNode("status", [
		{ text: phaseLabel(plan.phase), bold: true, token: phaseToken(plan.phase) },
		{ text: ` · submitted for approval · ${planSize(plan)}`, token: "muted" },
	]);
	const synopsis = oneLine(plan.summary?.split(/\n\s*\n/, 1)[0] ?? "", SYNOPSIS_MAX_CHARS);
	const summary = [status, ...(synopsis ? [textNode("synopsis", synopsis)] : [])];
	return { summary, head: [status, ...planTextNode(plan)] };
}

/** The leaves a progress update moved, finished work first, as the committed plan holds them. */
function progressChanges(args: Args, plan: PlanState): NumberedLeaf[] {
	if (!Array.isArray(args.updates)) return [];
	const updates: unknown[] = args.updates;
	const leaves = numberedLeaves(plan);
	const changes: NumberedLeaf[] = [];
	for (const update of updates) {
		const id = argId(update);
		const leaf = id === undefined ? undefined : leaves.get(id);
		if (leaf && !changes.includes(leaf)) changes.push(leaf);
	}
	return changes.sort(
		(left, right) => STATUS_ORDER.indexOf(left.item.status) - STATUS_ORDER.indexOf(right.item.status),
	);
}

/** A moved item as a row of its own: its number and text, which name it without its outcome's. */
function changeStep(leaf: NumberedLeaf): Step {
	return stepOf(leaf.key, numbered(leaf.number, leaf.item.text), leaf.item);
}

/** The outcome `leaf` finished: it is a completed substep and every other substep of its outcome is complete. */
function completesOutcome(leaf: NumberedLeaf): boolean {
	return leaf.item !== leaf.outcome && leaf.item.status === "completed" && leaf.outcome.status === "completed";
}

/** Whether `leaf` is the first substep of its outcome to move: it started and the others are pending. */
function opensOutcome(leaf: NumberedLeaf): boolean {
	return (
		leaf.item.status === "in_progress" &&
		leaf.outcome.substeps?.every((item) => item === leaf.item || item.status === "pending") === true
	);
}

function milestoneNode(leaf: NumberedLeaf): UiNode {
	return textNode(`milestone:${leaf.outcomeKey}`, [
		{ text: `Outcome ${leaf.outcomeNumber} complete`, bold: true, token: "success" },
		{ text: ` · ${oneLine(leaf.outcome.text)}`, token: "muted" },
	]);
}

/**
 * One or two moved items in reading order, each a row of its own: a finished
 * item, its note, and the outcome it completed, then a started item under
 * the outcome it opens. An item's text fits its row (PLAN_ITEM_TEXT_MAX_CHARS),
 * and its note wraps below the row instead of being cut beside it; the notes
 * share NOTE_LINES_MAX_BYTES. An outcome both items finished is called out
 * once, after the second.
 */
function transitionNodes(changes: readonly NumberedLeaf[]): UiNode[] {
	const noteBytes = Math.floor(NOTE_LINES_MAX_BYTES / changes.filter((leaf) => leaf.item.note).length);
	const nodes: UiNode[] = [];
	for (const [index, leaf] of changes.entries()) {
		if (opensOutcome(leaf)) {
			nodes.push(
				textNode(`opened:${leaf.outcomeKey}`, [
					{ text: `Outcome ${leaf.outcomeNumber}`, bold: true },
					{ text: ` · ${oneLine(leaf.outcome.text)}`, token: "muted" },
				]),
			);
		}
		const { detail: _note, ...row } = changeStep(leaf);
		nodes.push({ type: "progress", kind: "steps", key: `change:${leaf.key}`, steps: [row] });
		if (leaf.item.note) {
			nodes.push(textNode(`note:${leaf.key}`, clipToBytes(leaf.item.note, NOTE_LINE_MAX_CHARS, noteBytes), "muted"));
		}
		const last = !changes.slice(index + 1).some((other) => other.outcome === leaf.outcome);
		if (completesOutcome(leaf) && last) nodes.push(milestoneNode(leaf));
	}
	return nodes;
}

/** More moved items than a transition has, as one bounded list, then the outcomes they completed. */
function batchNodes(changes: readonly NumberedLeaf[]): UiNode[] {
	const finished = changes.filter(
		(leaf, index) => completesOutcome(leaf) && changes.findIndex((other) => other.outcome === leaf.outcome) === index,
	);
	const nodes = [
		...listNodes("changes", changes.map(changeStep), "update"),
		...finished.slice(0, LIST_MAX_ITEMS).map(milestoneNode),
	];
	if (finished.length > LIST_MAX_ITEMS) {
		nodes.push(
			textNode("milestone-more", `… ${count(finished.length - LIST_MAX_ITEMS, "more outcome")} complete`, "muted"),
		);
	}
	return nodes;
}

/**
 * update_plan_progress: what moved, and the plan's progress after it. The
 * title gives the numbers: the item that moved, or the one finished and the
 * one started after it, then the plan's count. Below, each moved item is a
 * row with its note; an outcome its last substep completed is called out,
 * and so are the outcome a started item opens and the plan's completion.
 */
function presentProgress(args: Args, plan: PlanState): DonePresentation {
	const changes = progressChanges(args, plan);
	const { completed, total } = progressOf(plan);
	const title: StyledSpans = [{ text: TOOL_LABELS.update_plan_progress, bold: true }, SEPARATOR];
	const [first, second] = changes;
	if (first && changes.length === 1) {
		title.push(
			{ text: STATUS_VERBS[first.item.status], token: STATUS_TOKENS[first.item.status] },
			{ text: ` ${first.number}` },
		);
	} else if (
		first &&
		second &&
		changes.length === 2 &&
		first.item.status === "completed" &&
		second.item.status === "in_progress"
	) {
		title.push(
			{ text: first.number, token: STATUS_TOKENS.completed },
			{ text: " → ", token: "muted" },
			{ text: second.number, token: STATUS_TOKENS.in_progress },
		);
	} else if (changes.length > 1) {
		for (const status of STATUS_ORDER) {
			const moved = changes.filter((leaf) => leaf.item.status === status).length;
			if (moved === 0) continue;
			if (title.length > 2) title.push(SEPARATOR);
			title.push({ text: `${moved} ${STATUS_VERBS[status]}`, token: STATUS_TOKENS[status] });
		}
	} else {
		title.push({ text: progressDetail(args) ?? "updated", token: "muted" });
	}
	title.push(
		SEPARATOR,
		plan.phase === "completed"
			? { text: `COMPLETE ${completed}/${total}`, bold: true, token: "success" }
			: { text: `${completed}/${total}`, token: "muted" },
	);

	const summary = changes.length <= 2 ? transitionNodes(changes) : batchNodes(changes);
	const touched = new Set(changes.map((leaf) => leaf.outcome.id));
	return { title, summary, head: summary, open: (outcome) => touched.has(outcome.id) };
}

/** request_replan: the return to a draft and how far execution got, and the reason. */
function presentReplan(args: Args, plan: PlanState): DonePresentation {
	const { completed, total } = progressOf(plan);
	const reason = stringArg(args, "reason")?.trim();
	const summary = reason ? [textNode("reason", clipToBytes(reason, REASON_MAX_CHARS, REASON_MAX_BYTES))] : [];
	return {
		title: [
			{ text: TOOL_LABELS.request_replan, bold: true },
			SEPARATOR,
			{ text: "back to draft", token: "warning" },
			{ text: ` · ${completed}/${total} done`, token: "muted" },
		],
		summary,
		head: [...summary, ...planTextNode(plan)],
	};
}

function presentDone(name: PlanningToolName, args: Args, plan: PlanState): DonePresentation {
	switch (name) {
		case "update_plan":
			return presentDraft(args, plan);
		case "submit_plan":
			return presentSubmitted(plan);
		case "update_plan_progress":
			return presentProgress(args, plan);
		case "request_replan":
			return presentReplan(args, plan);
	}
}

/**
 * The host's plan execution message: the approved plan it starts executing,
 * as its details hold it. Collapsed, the approval and the plan's size;
 * expanded, the plan's text and checklist. Its text is the model's
 * instructions and checkpoint, so a message without a plan in its details
 * shows only that text's first line.
 */
export const presentPlanExecution: MessagePresenter = (message) => {
	const plan = planningOf(message.details)?.plan;
	const title: StyledSpans = [{ text: "execute plan", bold: true }];
	if (!plan) {
		const text =
			typeof message.content === "string"
				? message.content
				: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
		return {
			title,
			body: [textNode("text", oneLine(text.split("\n", 1)[0] ?? "") || "Executing the approved plan")],
		};
	}
	if (plan.title) title.push({ text: ` · ${oneLine(plan.title)}`, token: "muted" });
	const status = textNode("status", [
		{ text: "APPROVED", bold: true, token: "success" },
		{
			text: ` · ${plan.execution?.strategy === "new_session" ? "executing in a new session" : "executing"} · ${planSize(plan)}`,
			token: "muted",
		},
	]);
	return planCard(plan, title, { summary: [status], head: [status, ...planTextNode(plan)] });
};

/** The presenter of planning tool `name`. */
export function presentPlanning(name: PlanningToolName): ToolPresenter {
	return (input: ToolPresentInput): ToolPresentation => {
		const pendingTitle = titleFor(name, callDetail(name, input.args));
		if (input.state !== "done") return { title: pendingTitle };
		if (isFailed(input)) {
			const error = clip(resultText(input.result), ERROR_MAX_CHARS) || "Planning tool failed";
			return { title: pendingTitle, summary: [textNode("error", error, "error")] };
		}
		const plan = planningOf(input.result?.details)?.plan;
		if (!plan) return { title: pendingTitle, summary: [textNode("status", "No active plan", "muted")] };
		const done = presentDone(name, input.args, plan);
		return planCard(plan, done.title ?? pendingTitle, done);
	};
}
