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
import { type ProviderMode, providerMode } from "../planning.ts";
import { endedGoal } from "../tools/goal.ts";
import type { SessionToolRuntime } from "./tool-runtime.ts";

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
	let mode: ProviderMode = "build";
	let cursor = 0;
	let completing: boolean | undefined = false;
	let presentCallId: string | undefined;
	for (const [index, id] of state.branch.entries()) {
		const entry = state.tree.byId.get(id);
		if (!entry || !isCoreLogEntry(entry)) continue;
		if (
			(entry.type === "custom_message" && entry.startsRun) ||
			(entry.type === "message" && (entry.startsRun || entry.payload.message.role === "user"))
		) {
			completing = false;
			presentCallId = undefined;
		}
		if (entry.type === "planning_state_change") {
			const { planning } = entry.payload;
			completing = mode === "approved" && planning.plan?.phase === "completed";
			mode = providerMode(planning);
		} else if (entry.type === "message") {
			const message = entry.payload.message;
			if (message.role === "toolResult") {
				if (presentCallId !== undefined) {
					// A hook can rename the result. Match by call id and decline ambiguous replacements.
					const { details } = message;
					completing =
						message.toolCallId === presentCallId &&
						details &&
						typeof details === "object" &&
						"finalResponse" in details &&
						typeof details.finalResponse === "boolean"
							? details.finalResponse
							: undefined;
					presentCallId = undefined;
				} else if (endedGoal(message)) {
					// A goal the host ended has the same planning entry, but no closing report.
					completing = true;
				}
			}
			if (
				message.role !== "assistant" ||
				id === dropEntryId ||
				message.stopReason === "aborted" ||
				message.stopReason === "error"
			)
				continue;
			if (index >= keptFrom) {
				while (cursor < messages.length && messages[cursor]?.role !== "assistant") cursor++;
				// A retry has its own authority even without another tool result. Conversely,
				// an SDK tool's details alone cannot establish a final-response request.
				const final = message.diagnostics?.some((d) => d.type === "runtime_final_response");
				if (completing === undefined || (completing && !final) || !isDeepStrictEqual(messages[cursor], message))
					return undefined;
				record(cursor++, final ? "final" : mode);
			}
			// A batched present is refused and cannot override a sibling's closing report.
			const calls = message.content.filter((block) => block.type === "toolCall");
			presentCallId = calls.length === 1 && calls[0]?.name === "present" ? calls[0].id : undefined;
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
