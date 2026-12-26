/**
 * Shared utilities for compaction and branch summarization.
 */

import type { Message } from "@hansjm10/volt-ai";
import type { SessionEntry } from "../session-manager.ts";

// ============================================================================
// File Operation Tracking
// ============================================================================

export interface FileOperations {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
}

export function createFileOps(): FileOperations {
	return {
		read: new Set(),
		written: new Set(),
		edited: new Set(),
	};
}

/**
 * The path a `read`, `write`, or `edit` call names in `args`: the arguments of the call, or a record of the call
 * that keeps its `path`. Undefined for any other tool, and without a path.
 */
export function fileCallPath(toolName: string, args: unknown): string | undefined {
	if (toolName !== "read" && toolName !== "write" && toolName !== "edit") return undefined;
	return isRecord(args) && typeof args.path === "string" && args.path !== "" ? args.path : undefined;
}

/**
 * The paths of the `read`, `write`, and `edit` calls a `run_code` script made, from the call records in its result's
 * `details` (section 5.16 of docs/code-mode-design.md), whatever each call's status: a call that failed or was still
 * running when the script ended may have touched its file, as a direct call that failed may have. A call whose tool
 * never started has no path in its record.
 */
function addRunCodeFileOps(details: unknown, fileOps: FileOperations): void {
	if (!isRecord(details) || !Array.isArray(details.calls)) return;
	for (const call of details.calls) {
		if (!isRecord(call) || typeof call.tool !== "string") continue;
		addFileOp(fileOps, call.tool, fileCallPath(call.tool, call));
	}
}

/**
 * Whether a result only stands in for one that was never stored: closing a session stores a failed result for each
 * call without one. The call may have run, unless its tool is known not to have started.
 */
function standsInForResult(details: unknown): boolean {
	const execution = isRecord(details) ? details.execution : undefined;
	return isRecord(execution) && execution.synthetic === true && execution.state !== "not_started";
}

function addFileOp(fileOps: FileOperations, toolName: string, path: string | undefined): void {
	if (path === undefined) return;
	switch (toolName) {
		case "read":
			fileOps.read.add(path);
			break;
		case "write":
			fileOps.written.add(path);
			break;
		case "edit":
			fileOps.edited.add(path);
			break;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The file operations `entries` record: the files their `read`, `write`, and
 * `edit` calls touched, including those a `run_code` script made, and the files
 * each branch summary records of the branch it left behind. A compaction
 * records none: the history it summarized precedes it on the same branch, so
 * a scan of the whole branch counts that history.
 *
 * A call's result records the path it ran with, which a `tool_call` hook may
 * have changed, so that path counts and not the one the model gave. A result
 * without a path counts with the call's own path when it succeeded, as results
 * stored before they recorded one do, and not at all when it failed: the call
 * was blocked, or rejected before it ran. A call without a result may have
 * touched its file, and counts with its own path.
 */
export function collectFileOps(entries: Iterable<SessionEntry>): FileOperations {
	const fileOps = createFileOps();
	/** The path of each call that has no result yet, by call id. */
	const open = new Map<string, { toolName: string; path: string | undefined }>();
	const countOpen = (id: string): void => {
		const call = open.get(id);
		if (call) addFileOp(fileOps, call.toolName, call.path);
	};
	for (const entry of entries) {
		if (entry.type === "branch_summary") {
			for (const path of entry.readFiles) fileOps.read.add(path);
			for (const path of entry.modifiedFiles) fileOps.edited.add(path);
			continue;
		}
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				// The id is used again, so the earlier call gets no result anymore.
				countOpen(block.id);
				open.set(block.id, { toolName: block.name, path: fileCallPath(block.name, block.arguments) });
			}
		} else if (message.role === "toolResult") {
			if (standsInForResult(message.details)) continue;
			if (message.toolName === "run_code") addRunCodeFileOps(message.details, fileOps);
			const ranPath = fileCallPath(message.toolName, message.details);
			if (ranPath !== undefined) addFileOp(fileOps, message.toolName, ranPath);
			else if (!message.isError) countOpen(message.toolCallId);
			open.delete(message.toolCallId);
		}
	}
	for (const id of open.keys()) countOpen(id);
	return fileOps;
}

/**
 * Compute final file lists from file operations.
 * Returns readFiles (files only read, not modified) and modifiedFiles.
 */
export function computeFileLists(fileOps: FileOperations): { readFiles: string[]; modifiedFiles: string[] } {
	const modified = new Set([...fileOps.edited, ...fileOps.written]);
	const readOnly = [...fileOps.read].filter((f) => !modified.has(f)).sort();
	const modifiedFiles = [...modified].sort();
	return { readFiles: readOnly, modifiedFiles };
}

/**
 * Format file operations as XML tags for summary.
 */
export function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
	const sections: string[] = [];
	if (readFiles.length > 0) {
		sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
	}
	if (modifiedFiles.length > 0) {
		sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
	}
	if (sections.length === 0) return "";
	return `\n\n${sections.join("\n\n")}`;
}

// ============================================================================
// Message Serialization
// ============================================================================

/** Maximum characters for a tool result in serialized summaries. */
const TOOL_RESULT_MAX_CHARS = 2000;

/**
 * Aggregate character budget for a serialized conversation (~50k tokens).
 *
 * Per-part truncation alone does not bound the request: a long session can
 * accumulate thousands of parts. The aggregate cap keeps the summarization
 * request within a conservative budget for any compaction model.
 */
export const CONVERSATION_MAX_CHARS = 200_000;

/** Conservative upper bound for code, JSON, identifiers, and multilingual text. */
const SERIALIZED_CHARS_PER_TOKEN = 1;
/** Request framing, provider-added tokens, and token-estimation safety margin. */
const SUMMARIZATION_OVERHEAD_TOKENS = 1024;

/** Clamp requested output so mandatory prompt text still fits the model context. */
export function getSummarizationOutputTokenBudget(
	contextWindow: number,
	requestedOutputTokens: number,
	fixedPromptChars = 0,
): number {
	const requested = Number.isFinite(requestedOutputTokens) ? Math.max(0, Math.floor(requestedOutputTokens)) : 0;
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
		return requested;
	}
	const available = Math.floor(contextWindow) - SUMMARIZATION_OVERHEAD_TOKENS - Math.max(0, fixedPromptChars);
	return Math.min(requested, Math.max(0, available));
}

/**
 * Derive a conversation serialization budget from the selected model.
 * Unknown context windows retain the aggregate safety cap.
 */
export function getConversationCharBudget(
	contextWindow: number,
	maxOutputTokens: number,
	fixedPromptChars = 0,
): number {
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
		return CONVERSATION_MAX_CHARS;
	}
	const outputTokens = Number.isFinite(maxOutputTokens) ? Math.max(0, maxOutputTokens) : 0;
	const inputTokens = Math.max(
		0,
		Math.floor(contextWindow) - Math.floor(outputTokens) - SUMMARIZATION_OVERHEAD_TOKENS,
	);
	const availableChars = inputTokens * SERIALIZED_CHARS_PER_TOKEN - Math.max(0, fixedPromptChars);
	return Math.min(CONVERSATION_MAX_CHARS, Math.max(0, Math.floor(availableChars)));
}

/** Budget share reserved for the opening of the conversation (the original goal). */
const CONVERSATION_HEAD_BUDGET_RATIO = 0.25;

/**
 * Truncate text to a maximum character length for summarization.
 * Keeps the beginning and appends a truncation marker when the budget permits.
 */
function truncateForSummary(text: string, maxChars: number): string {
	const budget = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : text.length;
	if (text.length <= budget) return text;

	let keptChars = budget;
	while (keptChars >= 0) {
		const truncatedChars = text.length - keptChars;
		const marker = `\n\n[... ${truncatedChars} more characters truncated]`;
		if (marker.length > budget) {
			return text.slice(0, budget);
		}
		const nextKeptChars = Math.min(keptChars, budget - marker.length);
		if (nextKeptChars === keptChars) {
			return `${text.slice(0, keptChars)}${marker}`;
		}
		keptChars = nextKeptChars;
	}

	return "";
}

/**
 * Serialize LLM messages to text for summarization.
 * This prevents the model from treating it as a conversation to continue.
 * Call convertToLlm() first to handle custom message types.
 *
 * Tool results are truncated per part, and the joined output is capped by an
 * aggregate budget that keeps the opening of the conversation plus the most
 * recent parts. Full content is not needed for summarization.
 */
export function serializeConversation(messages: Message[], options?: { maxChars?: number }): string {
	const parts: string[] = [];

	for (const msg of messages) {
		if (msg.role === "user") {
			const content =
				typeof msg.content === "string"
					? msg.content
					: msg.content
							.filter((c): c is { type: "text"; text: string } => c.type === "text")
							.map((c) => c.text)
							.join("");
			if (content) parts.push(`[User]: ${content}`);
		} else if (msg.role === "assistant") {
			const textParts: string[] = [];
			const thinkingParts: string[] = [];
			const toolCalls: string[] = [];

			for (const block of msg.content) {
				if (block.type === "text") {
					textParts.push(block.text);
				} else if (block.type === "thinking") {
					thinkingParts.push(block.thinking);
				} else if (block.type === "toolCall") {
					const args = block.arguments as Record<string, unknown>;
					const argsStr = Object.entries(args)
						.map(([k, v]) => `${k}=${JSON.stringify(v)}`)
						.join(", ");
					toolCalls.push(`${block.name}(${argsStr})`);
				}
			}

			if (thinkingParts.length > 0) {
				parts.push(`[Assistant thinking]: ${thinkingParts.join("\n")}`);
			}
			if (textParts.length > 0) {
				parts.push(`[Assistant]: ${textParts.join("\n")}`);
			}
			if (toolCalls.length > 0) {
				parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);
			}
		} else if (msg.role === "toolResult") {
			const content = msg.content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("");
			if (content) {
				parts.push(`[Tool result]: ${truncateForSummary(content, TOOL_RESULT_MAX_CHARS)}`);
			}
		}
	}

	return joinPartsWithinBudget(parts, options?.maxChars ?? CONVERSATION_MAX_CHARS);
}

/**
 * Join serialized conversation parts under an aggregate character budget.
 *
 * When over budget, keeps the opening part (which usually states the user's
 * goal) and a contiguous run of the newest parts, replacing the omitted middle
 * with a marker. Contiguity is preserved so the summary model never sees a
 * misleading, cherry-picked narrative.
 */
function joinPartsWithinBudget(parts: string[], maxChars: number): string {
	const budget = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : Number.MAX_SAFE_INTEGER;
	const full = parts.join("\n\n");
	if (full.length <= budget) {
		return full;
	}
	if (parts.length === 0 || budget === 0) {
		return "";
	}
	if (parts.length === 1) {
		return truncateForSummary(parts[0], budget);
	}

	const head = truncateForSummary(parts[0], Math.max(1, Math.floor(budget * CONVERSATION_HEAD_BUDGET_RATIO)));
	const tail: string[] = [];
	let omittedCount = parts.length - 1;
	let marker = createConversationOmissionMarker(omittedCount, head, tail, budget);
	if (marker === undefined) {
		return truncateForSummary(parts[0], budget);
	}

	for (let i = parts.length - 1; i >= 1; i--) {
		const candidateTail = [parts[i], ...tail];
		const candidateOmittedCount = i - 1;
		const candidateMarker = createConversationOmissionMarker(candidateOmittedCount, head, candidateTail, budget);
		if (candidateMarker === undefined) {
			if (tail.length === 0) {
				// The newest part is more important than retaining it intact. Reserve
				// at least one character for it, then truncate it into the remaining
				// tail budget instead of returning only the head and omission marker.
				const fittedMarker = createConversationOmissionMarker(candidateOmittedCount, head, [""], budget - 1);
				if (fittedMarker !== undefined) {
					const prefix = [head, ...(candidateOmittedCount === 0 ? [] : [fittedMarker]), ""].join("\n\n");
					const fittedPart = truncateForSummary(parts[i], budget - prefix.length);
					if (fittedPart.length > 0) {
						tail.unshift(fittedPart);
						omittedCount = candidateOmittedCount;
						marker = fittedMarker;
					}
				}
			}
			break;
		}
		tail.unshift(parts[i]);
		omittedCount = candidateOmittedCount;
		marker = candidateMarker;
	}

	return [head, ...(omittedCount === 0 ? [] : [marker]), ...tail].join("\n\n");
}

function createConversationOmissionMarker(
	omittedCount: number,
	head: string,
	tail: string[],
	budget: number,
): string | undefined {
	if (omittedCount === 0) {
		return [head, ...tail].join("\n\n").length <= budget ? "" : undefined;
	}

	const fullMarker = `[... ${omittedCount} earlier conversation ${omittedCount === 1 ? "part" : "parts"} omitted to fit the summarization budget ...]`;
	const compactMarker = `[... ${omittedCount} earlier ${omittedCount === 1 ? "part" : "parts"} omitted ...]`;
	for (const marker of [fullMarker, compactMarker]) {
		if ([head, marker, ...tail].join("\n\n").length <= budget) {
			return marker;
		}
	}
	return undefined;
}

// ============================================================================
// Summarization System Prompt
// ============================================================================

export const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;
