import type { AgentTool } from "@hansjm10/volt-agent-core";
import { type Context, type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantStreamNormalizer } from "../../../../ai/src/stream/normalizer.ts";
import { createHarness, getMessageText, getUserTexts, type Harness } from "../harness.ts";

const settings = { compaction: { enabled: false }, retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } };
const correction = /discarded.*whitespace.*None of its tools ran.*compact, complete JSON/;

function stall(name = "echo"): FauxResponseFactory {
	return async (_context, _options, _state, model) => {
		const normalizer = new AssistantStreamNormalizer();
		normalizer.push({
			type: "start",
			init: { api: model.api, provider: model.provider, model: model.id, timestamp: Date.now() },
		});
		normalizer.push({ type: "toolcall_start", contentIndex: 0, name: "echo", id: "sibling" });
		normalizer.push({ type: "toolcall_end", contentIndex: 0, argumentsText: '{"text":"discarded sibling"}' });
		normalizer.push({ type: "toolcall_start", contentIndex: 1, name, id: "stalled" });
		const key = name === "run_code" ? "code" : "text";
		for (const argsTextDelta of [`{"${key}":"private preview"`, " \n".repeat(1024), "\t"]) {
			normalizer.push({ type: "toolcall_delta", contentIndex: 1, argsTextDelta });
		}
		normalizer.end();
		return normalizer.stream.result();
	};
}

function echo(id: string) {
	return fauxAssistantMessage(fauxToolCall("echo", { text: id }, { id }), { stopReason: "toolUse" });
}

describe("#2117 tool argument whitespace recovery", () => {
	const harnesses: Harness[] = [];
	afterEach(async () => {
		for (const h of harnesses.splice(0)) await h.cleanup();
	});

	async function setup() {
		const execute = vi.fn(async (id: string) => ({ content: [{ type: "text" as const, text: `result of ${id}` }] }));
		const tools: AgentTool[] = [
			{
				name: "echo",
				label: "Echo",
				description: "Record calls",
				parameters: Type.Object({ text: Type.String() }),
				execute,
			},
			{
				name: "run_code",
				label: "Script",
				description: "Record only",
				parameters: Type.Object({ code: Type.String() }),
				execute,
			},
		];
		const h = await createHarness({ tools, settings });
		harnesses.push(h);
		return { h, execute };
	}

	it.each(["run_code", "echo"])("replaces a stalled %s once without replaying earlier work", async (name) => {
		const { h, execute } = await setup();
		const frames: Context[] = [];
		h.setResponses([
			echo("previous"),
			async (...args) => {
				frames.push(args[0]);
				await h.session.steer("keep the first result");
				return stall(name)(...args);
			},
			(context) => {
				frames.push(context);
				return echo("replacement");
			},
			(context) => {
				frames.push(context);
				return fauxAssistantMessage("finished");
			},
		]);
		await h.session.prompt("do the work");
		expect(h.faux.state.callCount).toBe(4);
		expect(execute.mock.calls.map(([id]) => id)).toEqual(["previous", "replacement"]);
		expect(h.eventsOfType("tool_execution_start").map((event) => event.toolCallId)).toEqual([
			"previous",
			"replacement",
		]);
		expect(h.eventsOfType("auto_retry_start")).toMatchObject([{ attempt: 1, delayMs: 0 }]);
		expect(h.eventsOfType("auto_retry_end")).toMatchObject([{ attempt: 1, success: true }]);
		expect(h.eventsOfType("agent_settled")).toHaveLength(1);
		const retry = frames[1]!;
		expect(retry.systemPrompt).toBe(frames[0]!.systemPrompt);
		expect(retry.tools).toEqual(frames[0]!.tools);
		expect(retry.messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "user", "user"]);
		expect(retry.messages.slice(2).map(getMessageText)).toEqual([
			"result of previous",
			"keep the first result",
			expect.stringMatching(correction),
		]);
		expect(JSON.stringify(retry.messages)).not.toMatch(/private preview|discarded sibling/);
		expect(JSON.stringify(frames[2]!.messages)).not.toMatch(correction);
		expect(getUserTexts(h)).toEqual(["do the work", "keep the first result"]);
	});

	it.each([false, true])(
		"stops on recurrence, including after a successful call (%s), and resets next operation",
		async (success) => {
			const { h, execute } = await setup();
			h.setResponses([
				stall(),
				...(success ? [echo("once")] : []),
				stall("run_code"),
				fauxAssistantMessage("unused"),
			]);
			await h.session.prompt("try");
			expect(h.faux.state.callCount).toBe(success ? 3 : 2);
			expect(h.getPendingResponseCount()).toBe(1);
			expect(execute).toHaveBeenCalledTimes(success ? 1 : 0);
			expect(h.eventsOfType("auto_retry_start")).toHaveLength(1);
			expect(h.session.messages.at(-1)).toMatchObject({ stopReason: "error", error: { kind: "stream_limit" } });
			const frames: Context[] = [];
			h.setResponses([
				(...args) => {
					frames.push(args[0]);
					return stall()(...args);
				},
				(context) => {
					frames.push(context);
					return fauxAssistantMessage("done");
				},
			]);
			await h.session.prompt("continue");
			expect(frames[0]!.messages.map(getMessageText)).not.toContainEqual(expect.stringMatching(correction));
			expect(getMessageText(frames[1]!.messages.at(-1))).toMatch(correction);
			expect(h.eventsOfType("auto_retry_start")).toHaveLength(2);
			expect(h.faux.state.callCount).toBe(success ? 5 : 4);
		},
	);

	it.each([
		{ enabled: false, maxRetries: 3 },
		{ enabled: true, maxRetries: 0 },
	])("respects $enabled and maxRetries=$maxRetries", async (retry) => {
		const { h, execute } = await setup();
		h.settingsManager.applyOverrides({ retry });
		h.setResponses([stall(), fauxAssistantMessage("unused")]);
		await h.session.prompt("try");
		expect(h.faux.state.callCount).toBe(1);
		expect(h.eventsOfType("auto_retry_start")).toHaveLength(0);
		expect(execute).not.toHaveBeenCalled();
	});

	it("does not exceed a retry budget spent on an earlier network failure", async () => {
		const { h } = await setup();
		h.settingsManager.applyOverrides({ retry: { maxRetries: 1 } });
		h.setResponses([
			fauxAssistantMessage([], {
				stopReason: "error",
				error: { kind: "network", message: "offline", retryable: true },
			}),
			stall(),
			fauxAssistantMessage("unused"),
		]);
		await h.session.prompt("try");
		expect(h.faux.state.callCount).toBe(2);
		expect(h.eventsOfType("auto_retry_start")).toMatchObject([{ errorMessage: "offline" }]);
	});

	it("honors cancellation before the corrective dispatch", async () => {
		const { h, execute } = await setup();
		h.session.subscribe((event) => {
			if (event.type === "auto_retry_start") h.session.abortRetry();
		});
		h.setResponses([stall(), fauxAssistantMessage("unused")]);
		await h.session.prompt("try");
		expect(h.faux.state.callCount).toBe(1);
		expect(h.eventsOfType("auto_retry_end")).toMatchObject([{ success: false, finalError: "Retry cancelled" }]);
		expect(execute).not.toHaveBeenCalled();
		expect(h.session.isBusy).toBe(false);
	});

	it("does not retry a tool-free closing response", async () => {
		const { h, execute } = await setup();
		h.control.onToolResult(() => ({ disposition: "final_response" }));
		const requests: Context[] = [];
		h.setResponses([
			echo("finish"),
			(...args) => {
				requests.push(args[0]);
				return stall()(...args);
			},
			fauxAssistantMessage("unused"),
		]);
		await h.session.prompt("finish");
		expect(requests[0]!.tools).toEqual([]);
		expect(h.faux.state.callCount).toBe(2);
		expect(h.eventsOfType("auto_retry_start")).toHaveLength(0);
		expect(execute).toHaveBeenCalledOnce();
	});

	it("adjusts only the retry's prefix, never the cache refresh or saved messages", async () => {
		const frames: Context[] = [];
		const h = await createHarness({
			api: "openai-responses",
			settings,
			models: [
				{ id: "cached", promptCache: { modes: ["implicit"], retention: { short: {} }, refreshesOnHit: true } },
			],
			refreshPromptCache: (context) => {
				frames.push(context);
				return { status: "refreshed", usage: fauxAssistantMessage("ok").usage };
			},
		});
		harnesses.push(h);
		h.setResponses([
			stall("edit"),
			(context) => {
				frames.push(context);
				return fauxAssistantMessage("done");
			},
		]);
		await h.session.prompt("try");
		expect(h.faux.state.callCount).toBe(2);
		expect((await h.control.conversation.refreshPromptCache()).status).toBe("refreshed");
		expect(getMessageText(frames[0]!.messages.at(-1))).toMatch(correction);
		expect(frames[1]!.messages.map(getMessageText)).toEqual(["try"]);
		expect(getUserTexts(h)).toEqual(["try"]);
		expect(frames[0]!.providerPrefix!.controls.at(-1)!.before).toBe(2);
		expect(frames[1]!.providerPrefix!.controls.at(-1)!.before).toBe(1);
	});
});
