import { type Context, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { describe, expect, it, vi } from "vitest";
import type { ConversationEvent, ConversationPolicy, ConversationSummarizer } from "../../src/conversation/api.ts";
import { fold } from "../../src/conversation/fold.ts";
import { InMemoryConversationLog } from "../../src/conversation/in-memory-log.ts";
import type { ConversationLog } from "../../src/conversation/log.ts";
import type { AgentLoopNextAction, AgentMessage } from "../../src/types.ts";
import { calculateTool } from "../utils/calculate.ts";
import {
	lastAssistant,
	openConversation,
	promptAndSettle,
	readLog,
	registerFauxProvider,
	textOf,
	userTexts,
} from "./conversation-test-utils.ts";

type Resolved = Extract<ConversationEvent, { type: "next_action_resolved" }>;

function resolvedActions(events: readonly ConversationEvent[]): Resolved[] {
	return events.filter((event): event is Resolved => event.type === "next_action_resolved");
}

const toolCall = (id: string) =>
	fauxAssistantMessage(fauxToolCall("calculate", { expression: "2 + 3" }, { id }), { stopReason: "toolUse" });

describe("Conversation next-action policy", () => {
	it("publishes resolved actions with stop provenance", async () => {
		const { conversation, faux, events } = await openConversation();
		faux.setResponses([fauxAssistantMessage("done")]);
		await promptAndSettle(conversation, "hello");

		expect(
			resolvedActions(events).map(({ action, requestAuthority, stopReason }) => ({
				action,
				requestAuthority,
				stopReason,
			})),
		).toEqual([
			{ action: { type: "request", reason: "delivery" }, requestAuthority: "provider", stopReason: undefined },
			{ action: { type: "stop" }, requestAuthority: "provider", stopReason: "completion" },
		]);
	});

	it.each([false, true])("attributes a tool stop unless policy stops explicitly (explicit=%s)", async (explicit) => {
		const { conversation, faux, events } = await openConversation({
			policy: {
				afterToolCall: async () => ({ disposition: "stop" }),
				nextAction: (context) => (context.completedTurn && explicit ? { type: "stop" } : undefined),
			},
		});
		conversation.setTools([calculateTool]);
		faux.setResponses([toolCall("call-1")]);
		await promptAndSettle(conversation, "calculate");

		expect(faux.state.callCount).toBe(1);
		expect(resolvedActions(events).at(-1)).toMatchObject({
			action: { type: "stop" },
			stopReason: explicit ? "policy" : "tool",
		});
	});

	it("pauses with retained tool authority and resumes on continue", async () => {
		let paused = false;
		const { conversation, faux, events } = await openConversation({
			policy: {
				nextAction: (context) => {
					if (!context.completedTurn?.toolResults.length || paused) return undefined;
					paused = true;
					return { type: "pause" };
				},
			},
		});
		conversation.setTools([calculateTool]);
		let continuation: string[] = [];
		faux.setResponses([
			toolCall("call-1"),
			(context) => {
				continuation = context.messages.map((message) => textOf(message as AgentMessage));
				return fauxAssistantMessage("done");
			},
		]);
		await promptAndSettle(conversation, "calculate");
		expect(faux.state.callCount).toBe(1);
		expect(resolvedActions(events).at(-1)).toMatchObject({
			action: { type: "pause" },
			requestAuthority: "tool_continuation",
		});

		await conversation.continue();
		expect(faux.state.callCount).toBe(2);
		expect(continuation).toContain("2 + 3 = 5");
	});

	it("delivers policy-attached messages as committed input and isolates the action", async () => {
		const returned: AgentLoopNextAction = {
			type: "request",
			reason: "delivery",
			deliveries: [{ messages: [{ role: "user", content: "policy delivery", timestamp: 1 }] }],
		};
		const { conversation, faux, log } = await openConversation({
			policy: {
				nextAction: (context) => {
					if (context.completedTurn || returned.type !== "request") return undefined;
					queueMicrotask(() => {
						const delivery = returned.type === "request" ? returned.deliveries?.[0] : undefined;
						delivery?.messages.push({ role: "user", content: "late mutation", timestamp: 2 });
					});
					return returned;
				},
			},
		});
		let provider: string[] = [];
		faux.setResponses([
			(context) => {
				provider = userTexts(context.messages as AgentMessage[]);
				return fauxAssistantMessage("done");
			},
		]);
		await promptAndSettle(conversation, "hello");

		expect(provider).toEqual(["hello", "policy delivery"]);
		expect(userTexts(conversation.state.context.messages)).toEqual(["hello", "policy delivery"]);
		expect(conversation.state).toEqual(fold(await readLog(log)));
	});

	it("keeps final-response authority across a pause and ignores weaker policy", async () => {
		let finalDecisions = 0;
		const { conversation, faux } = await openConversation({
			policy: {
				afterToolCall: async () => ({ disposition: "final_response" }),
				nextAction: (context) => {
					if (context.requestAuthority !== "final_response") return undefined;
					finalDecisions++;
					return finalDecisions === 1
						? { type: "pause" }
						: {
								type: "request",
								reason: "delivery",
								deliveries: [{ messages: [{ role: "user", content: "ignored", timestamp: 1 }] }],
							};
				},
			},
		});
		conversation.setTools([calculateTool]);
		const requests: Array<{ tools: string[]; system: string; users: string[] }> = [];
		faux.setResponses([
			toolCall("call-1"),
			(context: Context) => {
				requests.push({
					tools: context.tools?.map((tool) => tool.name) ?? [],
					system: context.systemPrompt ?? "",
					users: userTexts(context.messages as AgentMessage[]),
				});
				return fauxAssistantMessage("final answer");
			},
		]);
		await promptAndSettle(conversation, "finish");
		expect(faux.state.callCount).toBe(1);
		await conversation.continue();

		expect(finalDecisions).toBe(2);
		expect(requests).toHaveLength(1);
		expect(requests[0]?.tools).toEqual([]);
		expect(requests[0]?.system).toContain("VOLT FINAL RESPONSE");
		expect(requests[0]?.users).toEqual(["finish"]);
	});

	it("continues from an assistant tail only when policy delivers work", async () => {
		let deliver = true;
		const { conversation, faux } = await openConversation({
			policy: {
				nextAction: () => {
					if (!deliver) return undefined;
					deliver = false;
					return {
						type: "request",
						reason: "delivery",
						deliveries: [{ messages: [{ role: "user", content: "wake", timestamp: 1 }] }],
					};
				},
			},
		});
		deliver = false;
		faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await promptAndSettle(conversation, "first");
		deliver = true;
		await conversation.continue();
		await conversation.continue();

		expect(faux.state.callCount).toBe(2);
		expect(userTexts(conversation.state.context.messages)).toEqual(["first", "wake"]);
	});

	it("decides and admits every request of a turn without copying a saved message", async () => {
		const nextAction = vi.fn(() => undefined);
		const transformContext = vi.fn((messages: AgentMessage[]) => messages);
		const requestBoundary = vi.fn(async () => undefined);
		const { conversation, faux } = await openConversation({
			policy: { nextAction, transformContext, requestBoundary },
		});
		const saved: AgentMessage[] = [
			{ role: "user", content: "saved question", timestamp: 1 },
			fauxAssistantMessage("saved answer", { timestamp: 2 }),
		];
		await conversation.append(saved.map((message) => ({ type: "message", payload: { message } })));
		conversation.setTools([calculateTool]);
		faux.setResponses([toolCall("call-1"), toolCall("call-2"), toolCall("call-3"), fauxAssistantMessage("done")]);

		const clone = vi.spyOn(globalThis, "structuredClone");
		let copied: unknown[];
		try {
			await promptAndSettle(conversation, "calculate");
			// A copy keeps its message's timestamp, so a copy of a copy counts too.
			copied = clone.mock.calls
				.flatMap(([value]) => value)
				.filter((value) => saved.some((message) => message.timestamp === (value as AgentMessage).timestamp));
		} finally {
			clone.mockRestore();
		}

		expect(faux.state.callCount).toBe(4);
		expect(nextAction).toHaveBeenCalledTimes(5);
		expect(transformContext).toHaveBeenCalledTimes(4);
		expect(requestBoundary).toHaveBeenCalledTimes(4);
		expect(copied).toEqual([]);
	});
});

describe("Conversation message policy", () => {
	it("commits the messageEnd replacement and publishes it", async () => {
		const inputs: string[] = [];
		const { conversation, faux, log, events } = await openConversation({
			policy: {
				messageEnd: (message) => {
					if (message.role !== "assistant") return undefined;
					inputs.push(textOf(message));
					return { ...message, content: [{ type: "text", text: "replaced" }] };
				},
			},
		});
		faux.setResponses([fauxAssistantMessage("provider")]);
		await promptAndSettle(conversation, "hello");

		expect(inputs).toEqual(["provider"]);
		expect(textOf(lastAssistant(conversation)!)).toBe("replaced");
		const ended = events.find((event) => event.type === "message_end" && event.message.role === "assistant");
		expect(ended && "message" in ended && textOf(ended.message)).toBe("replaced");
		expect(conversation.state).toEqual(fold(await readLog(log)));
	});

	it("rejects a role-changing replacement with an error message", async () => {
		const { conversation, faux } = await openConversation({
			policy: {
				messageEnd: (message) =>
					message.role === "assistant" && message.stopReason === "stop"
						? { role: "user", content: "wrong", timestamp: 1 }
						: undefined,
			},
		});
		faux.setResponses([fauxAssistantMessage("provider")]);
		await promptAndSettle(conversation, "hello");
		expect(lastAssistant(conversation)).toMatchObject({
			stopReason: "error",
			error: { message: "messageEnd must preserve the message role" },
		});
	});
});

describe("Conversation retry", () => {
	it("retries a failed request inside the turn with the failure kept out of the request", async () => {
		const retry = vi.fn<NonNullable<ConversationPolicy["retry"]>>((error, attempt) =>
			error.retryable && attempt <= 2 ? 0 : undefined,
		);
		const { conversation, faux, events, log } = await openConversation({ policy: { retry } });
		const requests: string[][] = [];
		const failing = (context: Context) => {
			requests.push((context.messages as AgentMessage[]).map((message) => `${message.role}:${textOf(message)}`));
			return fauxAssistantMessage("", {
				stopReason: "error",
				error: { kind: "overloaded", retryable: true, message: "overloaded" },
			});
		};
		faux.setResponses([
			failing,
			failing,
			(context) => {
				requests.push((context.messages as AgentMessage[]).map((message) => `${message.role}:${textOf(message)}`));
				return fauxAssistantMessage("recovered");
			},
		]);
		await promptAndSettle(conversation, "hello");

		expect(retry.mock.calls.map(([error, attempt]) => [error.kind, attempt])).toEqual([
			["overloaded", 1],
			["overloaded", 2],
		]);
		expect(requests).toEqual([["user:hello"], ["user:hello"], ["user:hello"]]);
		expect(textOf(lastAssistant(conversation)!)).toBe("recovered");
		const retryEvents = events.filter((event) => event.type === "retry_start" || event.type === "retry_end");
		expect(retryEvents.map((event) => event.type)).toEqual(["retry_start", "retry_start", "retry_end"]);
		expect(retryEvents.at(-1)).toMatchObject({ attempt: 2, success: true });
		const phases = events.flatMap((event) => (event.type === "phase_changed" ? [event.phase.operation] : []));
		expect(phases).toEqual(["turn", null]);
		expect((await readLog(log)).filter((entry) => entry.type === "message")).toHaveLength(4);
	});

	it("counts failures in a row and ends each series as soon as its retried request succeeds", async () => {
		const retry = vi.fn<NonNullable<ConversationPolicy["retry"]>>((_error, attempt) =>
			attempt <= 1 ? 0 : undefined,
		);
		const { conversation, faux, events } = await openConversation({ policy: { retry } });
		conversation.setTools([calculateTool]);
		const failure = () =>
			fauxAssistantMessage("", {
				stopReason: "error",
				error: { kind: "overloaded", retryable: true, message: "overloaded" },
			});
		faux.setResponses([
			failure,
			toolCall("call-1"),
			failure,
			toolCall("call-2"),
			failure,
			toolCall("call-3"),
			failure,
			fauxAssistantMessage("done"),
		]);
		await promptAndSettle(conversation, "work");

		expect(retry.mock.calls.map(([, attempt]) => attempt)).toEqual([1, 1, 1, 1]);
		const order = events.flatMap((event) => {
			if (event.type === "retry_start") return [`retry_start ${event.attempt}`];
			if (event.type === "retry_end") return [`retry_end ${event.attempt} ${event.success}`];
			return event.type === "message_end" && event.message.role === "assistant" ? [event.message.stopReason] : [];
		});
		const series = ["error", "retry_start 1", "retry_end 1 true"];
		expect(order).toEqual([...series, "toolUse", ...series, "toolUse", ...series, "toolUse", ...series, "stop"]);
		expect(textOf(lastAssistant(conversation)!)).toBe("done");
	});

	it("cancels the backoff on abort", async () => {
		const { conversation, faux, events } = await openConversation({ policy: { retry: () => 60_000 } });
		faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", error: { kind: "server", retryable: true, message: "down" } }),
		]);
		conversation.subscribe((event) => {
			if (event.type === "retry_start") conversation.abort("keyboard_interrupt");
		});
		await promptAndSettle(conversation, "hello");

		expect(faux.state.callCount).toBe(1);
		expect(events.filter((event) => event.type === "retry_end")).toMatchObject([
			{ success: false, error: "Retry cancelled" },
		]);
	});
});

describe("Conversation retry and failed deliveries", () => {
	it("ends a running retry unsuccessfully when the retried request's delivery rolls back", async () => {
		const inner = new InMemoryConversationLog("retry-rollback");
		// The batch delivering the steer rolls back; everything else commits.
		const log: ConversationLog = {
			conversationId: inner.conversationId,
			lost: inner.lost,
			head: () => inner.head(),
			read: (after, limit) => inner.read(after, limit),
			close: () => inner.close(),
			append: async (batch) =>
				batch.entries.some(
					(entry) =>
						entry.type === "message" &&
						textOf((entry.payload as { message: AgentMessage }).message) === "steer during backoff",
				)
					? { status: "rolled_back", error: new Error("Injected rollback") }
					: inner.append(batch),
		};
		const { conversation, faux, events } = await openConversation({ log, policy: { retry: () => 20 } });
		faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", error: { kind: "server", retryable: true, message: "down" } }),
			fauxAssistantMessage("must remain unused"),
		]);
		// The backoff ends once the steer is admitted, however long admission takes, so the retried
		// request is the one that delivers it.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			conversation.subscribe((event) => {
				if (event.type === "retry_start")
					void conversation.steer({ message: "steer during backoff" }).finally(() => vi.advanceTimersByTime(20));
			});
			await promptAndSettle(conversation, "hello");
			await conversation.waitForIdle();
		} finally {
			vi.useRealTimers();
		}

		expect(events.filter((event) => event.type === "retry_end")).toMatchObject([
			{ success: false, error: "Injected rollback" },
		]);
		expect(faux.state.callCount).toBe(1);
	});
});

describe("Conversation input queued while a request fails", () => {
	const transcript = (context: Context) =>
		(context.messages as AgentMessage[]).map((message) => `${message.role}:${textOf(message)}`);

	it("retries a retryable failure once and delivers the steer queued during it with the retry", async () => {
		const retry = vi.fn<NonNullable<ConversationPolicy["retry"]>>((error, attempt) =>
			error.retryable && attempt <= 3 ? 0 : undefined,
		);
		const { conversation, faux, events } = await openConversation({ policy: { retry } });
		const requests: string[][] = [];
		faux.setResponses([
			async (context: Context) => {
				requests.push(transcript(context));
				await conversation.steer({ message: "steer during request" });
				return fauxAssistantMessage("", {
					stopReason: "error",
					error: { kind: "overloaded", retryable: true, message: "overloaded" },
				});
			},
			(context: Context) => {
				requests.push(transcript(context));
				return fauxAssistantMessage("recovered");
			},
		]);
		await promptAndSettle(conversation, "hello");

		expect(retry.mock.calls.map(([, attempt]) => attempt)).toEqual([1]);
		expect(requests).toEqual([["user:hello"], ["user:hello", "user:steer during request"]]);
		expect(textOf(lastAssistant(conversation)!)).toBe("recovered");
		expect(conversation.queue.steer).toEqual([]);
		const retryEvents = events.filter((event) => event.type === "retry_start" || event.type === "retry_end");
		expect(retryEvents).toMatchObject([
			{ type: "retry_start", attempt: 1 },
			{ type: "retry_end", success: true },
		]);
		const phases = events.flatMap((event) => (event.type === "phase_changed" ? [event.phase.operation] : []));
		expect(phases).toEqual(["turn", null]);
	});

	it("carries the rejection feedback of a rejected tool call and the queued steer into the retry", async () => {
		const { conversation, faux } = await openConversation({
			policy: { retry: (_error, attempt) => (attempt <= 1 ? 0 : undefined) },
		});
		const requests: string[][] = [];
		faux.setResponses([
			async (context: Context) => {
				requests.push(transcript(context));
				await conversation.steer({ message: "job finished" });
				const rejected = fauxAssistantMessage(fauxToolCall("calculate", { expression: "1" }, { id: "bad" }), {
					stopReason: "error",
					error: { kind: "invalid_tool_call", retryable: false, message: "No tools were executed." },
				});
				rejected.diagnostics = [
					{
						type: "invalid_tool_arguments",
						timestamp: 1,
						details: {
							code: "invalid_json",
							contentIndex: 0,
							reason: "unescaped_control_character",
							codePoint: 9,
						},
					},
				];
				return rejected;
			},
			(context: Context) => {
				requests.push(transcript(context));
				return fauxAssistantMessage("corrected");
			},
		]);
		await promptAndSettle(conversation, "hello");

		expect(requests).toHaveLength(2);
		expect(requests[1]?.[0]).toBe("user:hello");
		expect(requests[1]?.[1]).toMatch(/^user:Your previous response was discarded.*unescaped tab \(U\+0009\)/);
		expect(requests[1]?.[2]).toBe("user:job finished");
		expect(textOf(lastAssistant(conversation)!)).toBe("corrected");
		expect(conversation.queue.steer).toEqual([]);
	});

	it.each([
		["a non-retryable failure", { kind: "invalid_request", retryable: false, message: "bad request" }, 0],
		["exhausted retries", { kind: "overloaded", retryable: true, message: "overloaded" }, 1],
	] as const)("delivers a steer queued during %s in the same turn", async (_name, error, retries) => {
		const { conversation, faux, events } = await openConversation({
			policy: { retry: (failure, attempt) => (failure.retryable && attempt <= retries ? 0 : undefined) },
		});
		const requests: string[][] = [];
		const failing = async (context: Context) => {
			requests.push(transcript(context));
			// During the last failing attempt: an earlier steer would ride the retry.
			if (requests.length === retries + 1) await conversation.steer({ message: "steer during request" });
			return fauxAssistantMessage("", { stopReason: "error", error });
		};
		faux.setResponses([
			...Array.from({ length: retries + 1 }, () => failing),
			(context: Context) => {
				requests.push(transcript(context));
				return fauxAssistantMessage("answered the steer");
			},
		]);
		await promptAndSettle(conversation, "hello");

		expect(requests).toEqual([
			...Array.from({ length: retries + 1 }, () => ["user:hello"]),
			["user:hello", "user:steer during request"],
		]);
		expect(textOf(lastAssistant(conversation)!)).toBe("answered the steer");
		expect(conversation.queue.steer).toEqual([]);
		const phases = events.flatMap((event) => (event.type === "phase_changed" ? [event.phase.operation] : []));
		expect(phases).toEqual(["turn", null]);
	});

	it("retries a failure with a steer queued during the retry of a loop that threw", async () => {
		const retry = vi.fn<NonNullable<ConversationPolicy["retry"]>>((_error, attempt) =>
			attempt <= 2 ? 0 : undefined,
		);
		let transforms = 0;
		const { conversation, faux } = await openConversation({
			policy: {
				retry,
				transformContext: async (messages) => {
					if (++transforms === 1) throw new Error("context transform failed");
					return messages;
				},
			},
		});
		const requests: string[][] = [];
		faux.setResponses([
			async (context: Context) => {
				requests.push(transcript(context));
				await conversation.steer({ message: "steer during retry" });
				return fauxAssistantMessage("", {
					stopReason: "error",
					error: { kind: "overloaded", retryable: true, message: "overloaded" },
				});
			},
			(context: Context) => {
				requests.push(transcript(context));
				return fauxAssistantMessage("recovered");
			},
		]);
		await promptAndSettle(conversation, "hello");

		expect(retry.mock.calls.map(([, attempt]) => attempt)).toEqual([1, 2]);
		expect(requests).toEqual([["user:hello"], ["user:hello", "user:steer during retry"]]);
		expect(textOf(lastAssistant(conversation)!)).toBe("recovered");
		expect(conversation.queue.steer).toEqual([]);
	});

	it("keeps a steer queued during a request the user aborts", async () => {
		const { conversation, faux } = await openConversation({ policy: { retry: () => 0 } });
		faux.setResponses([
			async () => {
				await conversation.steer({ message: "steer during request" });
				conversation.abort("keyboard_interrupt");
				return fauxAssistantMessage("", {
					stopReason: "aborted",
					error: { kind: "aborted", retryable: false, message: "Request was aborted" },
				});
			},
			fauxAssistantMessage("must remain unused"),
		]);
		await promptAndSettle(conversation, "hello");

		expect(faux.state.callCount).toBe(1);
		expect(userTexts(conversation.queue.steer)).toEqual(["steer during request"]);
	});
});

describe("Conversation compaction", () => {
	function compactingSummarizer(calls: string[]): ConversationSummarizer {
		return {
			compact: async ({ cause, state }) => {
				calls.push(cause);
				const firstMessage = state.branch.find((id) => state.tree.byId.get(id)?.type === "message");
				return { summary: `summary ${calls.length}`, firstKeptEntryId: firstMessage ?? "", tokensBefore: 99 };
			},
			summarizeBranch: async () => undefined,
		};
	}

	it("compacts on overflow and retries once inside the turn", async () => {
		const calls: string[] = [];
		const faux = registerFauxProvider({ models: [{ id: "small", contextWindow: 1000 }] });
		const compaction = vi.fn<NonNullable<ConversationPolicy["compaction"]>>(() => ({}));
		const { conversation, events } = await openConversation({
			faux,
			summarizer: compactingSummarizer(calls),
			policy: { compaction },
		});
		const overflow = () =>
			fauxAssistantMessage("", {
				stopReason: "error",
				error: { kind: "context_overflow", retryable: false, message: "too long" },
			});
		let retried: string[] = [];
		faux.setResponses([
			overflow,
			(context) => {
				retried = (context.messages as AgentMessage[]).map((message) => message.role);
				return overflow();
			},
		]);
		await promptAndSettle(conversation, "big input");

		expect(calls).toEqual(["overflow"]);
		expect(compaction.mock.calls.map(([, cause]) => cause)).toEqual(["overflow"]);
		expect(retried).toEqual(["user", "user"]);
		expect(faux.state.callCount).toBe(2);
		expect(events.filter((event) => event.type === "compaction_end")).toMatchObject([
			{ cause: "overflow", status: "compacted" },
		]);
		expect(events.flatMap((event) => (event.type === "phase_changed" ? [event.phase.operation] : []))).toEqual([
			"turn",
			null,
		]);
	});

	it("recovers from another overflow once a request succeeded after the last one", async () => {
		const calls: string[] = [];
		const { conversation, faux } = await openConversation({
			summarizer: compactingSummarizer(calls),
			policy: { compaction: (_usage, cause) => (cause === "overflow" ? {} : undefined) },
		});
		conversation.setTools([calculateTool]);
		const overflow = () =>
			fauxAssistantMessage("", {
				stopReason: "error",
				error: { kind: "context_overflow", retryable: false, message: "too long" },
			});
		faux.setResponses([
			toolCall("call-1"),
			overflow,
			toolCall("call-2"),
			toolCall("call-3"),
			overflow,
			fauxAssistantMessage("done"),
		]);
		await promptAndSettle(conversation, "work");

		expect(calls).toEqual(["overflow", "overflow"]);
		expect(faux.state.callCount).toBe(6);
		expect(textOf(lastAssistant(conversation)!)).toBe("done");
	});

	it("compacts between requests when policy asks and resumes the turn", async () => {
		const calls: string[] = [];
		let compactNow = false;
		const { conversation, faux, log } = await openConversation({
			summarizer: compactingSummarizer(calls),
			policy: {
				compaction: (_usage, cause, check) => {
					if (cause !== "threshold" || !check.continuing || !compactNow) return undefined;
					compactNow = false;
					return {};
				},
			},
		});
		conversation.setTools([calculateTool]);
		let resumed: string[] = [];
		faux.setResponses([
			toolCall("call-1"),
			(context) => {
				resumed = (context.messages as AgentMessage[]).map((message) => message.role);
				return fauxAssistantMessage("done");
			},
		]);
		compactNow = true;
		await promptAndSettle(conversation, "work");

		expect(calls).toEqual(["threshold"]);
		expect(resumed).toEqual(["user", "user", "assistant", "toolResult"]);
		const entries = await readLog(log);
		expect(entries.map((entry) => entry.type).slice(-4)).toEqual(["message", "message", "compaction", "message"]);
		expect(conversation.state).toEqual(fold(entries));
	});

	it("compacts on request and skips when the summarizer has nothing to summarize", async () => {
		const calls: string[] = [];
		const { conversation, faux } = await openConversation({ summarizer: compactingSummarizer(calls) });
		faux.setResponses([fauxAssistantMessage("answer")]);
		await promptAndSettle(conversation, "hello");

		await expect(conversation.compact({ instructions: "focus" })).resolves.toMatchObject({ status: "compacted" });
		expect(conversation.state.context.messages[0]).toMatchObject({ role: "compactionSummary", summary: "summary 1" });

		const empty = await openConversation({
			summarizer: { compact: async () => undefined, summarizeBranch: async () => undefined },
		});
		await expect(empty.conversation.compact()).resolves.toEqual({ status: "skipped" });
	});
	it("lets next-action policy act instead of a mid-turn compaction", async () => {
		const calls: string[] = [];
		const defaults: string[] = [];
		const { conversation, faux } = await openConversation({
			summarizer: compactingSummarizer(calls),
			policy: {
				compaction: (_usage, cause, check) => (cause === "threshold" && check.continuing ? {} : undefined),
				nextAction: (context) => {
					if (!context.completedTurn) return undefined;
					defaults.push(context.defaultAction.type);
					// A host that needs a final report requests it before any compaction.
					return context.defaultAction.type === "pause"
						? {
								type: "request",
								reason: "delivery",
								deliveries: [{ messages: [{ role: "user", content: "report now", timestamp: Date.now() }] }],
							}
						: undefined;
				},
			},
		});
		conversation.setTools([calculateTool]);
		let reported: string[] = [];
		faux.setResponses([
			toolCall("call-1"),
			(context) => {
				reported = userTexts(context.messages as AgentMessage[]);
				return fauxAssistantMessage("final report");
			},
		]);
		await promptAndSettle(conversation, "work");

		expect(defaults[0]).toBe("pause");
		expect(calls).toEqual([]);
		expect(reported).toEqual(["work", "report now"]);
		expect(textOf(lastAssistant(conversation)!)).toBe("final report");
	});

	it("compacts after a tool batch that stops the turn, without resuming", async () => {
		const calls: string[] = [];
		const checks: Array<{ continuing: boolean; stopReason: string }> = [];
		const { conversation, faux, log } = await openConversation({
			summarizer: compactingSummarizer(calls),
			policy: {
				afterToolCall: async () => ({ disposition: "stop" }),
				compaction: (_usage, cause, check) => {
					checks.push({ continuing: check.continuing, stopReason: check.message.stopReason });
					return cause === "threshold" && !check.continuing ? {} : undefined;
				},
			},
		});
		conversation.setTools([calculateTool]);
		faux.setResponses([toolCall("call-1"), fauxAssistantMessage("must remain unused")]);
		await promptAndSettle(conversation, "work");

		expect(checks).toEqual([{ continuing: false, stopReason: "toolUse" }]);
		expect(calls).toEqual(["threshold"]);
		expect(faux.state.callCount).toBe(1);
		const entries = await readLog(log);
		expect(entries.at(-1)?.type).toBe("compaction");
		expect(conversation.state).toEqual(fold(entries));
	});
});
