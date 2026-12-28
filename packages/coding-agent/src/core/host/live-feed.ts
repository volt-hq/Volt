/**
 * What feeds a conversation's live state from its session (RFC §6.1): the
 * run phase, work directory, Git and prompt-cache status, token use, the intents whose
 * availability follows the conversation, the streaming assistant message,
 * running tools, and the MCP server calls they make. Each value is set when
 * it changes; streaming items are published as the session emits them and
 * leave the live state when the entry that commits them is applied (an MCP
 * call, which no entry commits, when it ends). A running call carries its
 * presentation, which changes at most every 100 ms as patches of the one the
 * live state holds (presentation-state.ts); a call whose arguments still
 * stream is presented as they stand, as often. A call's start and end carry
 * the host's time, so clients time it by the host's clock. A streamed piece
 * that ends in the first half of a surrogate pair keeps that half back for the
 * block's next piece, so every client receives an emoji split between two
 * pieces whole; a block's end carries its whole text.
 *
 * The feed also raises the host's own notices (source `host`): a compaction
 * cancelled or failed, retries that gave up, prompt-cache reads that stay flat
 * while the context grows (`prompt_cache_flatline`, once per streak), and an
 * Anthropic subscription login on a model the conversation changed to or starts
 * a run on (once per conversation). A `models.json` error names the agent
 * directory, so only the local-only `resources` query reports it.
 */

import { type AssistantMessageEvent, type DeepReadonly, modelsAreEqual } from "@hansjm10/volt-ai";
import { HOST_NOTICE_SOURCE, type LiveItem, type LiveToolPartial, type LiveValue } from "@hansjm10/volt-protocol";
import type { AgentSession, AgentSessionEvent } from "../agent-session.ts";
import { liveIntentAvailability } from "../protocol/intents/state.ts";
import { isTerminalClientInputState } from "../session-entry-codec.ts";
import type { CommittedSessionEntry } from "../session-manager.ts";
import { ArgumentPresentations, ToolPresentationState } from "../ui/presentation-state.ts";
import { ANTHROPIC_SUBSCRIPTION_AUTH_WARNING, usesAnthropicSubscription } from "./host-notices.ts";

type SlimAssistantEvent = Extract<LiveItem, { type: "assistant_delta" }>["event"];

/**
 * Entry types whose commit changes what depends on the conversation's model
 * and branch. Listeners see an entry before the conversation takes it over, so
 * at a `model_change` the session still names the model it leaves: the new one
 * can be read at the `thinking_level_change` that follows every model change.
 * A branch move commits a host-only `leaf` entry, which entry listeners never
 * see: the activity change that ends its navigation, and the generation change
 * once the session restored the branch's tools, stand for it.
 */
const BRANCH_STATE_ENTRY_TYPES: ReadonlySet<string> = new Set([
	"thinking_level_change",
	"fast_mode_change",
	"planning_state_change",
]);

export interface LiveFeed {
	/** Stop feeding; the live state closes with the session. */
	close(): void;
}

const NOOP_FEED: LiveFeed = { close() {} };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The incremental part of an assistant stream event, without its message snapshot. */
export function slimAssistantEvent(event: DeepReadonly<AssistantMessageEvent>): SlimAssistantEvent | undefined {
	switch (event.type) {
		case "text_start":
			return { type: "text_start", contentIndex: event.contentIndex };
		case "text_delta":
			return { type: "text_delta", contentIndex: event.contentIndex, delta: event.delta };
		case "text_end":
			return { type: "text_end", contentIndex: event.contentIndex, content: event.content };
		case "thinking_start":
			return {
				type: "thinking_start",
				contentIndex: event.contentIndex,
				...(event.redacted === undefined ? {} : { redacted: event.redacted }),
			};
		case "thinking_delta":
			return { type: "thinking_delta", contentIndex: event.contentIndex, delta: event.delta };
		case "thinking_end":
			return {
				type: "thinking_end",
				contentIndex: event.contentIndex,
				content: event.content,
				...(event.redacted === undefined ? {} : { redacted: event.redacted }),
			};
		case "toolcall_start":
			return { type: "toolcall_start", contentIndex: event.contentIndex, id: event.id, name: event.name };
		case "toolcall_delta":
			return {
				type: "toolcall_delta",
				contentIndex: event.contentIndex,
				argsTextDelta: event.argsTextDelta,
				...(event.id === undefined ? {} : { id: event.id }),
				...(event.name === undefined ? {} : { name: event.name }),
			};
		case "toolcall_end":
			return { type: "toolcall_end", contentIndex: event.contentIndex, toolCall: event.toolCall };
		default:
			return undefined;
	}
}

/**
 * The live tool ID of a nested MCP call without its own row (for example, inside run_code).
 */
function mcpCallId(callId: string): string {
	return `mcp_call:${callId}`;
}

/** A tool's result as its presenter sees it: its content blocks and details. */
interface ToolResultView {
	readonly content: LiveToolPartial["content"];
	readonly details?: unknown;
}

/**
 * A tool's partial or final result as its presenter sees it. The live lane
 * carries only its content: how the call looks is its presentation.
 */
function toolResult(value: unknown): ToolResultView | undefined {
	if (!isRecord(value) || !Array.isArray(value.content)) return undefined;
	const content = value.content.filter(
		(block): block is LiveToolPartial["content"][number] =>
			isRecord(block) && (block.type === "text" || block.type === "image"),
	);
	return { content, ...(value.details === undefined ? {} : { details: value.details }) };
}

/** The retry an `auto_retry_start` scheduled: when its attempt starts, and what failed the one before. */
interface ScheduledRetry {
	readonly retryAt?: number;
	readonly error: string;
}

function phaseValue(session: AgentSession, scheduled: ScheduledRetry | undefined): LiveValue {
	const run = session.activeAgentRun;
	const compaction = session.activeCompaction;
	const attempt = Number.isSafeInteger(session.retryAttempt) && session.retryAttempt > 0 ? session.retryAttempt : 0;
	const maxAttempts = attempt > 0 ? session.settingsManager.getRetrySettings().maxRetries : 0;
	return {
		kind: "phase",
		busy: session.isBusy,
		operation: session.operation,
		...(run === undefined ? {} : { run }),
		...(compaction === undefined ? {} : { compaction }),
		...(attempt > 0 ? { retry: { attempt, maxAttempts, ...scheduled } } : {}),
	};
}

function usageValue(session: AgentSession): LiveValue {
	const stats = session.getSessionStats();
	return {
		kind: "usage",
		tokens: { ...stats.tokens },
		cost: stats.cost,
		...(stats.contextUsage === undefined ? {} : { contextUsage: { ...stats.contextUsage } }),
	};
}

/** Feed `session`'s live state until the returned feed closes. */
export function feedLiveState(session: AgentSession): LiveFeed {
	if (typeof session.subscribe !== "function" || typeof session.subscribeActivity !== "function") return NOOP_FEED;
	const live = session.liveState;
	const published = new Map<string, string>();
	let closed = false;

	/** Set `key` when its value changed; a value the session cannot read now is skipped. */
	const update = (key: string, read: () => LiveValue): void => {
		if (closed) return;
		try {
			const value = read();
			const json = JSON.stringify(value);
			if (published.get(key) === json) return;
			live.set(key, value);
			published.set(key, json);
		} catch {
			// The live state is presentation; a value that cannot be read now is set by its next change.
		}
	};
	let scheduledRetry: ScheduledRetry | undefined;
	const updatePhase = (): void => update("phase", () => phaseValue(session, scheduledRetry));
	const updateUsage = (): void => update("usage", () => usageValue(session));
	const updateIntents = (): void =>
		update("intents", () => ({ kind: "intents", availability: liveIntentAvailability(session) }));
	const stream = (items: LiveItem[]): void => {
		if (closed) return;
		try {
			live.stream(items);
		} catch {
			// A stream event that does not fit the live lane is dropped; the committed entry follows.
		}
	};
	/** The first half of a surrogate pair each streaming block's last piece ended in, by content index. */
	const heldHalves = new Map<number, string>();
	/** `event` with the half its block held in front of its piece, and without a first half that ends it, now held. */
	const holdHalf = (event: SlimAssistantEvent): SlimAssistantEvent => {
		const held = heldHalves.get(event.contentIndex) ?? "";
		heldHalves.delete(event.contentIndex);
		if (event.type !== "text_delta" && event.type !== "thinking_delta" && event.type !== "toolcall_delta")
			return event;
		let piece = held + (event.type === "toolcall_delta" ? event.argsTextDelta : event.delta);
		if (/[\ud800-\udbff]/.test(piece.slice(-1))) {
			heldHalves.set(event.contentIndex, piece.slice(-1));
			piece = piece.slice(0, -1);
		}
		return event.type === "toolcall_delta" ? { ...event, argsTextDelta: piece } : { ...event, delta: piece };
	};
	const presentations = new ToolPresentationState({
		presenters: () => session.presenters,
		cwd: () => session.sessionManager.getCwd(),
		held: (toolCallId) => live.snapshot().tools.get(toolCallId)?.presentation,
		update: (toolCallId, toolName, change) => {
			if (!live.snapshot().tools.has(toolCallId)) return;
			stream([{ type: "tool", op: "update", toolCallId, toolName, ...change }]);
		},
	});
	const argumentPresentations = new ArgumentPresentations({
		presenters: () => session.presenters,
		cwd: () => session.sessionManager.getCwd(),
		publish: (toolCallId, presentation) => {
			if (live.snapshot().assistant) stream([{ type: "toolcall_presentation", toolCallId, presentation }]);
		},
	});
	const notice = (level: "info" | "warning" | "error", message: string): void => {
		if (closed) return;
		try {
			live.notice(level, message, HOST_NOTICE_SOURCE);
		} catch {
			// A notice is presentation; one that cannot be raised now is dropped.
		}
	};
	/** Warned once: an Anthropic subscription login bills the conversation's usage as extra usage. */
	let subscriptionWarned = false;
	const warnAboutSubscription = (): void => {
		if (subscriptionWarned) return;
		void usesAnthropicSubscription(session, session.model).then(
			(uses) => {
				if (!uses || subscriptionWarned) return;
				subscriptionWarned = true;
				notice("warning", ANTHROPIC_SUBSCRIPTION_AUTH_WARNING);
			},
			() => undefined,
		);
	};

	let seenModel = session.model;
	/** Work out what depends on the conversation's model and branch, once the conversation took a change of them over. */
	const updateBranchState = (): void => {
		updateIntents();
		updateUsage();
		if (modelsAreEqual(session.model, seenModel)) return;
		seenModel = session.model;
		warnAboutSubscription();
	};

	/** End a call: its end item carries what its final result changed of its presentation. */
	const endTool = (toolCallId: string, toolName: string, result: ToolResultView, isError: boolean): void => {
		const held = live.snapshot().tools.get(toolCallId);
		if (!held) {
			presentations.drop(toolCallId);
			return;
		}
		const change = presentations.end(toolCallId, toolName, held.args, { ...result, isError });
		stream([{ type: "tool", op: "end", toolCallId, toolName, isError, ...change, endedAt: Date.now() }]);
	};

	const onEvent = (event: DeepReadonly<AgentSessionEvent>): void => {
		switch (event.type) {
			case "message_start":
				if (event.message.role === "assistant") {
					argumentPresentations.clear();
					heldHalves.clear();
					stream([{ type: "assistant_start", message: event.message }]);
				}
				return;
			case "message_update": {
				if (event.message.role !== "assistant") return;
				const assistantEvent = event.assistantMessageEvent;
				const slim = slimAssistantEvent(assistantEvent);
				if (slim) stream([{ type: "assistant_delta", event: holdHalf(slim) }]);
				if (
					assistantEvent.type === "toolcall_start" ||
					assistantEvent.type === "toolcall_delta" ||
					assistantEvent.type === "toolcall_end"
				) {
					const block = event.message.content[assistantEvent.contentIndex];
					if (block?.type === "toolCall") {
						const args = isRecord(block.arguments) ? block.arguments : {};
						argumentPresentations.update(block.id, block.name, args, assistantEvent.type === "toolcall_end");
					}
				}
				return;
			}
			case "message_end":
				if (event.message.role !== "assistant") return;
				argumentPresentations.clear();
				// The committed entry usually ended the stream already.
				if (live.snapshot().assistant) stream([{ type: "assistant_end" }]);
				return;
			case "tool_execution_start": {
				const args = isRecord(event.args) ? event.args : undefined;
				stream([
					{
						type: "tool",
						op: "start",
						toolCallId: event.toolCallId,
						toolName: event.toolName,
						...(args === undefined ? {} : { args }),
						presentation: presentations.start(event.toolCallId, event.toolName, args ?? {}),
						startedAt: Date.now(),
					},
				]);
				return;
			}
			case "tool_execution_update": {
				const partial = toolResult(event.partialResult);
				if (partial) {
					stream([
						{
							type: "tool",
							op: "update",
							toolCallId: event.toolCallId,
							toolName: event.toolName,
							partial: { content: partial.content },
						},
					]);
					presentations.update(event.toolCallId, partial);
				}
				return;
			}
			case "tool_execution_end":
				endTool(event.toolCallId, event.toolName, toolResult(event.result) ?? { content: [] }, event.isError);
				return;
			case "agent_start":
				// A sign-in changes what the model draws on, and not the model. Only a stored login is checked at every run:
				// resolving a key can run the command it names.
				if (session.model && session.modelRegistry.isUsingOAuth(session.model)) warnAboutSubscription();
				updatePhase();
				updateIntents();
				return;
			case "agent_end":
			case "agent_settled":
			case "compaction_start":
				updatePhase();
				updateIntents();
				return;
			case "auto_retry_start": {
				// The backoff scales the configured base delay, which may be fractional or too large for a timestamp.
				const retryAt = Math.round(Date.now() + event.delayMs);
				scheduledRetry = {
					...(Number.isSafeInteger(retryAt) && retryAt >= 0 ? { retryAt } : {}),
					error: event.errorMessage,
				};
				updatePhase();
				updateIntents();
				return;
			}
			case "auto_retry_end":
				scheduledRetry = undefined;
				updatePhase();
				updateIntents();
				if (!event.success) {
					notice("error", `Retry failed after ${event.attempt} attempts: ${event.finalError || "Unknown error"}`);
				}
				return;
			case "compaction_end":
				updatePhase();
				updateIntents();
				updateUsage();
				if (event.aborted) {
					if (event.reason === "manual") notice("error", "Compaction cancelled");
					else notice("info", "Auto-compaction cancelled");
				} else if (!event.result && event.errorMessage) {
					notice("error", event.errorMessage);
				}
				return;
			case "mcp_call_start": {
				// The gateway or direct tool that made the call has a row already, which its own result ends.
				if (event.toolCallId !== undefined) return;
				const toolCallId = mcpCallId(event.call.id);
				const args = { server: event.call.server, tool: event.call.tool };
				stream([
					{
						type: "tool",
						op: "start",
						toolCallId,
						toolName: "mcp",
						args,
						presentation: presentations.start(toolCallId, "mcp", args),
						startedAt: Date.now(),
					},
				]);
				return;
			}
			case "mcp_call_update": {
				const toolCallId = event.toolCallId ?? mcpCallId(event.call.id);
				const row = live.snapshot().tools.get(toolCallId);
				if (row?.ended !== false) return;
				const { progress, total, message } = event.progress;
				const content: LiveToolPartial["content"] = message === undefined ? [] : [{ type: "text", text: message }];
				stream([{ type: "tool", op: "update", toolCallId, toolName: row.toolName, partial: { content } }]);
				presentations.update(toolCallId, {
					content,
					details: { progress, ...(total === undefined ? {} : { total }) },
				});
				return;
			}
			case "mcp_call_end": {
				if (event.toolCallId !== undefined) return;
				const toolCallId = mcpCallId(event.call.id);
				const ended = live.snapshot().tools.get(toolCallId);
				endTool(toolCallId, "mcp", { content: ended?.partial?.content ?? [] }, event.call.status !== "completed");
				presentations.drop(toolCallId);
				// No result entry commits a nested MCP call: it leaves the streaming state once it ended.
				if (ended) live.commit({ role: "tool", toolCallId });
				return;
			}
			case "git_context_changed":
				update("git", () => ({ kind: "git", gitContext: event.gitContext }));
				return;
			case "work_directory_changed":
				update("work_directory", () => ({
					kind: "work_directory",
					path: event.path,
					...(event.worktreeRoot === undefined ? {} : { worktreeRoot: event.worktreeRoot }),
					...(event.worktreeId === undefined ? {} : { worktreeId: event.worktreeId }),
				}));
				return;
			case "prompt_cache_changed":
				update("prompt_cache", () => ({ kind: "prompt_cache", promptCache: event.promptCache }));
				return;
			case "prompt_cache_flatline": {
				const requests = event.requests.toLocaleString("en-US");
				const cacheRead = event.cacheRead.toLocaleString("en-US");
				const uncachedTokens = event.uncachedTokens.toLocaleString("en-US");
				const continuation =
					event.continuationReason === undefined ? "" : ` Last Codex continuation: ${event.continuationReason}.`;
				notice(
					"warning",
					`Prompt cache reads have not grown for ${requests} requests while the context did: the last request read ${cacheRead} tokens from the cache, and the ${requests} requests sent ${uncachedTokens} tokens uncached.${continuation}`,
				);
				return;
			}
			case "thinking_level_changed":
			case "planning_state_changed":
			case "fast_mode_changed":
			case "ambiguous_client_input_changed":
				updateIntents();
				return;
			default:
				return;
		}
	};

	const onEntry = (entry: CommittedSessionEntry): void => {
		if (closed) return;
		if (entry.type === "message") {
			const message = entry.message;
			if (message.role === "assistant") {
				argumentPresentations.clear();
				live.commit({ role: "assistant" });
			} else if (message.role === "toolResult") {
				presentations.drop(message.toolCallId);
				live.commit({ role: "tool", toolCallId: message.toolCallId });
			}
			updateUsage();
		} else if (entry.type === "compaction") {
			updateUsage();
		}
		if (BRANCH_STATE_ENTRY_TYPES.has(entry.type)) updateBranchState();
	};

	const unsubscribers: Array<() => void> = [];
	unsubscribers.push(session.subscribe(onEvent, { monitorGitContext: false }));
	unsubscribers.push(session.sessionManager.subscribeEntries(onEntry));
	// Host-only input records can clear the queue after the session went idle.
	// Clients need an idle phase covering that commit, even if the phase is unchanged.
	unsubscribers.push(
		session.sessionManager.subscribeOrdinal((ordinal) => {
			const entry = session.sessionManager.getCommittedEntryAt(ordinal);
			if (entry?.type !== "client_input_state" || !isTerminalClientInputState(entry.state) || session.isBusy) return;
			published.delete("phase");
			updatePhase();
		}),
	);
	unsubscribers.push(
		session.subscribeActivity(() => {
			updatePhase();
			updateBranchState();
		}),
	);
	const unsubscribeGeneration = session.subscribeConversationGenerationChanges?.(updateBranchState);
	if (unsubscribeGeneration) unsubscribers.push(unsubscribeGeneration);
	const unsubscribeSettings = session.settingsManager.subscribeCompactionSettings?.(updateIntents);
	if (unsubscribeSettings) unsubscribers.push(unsubscribeSettings);

	updatePhase();
	updateIntents();
	updateUsage();
	update("git", () => ({ kind: "git", gitContext: session.gitContext.getSnapshot() }));
	update("work_directory", () => {
		const state = session.workDirectoryState;
		return {
			kind: "work_directory",
			path: session.workDirectory,
			...(state?.worktreeRoot === undefined ? {} : { worktreeRoot: state.worktreeRoot }),
			...(state?.worktreeId === undefined ? {} : { worktreeId: state.worktreeId }),
		};
	});
	update("prompt_cache", () => ({ kind: "prompt_cache", promptCache: session.getPromptCacheStatus() ?? null }));
	// A subscription the conversation opens with is the `resources` query's to tell.
	void usesAnthropicSubscription(session, session.model).then(
		(uses) => {
			if (uses) subscriptionWarned = true;
		},
		() => undefined,
	);

	return {
		close() {
			if (closed) return;
			closed = true;
			presentations.close();
			argumentPresentations.close();
			for (const unsubscribe of unsubscribers.splice(0).reverse()) {
				try {
					unsubscribe();
				} catch {
					// Detaching a passive observer cannot fail the close.
				}
			}
		},
	};
}
