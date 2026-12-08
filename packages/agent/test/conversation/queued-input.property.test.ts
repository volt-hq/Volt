import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fold } from "../../src/conversation/fold.ts";
import { InMemoryConversationLog } from "../../src/conversation/in-memory-log.ts";
import { calculateTool } from "../utils/calculate.ts";
import { openConversation, readLog, registerFauxProvider } from "./conversation-test-utils.ts";

/** How a request ends. */
type Response = "text" | "tool" | "retryable" | "fatal" | "rejected";
/** Input that arrives while a turn runs: user steering and follow-ups, and waking or quiet work notices. */
type InputKind = "steer" | "followUp" | "wake" | "quiet";
/** When it arrives: while its request streams, as the response is finalized, or as the loop ends. */
type Arrival = "request" | "message_end" | "agent_end";

interface Input {
	readonly kind: InputKind;
	/** The request, counted from 0, during which it arrives; input for a request never made never arrives. */
	readonly request: number;
	readonly at: Arrival;
}

const inputArbitrary: fc.Arbitrary<Input> = fc.record({
	kind: fc.constantFrom<InputKind>("steer", "followUp", "wake", "quiet"),
	request: fc.nat({ max: 3 }),
	at: fc.constantFrom<Arrival>("request", "message_end", "agent_end"),
});

const responseArbitrary = fc.constantFrom<Response>("text", "tool", "retryable", "fatal", "rejected");

const MAX_REQUESTS = 100;

function respond(kind: Response, request: number) {
	switch (kind) {
		case "text":
			return fauxAssistantMessage(`answer ${request}`);
		case "tool":
			return fauxAssistantMessage(fauxToolCall("calculate", { expression: "1 + 1" }, { id: `call-${request}` }), {
				stopReason: "toolUse",
			});
		case "retryable":
			return fauxAssistantMessage("", {
				stopReason: "error",
				error: { kind: "overloaded", retryable: true, message: "busy" },
			});
		case "fatal":
			return fauxAssistantMessage("", {
				stopReason: "error",
				error: { kind: "invalid_request", retryable: false, message: "bad request" },
			});
		case "rejected": {
			const message = fauxAssistantMessage(
				fauxToolCall("calculate", { expression: "1" }, { id: `bad-${request}` }),
				{
					stopReason: "error",
					error: { kind: "invalid_tool_call", retryable: false, message: "No tools were executed." },
				},
			);
			message.diagnostics = [
				{
					type: "invalid_tool_arguments",
					timestamp: 1,
					details: { code: "invalid_json", contentIndex: 0, reason: "unescaped_control_character", codePoint: 9 },
				},
			];
			return message;
		}
	}
}

describe("Conversation queued input", () => {
	it("never leaves waking input queued once a turn that was not aborted settles", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(responseArbitrary, { minLength: 1, maxLength: 6 }),
				fc.array(inputArbitrary, { minLength: 1, maxLength: 4 }),
				async (responses, inputs) => {
					const faux = registerFauxProvider();
					const log = new InMemoryConversationLog("queued-input");
					const { conversation } = await openConversation({
						log,
						faux,
						tools: [calculateTool],
						policy: {
							// Rejected tool calls retry, as the coding agent's policy does; other failures retry once.
							retry: (error, attempt, message) =>
								attempt <= 1 &&
								(error.retryable ||
									message?.diagnostics?.some((diagnostic) => diagnostic.type === "invalid_tool_arguments"))
									? 0
									: undefined,
						},
					});
					await conversation.work.reconcile();
					for (const [index, input] of inputs.entries()) {
						if (input.kind !== "wake" && input.kind !== "quiet") continue;
						await conversation.work.start({
							workId: `work-${index}`,
							kind: "job",
							title: `job ${index}`,
							input: { command: "true" },
							cancellable: true,
							delivery: input.kind === "wake" ? "wake" : "message",
							resume: false,
						});
					}

					const pending: Promise<unknown>[] = [];
					const arrived = new Set<number>();
					let requests = 0;
					const arrive = (at: Arrival, request: number): Promise<unknown>[] =>
						inputs.flatMap<Promise<unknown>>((input, index) => {
							if (input.at !== at || input.request !== request || arrived.has(index)) return [];
							arrived.add(index);
							const text = `input ${index}`;
							switch (input.kind) {
								case "steer":
									return [conversation.steer({ message: text })];
								case "followUp":
									return [conversation.followUp({ message: text })];
								default:
									return [
										conversation.work.finish(`work-${index}`, { outcome: "completed", deliver: { text } }),
									];
							}
						});
					conversation.subscribe((event) => {
						if (event.type === "message_end" && event.message.role === "assistant") {
							pending.push(...arrive("message_end", requests - 1));
						} else if (event.type === "agent_end") {
							pending.push(...arrive("agent_end", requests - 1));
						}
					});
					faux.setResponses(
						Array.from({ length: MAX_REQUESTS }, () => async () => {
							const request = requests++;
							await Promise.all(arrive("request", request));
							return respond(responses[request] ?? "text", request);
						}),
					);

					pending.push(conversation.prompt({ message: "start" }));
					for (let rounds = 0; rounds < 20 && (pending.length > 0 || conversation.busy); rounds++) {
						await Promise.allSettled(pending.splice(0));
						await conversation.waitForIdle();
					}

					expect(requests).toBeLessThan(MAX_REQUESTS);
					expect(conversation.busy).toBe(false);
					const inputStates = [...conversation.state.clientInputs.inputs.values()];
					const waking = inputStates.filter((input) => input.queuedInput?.wake !== false);
					expect(waking.map((input) => input.state)).toEqual(waking.map(() => "completed"));
					const queuedQuiet = inputStates.filter(
						(input) => input.queuedInput?.wake === false && input.state === "accepted",
					);
					expect(conversation.queue.followUp).toEqual([]);
					expect(conversation.queue.steer).toHaveLength(queuedQuiet.length);
					expect(conversation.state).toEqual(fold(await readLog(log)));
					await conversation.close();
				},
			),
			{ numRuns: 200 },
		);
	}, 120_000);
});
