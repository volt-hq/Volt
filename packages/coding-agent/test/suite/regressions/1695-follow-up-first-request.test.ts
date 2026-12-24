import type { AgentTool } from "@hansjm10/volt-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionFactory } from "../../../src/core/extensions/types.ts";
import { formatPlanCheckpoint, PLAN_CHECKPOINT_CUSTOM_TYPE } from "../../../src/core/planning.ts";
import type { LogSeed } from "../../utilities/seed-log.ts";
import { bashResultOperations } from "../../utilities/session-reads.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "../harness.ts";

const FOLLOW_UP = "later";

/** Something that ends a conversation, and a text the model reads of it when the host added it after the last reply. */
interface Ending {
	readonly name: string;
	readonly added?: string;
	add(harness: Harness): Promise<void>;
}

const REPLY: Ending = { name: "an assistant reply", add: async () => {} };

const SHELL_OUTPUT: Ending = {
	name: "the output of a ! command",
	added: "noted by the shell",
	add: async (harness) => {
		await harness.session.runUserBash("echo noted", {
			operations: bashResultOperations({ output: "noted by the shell", exitCode: 0 }),
		});
	},
};

const EXTENSION_MESSAGE: Ending = {
	name: "an extension message that starts no turn",
	added: "noted by an extension",
	add: async (harness) =>
		await harness.session.sendCustomMessage({
			customType: "test-note",
			content: "noted by an extension",
			display: true,
		}),
};

/** An open plan in `phase`, and its checkpoint at the end of the conversation. */
function planCheckpoint(phase: "draft" | "active"): Ending {
	return {
		name: phase === "draft" ? "a draft plan's checkpoint" : "an active plan's checkpoint",
		added: `Phase: ${phase}`,
		add: async ({ session }) => {
			await session.setAgentMode("plan");
			const draft = await session.updatePlan({ steps: [{ text: "Answer the follow-up" }] });
			if (phase === "active") {
				const ready = await session.submitPlan({
					planId: draft.id,
					expectedRevision: draft.revision,
					title: "Small plan",
					summary: "One step.",
				});
				await session.activatePlan(ready.id, ready.revision, {
					id: "execution",
					approvedRevision: ready.revision,
					strategy: "retain_context",
					sourceSessionId: session.sessionId,
					targetSessionId: session.sessionId,
				});
			}
			await session.sendCustomMessage({
				customType: PLAN_CHECKPOINT_CUSTOM_TYPE,
				content: formatPlanCheckpoint(session.planningState),
				display: false,
			});
		},
	};
}

const ADDED_ENDINGS = [planCheckpoint("draft"), planCheckpoint("active"), SHELL_OUTPUT, EXTENSION_MESSAGE];

/** What a compaction keeps: from the boundary Volt prepared, or only the last message. */
type Kept = "what Volt prepared" | "only the last message";

/** An extension that supplies every compaction's summary, so compaction makes no provider request. */
function compactionSummary(options: { kept?: Kept; hold?: () => Promise<void> } = {}): ExtensionFactory {
	return (volt) => {
		volt.on("session_before_compact", async ({ preparation, branchEntries }) => {
			await options.hold?.();
			const last = branchEntries.findLast((entry) => entry.type === "message" || entry.type === "custom_message");
			return {
				compaction: {
					summary: "compacted",
					firstKeptEntryId:
						options.kept === "only the last message" && last ? last.id : preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
				},
			};
		});
	};
}

/** Something a test holds: `reached` resolves when it gets there, and it goes on after `release()`. */
function createHold() {
	const reached = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	return {
		reached: reached.promise,
		release: released.resolve,
		wait: async () => {
			reached.resolve();
			await released.promise;
		},
	};
}

/** Answer turn requests in words, and record the text of each message every one of them held. */
function recordRequests(harness: Harness): string[][] {
	const requests: string[][] = [];
	const answer = Array.from({ length: 4 }, () => (context: { messages: readonly unknown[] }) => {
		requests.push(context.messages.map(getMessageText));
		return fauxAssistantMessage("answered");
	});
	harness.setResponses(answer);
	return requests;
}

/** The request ends with the follow-up, and what the host added stands before it. */
function expectFollowUpLast(request: readonly string[] | undefined, added: string | undefined): void {
	expect(request?.at(-1)).toBe(FOLLOW_UP);
	if (added === undefined) return;
	expect(request?.slice(0, -1)).toContainEqual(expect.stringContaining(added));
}

function twoExchanges(seed: LogSeed): LogSeed {
	return seed.user("first question").assistant("first reply").user("second question").assistant("second reply");
}

describe("regression #1695: a queued follow-up is in the first request", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		while (harnesses.length > 0) await harnesses.pop()?.cleanup();
	});

	async function open(options?: HarnessOptions): Promise<Harness> {
		const harness = await createHarness(options);
		harnesses.push(harness);
		return harness;
	}

	const kept: Kept[] = ["what Volt prepared", "only the last message"];
	it.each([REPLY, ...ADDED_ENDINGS].flatMap((ending) => kept.map((keeps) => ({ ending, name: ending.name, keeps }))))(
		"after /compact of a conversation that ended with $name, keeping $keeps",
		async ({ ending, keeps }) => {
			const hold = createHold();
			const harness = await open({
				seed: twoExchanges,
				extensionFactories: [compactionSummary({ kept: keeps, hold: hold.wait })],
			});
			await ending.add(harness);
			const requests = recordRequests(harness);

			const compaction = harness.session.compact();
			await hold.reached;
			await harness.session.followUp(FOLLOW_UP);
			hold.release();
			await compaction;
			await harness.session.waitForIdle();

			expect(requests).toHaveLength(1);
			expectFollowUpLast(requests[0], ending.added);
		},
	);

	it.each([
		{ name: "the first reply", role: "assistant" },
		{ name: "the first prompt, which leaves only the summary", role: "user" },
	])("after /tree summarized a branch and went back to $name", async ({ role }) => {
		const hold = createHold();
		const harness = await open();
		harness.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("second reply")]);
		await harness.session.prompt("first question");
		await harness.session.prompt("second question");
		const target = harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === role)!;
		harness.faux.setSimpleResponses([
			async () => {
				await hold.wait();
				return fauxAssistantMessage("what the branch did");
			},
		]);
		const requests = recordRequests(harness);

		const navigation = harness.session.navigateTree(target.id, { summarize: true });
		await hold.reached;
		await harness.session.followUp(FOLLOW_UP);
		hold.release();
		await navigation;
		await harness.session.waitForIdle();

		expect(requests).toHaveLength(1);
		expectFollowUpLast(requests[0], "what the branch did");
	});

	it("after a stop that delivers queued input, when a ! command ran during the stopped run", async () => {
		const hold = createHold();
		let runs = 0;
		const work: AgentTool = {
			name: "work",
			label: "Work",
			description: "Do some of the work",
			parameters: Type.Object({}),
			execute: async () => {
				runs++;
				if (runs === 1) await hold.wait();
				return { content: [{ type: "text", text: "worked" }], details: {} };
			},
		};
		const harness = await open({ tools: [work] });
		const afterStop: { texts: string[]; runs: number }[] = [];
		// The model works on until it reads the follow-up.
		const respond = (context: { messages: readonly unknown[] }) => {
			const texts = context.messages.map(getMessageText);
			afterStop.push({ texts, runs });
			return texts.includes(FOLLOW_UP)
				? fauxAssistantMessage("answered")
				: fauxAssistantMessage(fauxToolCall("work", {}), { stopReason: "toolUse" });
		};
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("work", {}), { stopReason: "toolUse" }),
			respond,
			respond,
			fauxAssistantMessage("gave up"),
			respond,
		]);

		const prompt = harness.session.prompt("start");
		await hold.reached;
		await SHELL_OUTPUT.add(harness);
		await harness.session.followUp(FOLLOW_UP);
		const stop = harness.session.abort("remote_request", { deliverQueuedMessages: true });
		hold.release();
		await Promise.all([prompt, stop]);
		await harness.session.waitForIdle();

		expect(afterStop.map((request) => request.runs)).toEqual([1]);
		expectFollowUpLast(afterStop[0]?.texts, SHELL_OUTPUT.added);
		expect(runs).toBe(1);
	});

	it.each(["new", "recovered"])("in a reopened conversation that ends with a checkpoint, a %s one", async (origin) => {
		const harness = await open({
			log: "sqlite",
			seed: (seed) => {
				seed
					.user("question")
					.assistant("reply")
					.customMessage(PLAN_CHECKPOINT_CUSTOM_TYPE, "saved checkpoint", false);
				if (origin === "recovered") {
					seed.clientInput("recovered-input", "follow_up", { message: FOLLOW_UP }, { queued: "follow_up" });
				}
			},
		});
		const requests = recordRequests(harness);

		if (origin === "recovered") await harness.session.resumeRecoveredClientInputs();
		else await harness.session.followUp(FOLLOW_UP);
		await harness.session.waitForIdle();

		expect(requests).toHaveLength(1);
		expectFollowUpLast(requests[0], "saved checkpoint");
	});

	it.each([REPLY, ...ADDED_ENDINGS])(
		"compacts a saved context overflow before the next request, when the conversation ended with $name",
		async (ending) => {
			const harness = await open({
				seed: (seed) =>
					twoExchanges(seed)
						.user("a big question")
						.assistant("", {
							stopReason: "error",
							error: { kind: "context_overflow", retryable: false, message: "prompt is too long" },
						}),
				extensionFactories: [compactionSummary()],
			});
			await ending.add(harness);
			const requests = recordRequests(harness);
			const compactions: { reason: string; requestsBefore: number }[] = [];
			harness.session.subscribe((event) => {
				if (event.type !== "compaction_start") return;
				compactions.push({ reason: event.reason, requestsBefore: harness.faux.state.callCount });
			});

			await harness.session.prompt("next question");
			await harness.session.waitForIdle();

			expect(compactions).toEqual([{ reason: "overflow", requestsBefore: 0 }]);
			expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
			expect(requests[0]?.[0]).toContain("compacted");
			if (ending.added !== undefined) {
				expect(requests[0]).toContainEqual(expect.stringContaining(ending.added));
			}
			expect(requests.at(-1)).toContain("next question");
		},
	);

	it("does not compact a second time for a prompt after /compact, with a plan open", async () => {
		const harness = await open({
			extensionFactories: [compactionSummary()],
			seed: (seed) =>
				seed.user("question").assistant("large reply", { usage: { input: 128_000, totalTokens: 128_000 } }),
		});
		expect(harness.getModel().contextWindow).toBe(128_000);
		await planCheckpoint("active").add(harness);
		const requests = recordRequests(harness);

		await harness.session.compact();
		await harness.session.prompt("next question");
		await harness.session.waitForIdle();

		expect(harness.eventsOfType("compaction_start").map((event) => event.reason)).toEqual(["manual"]);
		expect(requests).toHaveLength(1);
		// The large reply is still there to be judged.
		expect(requests[0]).toContain("large reply");
		expect(requests[0]?.at(-1)).toBe("next question");
	});
});
