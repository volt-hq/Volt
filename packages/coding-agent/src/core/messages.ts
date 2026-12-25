/**
 * Custom message types and transformers for the coding agent.
 *
 * Extends the base AgentMessage type with coding-agent specific message types,
 * and provides a transformer to convert them to LLM-compatible messages.
 */

import type { AgentMessage } from "@hansjm10/volt-agent-core";
import type {
	ContextMessage,
	DeepReadonly,
	ImageContent,
	JsonCompatibleInput,
	JsonValue,
	Message,
	ModelThinkingLevel,
	TextContent,
	TSchema,
	UserMessage,
} from "@hansjm10/volt-ai";

export const COMPACTION_SUMMARY_PREFIX = `The conversation history before this point was compacted into the following summary:

<summary>
`;

export const COMPACTION_SUMMARY_SUFFIX = `
</summary>`;

export const BRANCH_SUMMARY_PREFIX = `The following is a summary of a branch that this conversation came back from:

<summary>
`;

export const BRANCH_SUMMARY_SUFFIX = `</summary>`;

/**
 * Message type for bash executions via the ! command.
 */
export interface BashExecutionMessage {
	role: "bashExecution";
	command: string;
	output: string;
	exitCode?: number;
	cancelled: boolean;
	truncated: boolean;
	fullOutputPath?: string;
	timestamp: number;
	/** How long the command ran, in milliseconds, when the host ran it. */
	durationMs?: number;
	/** If true, this message is excluded from LLM context (!! prefix) */
	excludeFromContext?: boolean;
}

/**
 * Message type for extension-injected messages via sendMessage().
 * These are custom messages that extensions can inject into the conversation.
 */
export interface CustomMessage<T = JsonValue> {
	role: "custom";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	/** Must contain only lossless JSON data. */
	details?: T;
	timestamp: number;
}

/** Input accepted by public custom-message APIs. Runtime validation is authoritative. */
export interface CustomMessageInput<T> {
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: JsonCompatibleInput<T>;
}

export interface BranchSummaryMessage {
	role: "branchSummary";
	summary: string;
	fromId: string;
	timestamp: number;
}

export interface CompactionSummaryMessage {
	role: "compactionSummary";
	summary: string;
	tokensBefore: number;
	timestamp: number;
}

/**
 * A user message submitted by a client, carrying the client's input identity through the runtime.
 * The identity is not part of the model message: its session entry stores it beside the message,
 * and `convertToLlm` drops it.
 */
export interface ClientUserMessage extends UserMessage {
	clientMessageId: string;
}

// Extend CustomAgentMessages via declaration merging
declare module "@hansjm10/volt-agent-core" {
	interface CustomAgentMessages {
		clientUser: ClientUserMessage;
		bashExecution: BashExecutionMessage;
		custom: CustomMessage;
		branchSummary: BranchSummaryMessage;
		compactionSummary: CompactionSummaryMessage;
	}
}

/** The client input identity of a runtime message, when a client submitted it. */
export function getClientMessageId(message: DeepReadonly<AgentMessage>): string | undefined {
	return message.role === "user" && "clientMessageId" in message ? message.clientMessageId : undefined;
}

/** The model message of a client-submitted user message, without its client input identity. */
export function withoutClientMessageId(message: ClientUserMessage): UserMessage {
	const { clientMessageId: _clientMessageId, ...userMessage } = message;
	return userMessage;
}

/**
 * Convert a BashExecutionMessage to user message text for LLM context.
 */
export function bashExecutionToText(msg: BashExecutionMessage): string {
	let text = `Ran \`${msg.command}\`\n`;
	if (msg.output) {
		text += `\`\`\`\n${msg.output}\n\`\`\``;
	} else {
		text += "(no output)";
	}
	if (msg.cancelled) {
		text += "\n\n(command cancelled)";
	} else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
		text += `\n\nCommand exited with code ${msg.exitCode}`;
	}
	if (msg.truncated && msg.fullOutputPath) {
		text += `\n\n[Output truncated. Full output: ${msg.fullOutputPath}]`;
	}
	return text;
}

export function createBranchSummaryMessage(summary: string, fromId: string, timestamp: string): BranchSummaryMessage {
	return {
		role: "branchSummary",
		summary,
		fromId,
		timestamp: new Date(timestamp).getTime(),
	};
}

export function createCompactionSummaryMessage(
	summary: string,
	tokensBefore: number,
	timestamp: string,
): CompactionSummaryMessage {
	return {
		role: "compactionSummary",
		summary: summary,
		tokensBefore,
		timestamp: new Date(timestamp).getTime(),
	};
}

/** Convert CustomMessageEntry to AgentMessage format */
export function createCustomMessage(
	customType: string,
	content: string | (TextContent | ImageContent)[],
	display: boolean,
	details: JsonValue | undefined,
	timestamp: string,
): CustomMessage {
	return {
		role: "custom",
		customType,
		content,
		display,
		...(details === undefined ? {} : { details }),
		timestamp: new Date(timestamp).getTime(),
	};
}

export function extractVisibleTextContent(content: unknown, textPartSeparator = "\n"): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.filter(
			(part): part is TextContent =>
				typeof part === "object" &&
				part !== null &&
				(part as { type?: unknown }).type === "text" &&
				typeof (part as { text?: unknown }).text === "string",
		)
		.map((part) => part.text)
		.join(textPartSeparator);
}

/**
 * Transform AgentMessages (including custom types) to LLM-compatible Messages.
 *
 * This is used by:
 * - Agent's transormToLlm option (for prompt calls and queued messages)
 * - Compaction's generateSummary (for summarization)
 * - Custom extensions and tools
 */
export function convertToLlm(messages: (AgentMessage & { thinkingLevel?: ModelThinkingLevel })[]): ContextMessage[] {
	return messages
		.map((m): ContextMessage | undefined => {
			const thinking = m.thinkingLevel === undefined ? {} : { thinkingLevel: m.thinkingLevel };
			switch (m.role) {
				case "bashExecution":
					// Skip messages excluded from context (!! prefix)
					if (m.excludeFromContext) {
						return undefined;
					}
					return {
						role: "user",
						content: [{ type: "text", text: bashExecutionToText(m) }],
						timestamp: m.timestamp,
						...thinking,
					};
				case "custom": {
					const content = typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : m.content;
					return {
						role: "user",
						content,
						timestamp: m.timestamp,
						...thinking,
					};
				}
				case "branchSummary":
					return {
						role: "user",
						content: [{ type: "text" as const, text: BRANCH_SUMMARY_PREFIX + m.summary + BRANCH_SUMMARY_SUFFIX }],
						timestamp: m.timestamp,
						...thinking,
					};
				case "compactionSummary":
					return {
						role: "user",
						content: [
							{ type: "text" as const, text: COMPACTION_SUMMARY_PREFIX + m.summary + COMPACTION_SUMMARY_SUFFIX },
						],
						timestamp: m.timestamp,
						...thinking,
					};
				case "user":
					return "clientMessageId" in m ? withoutClientMessageId(m) : m;
				case "assistant":
				case "toolResult":
					return m;
				default:
					// biome-ignore lint/correctness/noSwitchDeclarations: fine
					const _exhaustiveCheck: never = m;
					return undefined;
			}
		})
		.filter((m) => m !== undefined);
}

/**
 * Put the arguments of each tool call in the order its tool's schema declares them, with undeclared ones last.
 * The session store sorts them by name, and a model copies the order of its earlier calls over the schema's.
 * The messages are the log's own, so a call out of order is copied and never changed.
 */
export function orderToolCallArguments(
	messages: readonly Message[],
	parametersOf: (toolName: string) => TSchema | undefined,
): Message[] {
	return messages.map((message) => {
		if (message.role !== "assistant") return message;
		let reordered = false;
		const content = message.content.map((block) => {
			if (block.type !== "toolCall") return block;
			const schema = parametersOf(block.name) as { properties?: Record<string, unknown> } | undefined;
			const declared = Object.keys(schema?.properties ?? {});
			const written = Object.keys(block.arguments);
			const ordered = [...new Set([...declared.filter((name) => Object.hasOwn(block.arguments, name)), ...written])];
			if (ordered.every((name, index) => name === written[index])) return block;
			reordered = true;
			return { ...block, arguments: Object.fromEntries(ordered.map((name) => [name, block.arguments[name]])) };
		});
		return reordered ? { ...message, content } : message;
	});
}
