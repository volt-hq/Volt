import { isDeepStrictEqual } from "node:util";
import {
	type ConversationPolicy,
	type ConversationState,
	FINAL_RESPONSE_POLICY,
	isCoreLogEntry,
} from "@hansjm10/volt-agent-core";
import {
	type Context,
	type ContextMessage,
	estimateToolDefinitionTokens,
	type ProviderPrefix,
} from "@hansjm10/volt-ai";
import { estimateMessagesTokens } from "../compaction/index.ts";
import { goalActive } from "../goal.ts";
import type { ProviderMode, SessionToolRuntime } from "./tool-runtime.ts";

type Mode = ProviderMode | "final";
interface Boundary {
	before: number;
	mode: Mode;
}

/**
 * A retained assistant anchors the policy of the request it answered. A tool
 * can commit a mode change before its result, so replay changes just before
 * the NEXT assistant, after all results and steering. Never inspect user text.
 */
export function policyTimeline(
	state: ConversationState,
	messages: readonly ContextMessage[],
	finalResponse: boolean,
	dropEntryId?: string,
): Boundary[] | undefined {
	let keptFrom = 0;
	for (let i = state.branch.length - 1; i >= 0; i--) {
		const entry = state.tree.byId.get(state.branch[i]!);
		if (entry && isCoreLogEntry(entry) && entry.type === "compaction") {
			keptFrom = state.branch.indexOf(entry.payload.firstKeptEntryId);
			if (keptFrom < 0) return undefined;
			break;
		}
	}
	const boundaries: Boundary[] = [];
	const record = (before: number, mode: Mode) => {
		if (boundaries.at(-1)?.mode !== mode) boundaries.push({ before, mode });
	};
	let mode: Mode = "build";
	let cursor = 0;
	let completing = false;
	for (const [index, id] of state.branch.entries()) {
		const entry = state.tree.byId.get(id);
		if (!entry || !isCoreLogEntry(entry)) continue;
		if (entry.type === "planning_state_change") {
			const { mode: selected, plan, goal } = entry.payload.planning;
			completing =
				(mode === "approved" && plan?.phase === "completed") ||
				(mode === "goal" && (goal?.status === "complete" || goal?.status === "incomplete"));
			mode =
				selected === "plan"
					? "plan"
					: plan?.phase === "active"
						? "approved"
						: goalActive(entry.payload.planning)
							? "goal"
							: "build";
		} else if (entry.type === "message") {
			const message = entry.payload.message;
			if (message.role === "user") completing = false;
			if (
				message.role !== "assistant" ||
				id === dropEntryId ||
				message.stopReason === "aborted" ||
				message.stopReason === "error"
			)
				continue;
			if (index >= keptFrom) {
				while (cursor < messages.length && messages[cursor]?.role !== "assistant") cursor++;
				if (!isDeepStrictEqual(messages[cursor], message)) return undefined;
				record(cursor++, completing ? "final" : mode);
			}
			completing = false;
		}
	}
	for (; cursor < messages.length; cursor++) if (messages[cursor]?.role === "assistant") return undefined;
	// Historical completion never grants or restricts the current request.
	record(messages.length, finalResponse ? "final" : mode);
	return boundaries;
}

/** Compare fixed costs from scratch. Observed provider usage already includes the wire shape. */
export function prefixTokens(prefix: ProviderPrefix): number {
	return (
		estimateToolDefinitionTokens(prefix.tools) +
		Math.ceil((prefix.systemPrompt.length + JSON.stringify(prefix.controls).length) / 4)
	);
}

export function prefixOverhead(
	context: Pick<Context, "tools" | "systemPrompt">,
	prefix: ProviderPrefix | undefined,
): number {
	if (!prefix) return 0;
	return Math.max(
		0,
		prefixTokens(prefix) -
			estimateToolDefinitionTokens(context.tools) -
			Math.ceil((context.systemPrompt?.length ?? 0) / 4),
	);
}

export function projectProviderPrefix(
	runtime: SessionToolRuntime,
	{ model, state, context, authority, dropEntryId }: Parameters<NonNullable<ConversationPolicy["providerPrefix"]>>[0],
	forCompaction = false,
): ProviderPrefix | undefined {
	if (!model.promptCache || !["openai-responses", "openai-codex-responses", "anthropic-messages"].includes(model.api))
		return undefined;
	const reserve = runtime.prefixReserve();
	if (reserve === undefined || !Number.isFinite(model.contextWindow)) return undefined;
	const final = authority === "final_response";
	const expected = runtime.composeSystemPrompt(runtime.baseSystemPrompt);
	if (context.systemPrompt !== (final ? `${expected}\n\n${FINAL_RESPONSE_POLICY}` : expected)) return undefined;
	const catalog = runtime.providerCatalog();
	if (!catalog) return undefined;
	if (
		runtime.baseSystemPromptOptions.skills?.length &&
		catalog.selections.build.includes("read") !== catalog.selections.plan.includes("read")
	)
		return undefined;
	const timeline = policyTimeline(state, context.messages, final, dropEntryId);
	if (!timeline) return undefined;
	const controls = timeline.map(({ before, mode }) => {
		if (mode === "final") return { before, active: [], instructions: FINAL_RESPONSE_POLICY };
		const active = catalog.selections[mode];
		return { before, active, instructions: runtime.providerInstructions(mode, active) };
	});
	if (
		!isDeepStrictEqual(
			controls.at(-1)?.active,
			(context.tools ?? []).map((t) => t.name),
		)
	)
		return undefined;
	const prefix = { systemPrompt: runtime.providerBase(), tools: catalog.tools, controls };
	if (
		!forCompaction &&
		prefixTokens(prefix) + estimateMessagesTokens(context.messages) + reserve > model.contextWindow
	)
		return undefined;
	return prefix;
}
