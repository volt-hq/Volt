import type { AgentTool } from "@hansjm10/volt-agent-core";
import { type AssistantMessage, type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getAssistantTexts, getUserTexts, type Harness, type HarnessOptions } from "../harness.ts";

// Stopping, retries, and overflow recovery assumed that one run makes few requests.
describe("regression #1649: long agent runs", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		while (harnesses.length > 0) await harnesses.pop()?.cleanup();
	});

	async function start(options: HarnessOptions = {}): Promise<{ harness: Harness; attemptsInTools: number[] }> {
		/** The retry attempt the session reported while each tool call ran. */
		const attemptsInTools: number[] = [];
		const lookup: AgentTool = {
			name: "lookup",
			label: "Lookup",
			description: "Look a value up",
			parameters: Type.Object({}),
			execute: async () => {
				attemptsInTools.push(harness.session.retryAttempt);
				return { content: [{ type: "text", text: "42" }], details: {} };
			},
		};
		const harness = await createHarness({ tools: [lookup], settings: { retry: { baseDelayMs: 1 } }, ...options });
		harnesses.push(harness);
		return { harness, attemptsInTools };
	}

	const lookupCall = () => fauxAssistantMessage(fauxToolCall("lookup", {}), { stopReason: "toolUse" });

	const networkError = () =>
		fauxAssistantMessage("", {
			stopReason: "error",
			error: { kind: "network", retryable: true, message: "fetch failed" },
		});

	const rejectedCall = (): AssistantMessage => ({
		...fauxAssistantMessage(fauxToolCall("lookup", {}), {
			stopReason: "error",
			error: { kind: "invalid_tool_call", retryable: false, message: "No tools were executed." },
		}),
		diagnostics: [
			{ type: "invalid_tool_arguments", timestamp: 1, details: { code: "invalid_json", contentIndex: 0 } },
		],
	});

	it.each(["steer", "followUp"] as const)(
		"answers a %s sent while the final reply settles, and stops during its request",
		async (delivery) => {
			const settling = Promise.withResolvers<void>();
			const settled = Promise.withResolvers<void>();
			const { harness } = await start({
				extensionFactories: [
					(volt) => {
						volt.on("turn_end", async () => {
							settling.resolve();
							await settled.promise;
						});
					},
				],
			});
			const requested = Promise.withResolvers<void>();
			const answered = Promise.withResolvers<void>();
			harness.setResponses([
				fauxAssistantMessage("first answer"),
				async () => {
					requested.resolve();
					await answered.promise;
					return lookupCall();
				},
				fauxAssistantMessage("must remain unused"),
			]);

			const run = harness.session.prompt("start");
			await settling.promise;
			await harness.session[delivery]("one more thing");
			settled.resolve();
			await requested.promise;
			expect(getUserTexts(harness)).toEqual(["start", "one more thing"]);

			const signal = harness.control.conversation.operation?.signal;
			const stop = harness.session.abort();
			const stopped = signal?.aborted;
			// Released before the assertion, so a refused stop fails here instead of holding the run open.
			answered.resolve();
			await Promise.all([stop, run]);
			await harness.session.waitForIdle();

			expect(stopped).toBe(true);
			expect(harness.getPendingResponseCount()).toBe(1);
			expect(harness.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
		},
	);

	it("retries every failure of a long run from the first attempt when requests between them succeed", async () => {
		const { harness, attemptsInTools } = await start();
		/** The retry attempt the session reported at each request that followed a recovered one. */
		const attemptsInRequests: number[] = [];
		const afterRecovery =
			(reply: () => AssistantMessage): FauxResponseStep =>
			() => {
				attemptsInRequests.push(harness.session.retryAttempt);
				return reply();
			};
		const emptyReply = () => fauxAssistantMessage([]);
		const failures = Array.from({ length: 10 }, (_, index) => [networkError, rejectedCall, emptyReply][index % 3]!);
		harness.setResponses([
			...failures.flatMap((failure) => [afterRecovery(failure), lookupCall]),
			afterRecovery(() => fauxAssistantMessage("all done")),
		]);

		await harness.session.prompt("long job");

		expect(harness.eventsOfType("auto_retry_start").map(({ attempt, delayMs }) => [attempt, delayMs])).toEqual(
			failures.map((failure) => [1, failure === networkError ? 1 : 0]),
		);
		expect(harness.eventsOfType("auto_retry_end").map(({ attempt, success }) => [attempt, success])).toEqual(
			failures.map(() => [1, true]),
		);
		expect(attemptsInTools).toEqual(failures.map(() => 0));
		expect(attemptsInRequests).toEqual([0, ...failures.map(() => 0)]);
		expect(getAssistantTexts(harness).at(-1)).toBe("all done");
	});

	it("still ends the run at the seventh failure in a row with the default limit", async () => {
		const { harness } = await start();
		harness.setResponses([...Array.from({ length: 7 }, () => networkError), fauxAssistantMessage("unused")]);

		await harness.session.prompt("start");

		expect(harness.eventsOfType("auto_retry_start").map((event) => event.attempt)).toEqual([1, 2, 3, 4, 5, 6]);
		expect(harness.eventsOfType("auto_retry_end")).toMatchObject([{ success: false, attempt: 6 }]);
		expect(harness.session.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			error: { message: "fetch failed" },
		});
		expect(harness.getPendingResponseCount()).toBe(1);
	});

	it("recovers from an overflow after each success, and ends on one straight after a compaction", async () => {
		const { harness } = await start({
			extensionFactories: [
				(volt) => {
					volt.on("session_before_compact", async ({ preparation }) => ({
						compaction: {
							summary: "compacted",
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
			seed: (seed) => seed.user("message to compact").assistant("earlier answer"),
		});
		// The session ignores a reply that is no newer than the last compaction, which may commit in the same millisecond.
		const overflow = () =>
			fauxAssistantMessage("", {
				stopReason: "error",
				error: { kind: "context_overflow", retryable: false, message: "prompt is too long" },
				timestamp: Date.now() + 60_000,
			});
		harness.setResponses([
			lookupCall,
			overflow,
			lookupCall,
			lookupCall,
			overflow,
			overflow,
			fauxAssistantMessage("unused"),
		]);

		await harness.session.prompt("long job");

		expect(harness.eventsOfType("compaction_start").map((event) => event.reason)).toEqual(["overflow", "overflow"]);
		expect(harness.eventsOfType("compaction_end").map((event) => event.errorMessage)).toEqual([
			undefined,
			undefined,
			"Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
		]);
		expect(harness.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
		expect(harness.getPendingResponseCount()).toBe(1);
	});
});
