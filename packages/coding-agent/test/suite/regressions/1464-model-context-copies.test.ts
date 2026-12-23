import {
	type AgentLoopNextActionContext,
	type AgentMessage,
	type AgentTool,
	CONVERSATION_LOG_READ_LIMIT_MAX,
	fold,
} from "@hansjm10/volt-agent-core";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionTurnPolicy } from "../../../src/core/agent-session.ts";
import type { PolicyRegistration } from "../../../src/core/extensions/types.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

// #1464: every decision about the next action copied the whole history, whether or not a policy
// looked at it. Only a policy with a `nextAction` is handed a copy now, one of its own per decision.

/** The saved messages, by the timestamp each keeps through every copy. */
const SAVED = ["first question", "first answer", "second question", "second answer"];

const harnesses: Harness[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	// Cleanup also checks that the session's state is a fresh fold of its log.
	for (const harness of harnesses.splice(0)) await harness.cleanup();
});

/** A session reopened over the saved messages, whose `step` tool runs `onStep` with the number of its call. */
async function reopened(onStep: (call: number) => void = () => {}): Promise<Harness> {
	let calls = 0;
	const step: AgentTool = {
		name: "step",
		label: "Step",
		description: "Take a step",
		parameters: Type.Object({}),
		execute: async () => {
			onStep(++calls);
			return { content: [{ type: "text", text: `step ${calls}` }] };
		},
	};
	const harness = await createHarness({
		log: "sqlite",
		seed: (seed) => {
			// A named session makes no request of its own for a name.
			seed.sessionName("Model context copies");
			for (const [timestamp, text] of SAVED.entries()) {
				if (timestamp % 2 === 0) seed.user(text, { timestamp });
				else seed.assistant(text, { timestamp });
			}
		},
		tools: [step],
		settings: { compaction: { enabled: false }, retry: { enabled: false }, lsp: { enabled: false } },
	});
	harnesses.push(harness);
	const loaded = messagesOf(harness);
	expect(loaded.map(getMessageText)).toEqual(SAVED);
	// Nothing but a copy keeps a policy from changing them.
	expect(loaded.filter((message) => Object.isFrozen(message))).toEqual([]);
	return harness;
}

function messagesOf(harness: Harness): readonly AgentMessage[] {
	return harness.control.conversation.state.context.messages;
}

/** Run a turn that calls `step` `steps` times and then answers; resolves with the messages of each request. */
async function runTurn(harness: Harness, steps: number): Promise<Context["messages"][]> {
	const requests: Context["messages"][] = [];
	const respond = (response: ReturnType<typeof fauxAssistantMessage>) => (context: Context) => {
		requests.push(structuredClone(context.messages));
		return response;
	};
	harness.setResponses([
		...Array.from({ length: steps }, () =>
			respond(fauxAssistantMessage(fauxToolCall("step", {}), { stopReason: "toolUse" })),
		),
		respond(fauxAssistantMessage("done")),
	]);
	await harness.session.prompt("go");
	await harness.session.waitForIdle();
	return requests;
}

/** How many copies of saved messages a turn of four requests makes with `policies` registered. */
async function countCopies(policies: readonly AgentSessionTurnPolicy[]): Promise<number> {
	const harness = await reopened();
	for (const policy of policies) harness.session.registerTurnPolicy(policy);
	const clone = vi.spyOn(globalThis, "structuredClone");
	const requests = await runTurn(harness, 3);
	const copies = clone.mock.calls
		.flatMap(([value]) => value)
		.filter((value) => SAVED[(value as AgentMessage).timestamp] !== undefined).length;
	clone.mockRestore();
	expect(requests).toHaveLength(4);
	return copies;
}

/** Change everything a policy is handed, in place. */
function vandalize({ context, completedTurn }: AgentLoopNextActionContext): void {
	for (const message of [...context.messages, ...(completedTurn ? [completedTurn.message] : [])]) {
		if (message.role === "user") message.content = "changed";
		if (message.role === "assistant") message.content = [{ type: "text", text: "changed" }];
		if (message.role === "toolResult") message.content.length = 0;
	}
	context.messages.reverse();
}

async function expectStateMatchesLog(harness: Harness): Promise<void> {
	const { entries, lastOrdinal } = await harness.log!.read(0, CONVERSATION_LOG_READ_LIMIT_MAX);
	expect(entries).toHaveLength(lastOrdinal);
	expect(messagesOf(harness)).toEqual(fold(entries).context.messages);
}

describe("#1464 history copies for next-action policies", () => {
	const active: AgentSessionTurnPolicy = { nextAction: () => undefined };

	it.each([
		["a policy without a nextAction", [{ beforeToolCall: () => undefined }], 0],
		["one policy with a nextAction", [active], 1],
		["two policies with a nextAction", [active, active], 2],
	] satisfies [string, AgentSessionTurnPolicy[], number][])(
		"makes only the active policies' copies for %s",
		async (_name, policies, copiesPerDecision) => {
			const withoutPolicies = await countCopies([]);
			// Four requests take five decisions: one before each, and the one that ends the turn.
			expect((await countCopies(policies)) - withoutPolicies).toBe(copiesPerDecision * 5 * SAVED.length);
		},
	);

	it("keeps a policy's changes to its input from the log, the request and the next policy", async () => {
		const harness = await reopened();
		const original = structuredClone(messagesOf(harness));
		const seen: string[][] = [];
		harness.session.registerTurnPolicy({
			nextAction: (context) => {
				vandalize(context);
				return undefined;
			},
		});
		harness.session.registerTurnPolicy({
			nextAction: ({ context }) => {
				seen.push(context.messages.map(getMessageText));
				return undefined;
			},
		});
		const requests = await runTurn(harness, 1);

		expect(seen).toEqual([SAVED, [...SAVED, "go", "", "step 1"], [...SAVED, "go", "", "step 1", "done"]]);
		expect(requests.map((messages) => messages.slice(0, SAVED.length))).toEqual([original, original]);
		expect(requests[1]?.map(getMessageText)).toEqual([...SAVED, "go", "", "step 1"]);
		expect(messagesOf(harness).slice(0, SAVED.length)).toEqual(original);
		await expectStateMatchesLog(harness);
	});

	it("keeps the changes of a policy that then throws from the log, the next request and the next policy", async () => {
		const harness = await reopened();
		const original = structuredClone(messagesOf(harness));
		let throws = true;
		const seen: string[][] = [];
		harness.session.registerTurnPolicy({
			nextAction: (context) => {
				// Before the first request the prompt is not delivered yet, and would stay queued.
				if (!context.completedTurn || !throws) return undefined;
				throws = false;
				vandalize(context);
				throw new Error("policy failed");
			},
		});
		harness.session.registerTurnPolicy({
			nextAction: ({ context }) => {
				seen.push(context.messages.map(getMessageText));
				return undefined;
			},
		});
		expect(await runTurn(harness, 1)).toHaveLength(1);
		expect(messagesOf(harness).at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			error: { message: "policy failed" },
		});
		expect(messagesOf(harness).slice(0, SAVED.length)).toEqual(original);

		seen.length = 0;
		const [request] = await runTurn(harness, 0);
		expect(seen[0]?.slice(0, -1)).toEqual([...SAVED, "go", "", "step 1"]);
		expect(request?.slice(0, SAVED.length)).toEqual(original);
		expect(request?.map(getMessageText)).toEqual([...SAVED, "go", "", "step 1", "go"]);
		await expectStateMatchesLog(harness);
	});

	it("counts a policy registered, updated or removed during a turn from the next request on", async () => {
		const asked: string[] = [];
		const ask = (name: string): AgentSessionTurnPolicy => ({
			nextAction: () => {
				asked.push(`${name} before request ${harness.faux.state.callCount + 1}`);
				return undefined;
			},
		});
		const gateOnly: AgentSessionTurnPolicy = { beforeToolCall: () => undefined };
		let late: PolicyRegistration<AgentSessionTurnPolicy>;
		const harness = await reopened((call) => {
			if (call === 1) {
				late = harness.session.registerTurnPolicy(ask("registered"));
			} else if (call === 2) {
				late.update(ask("updated"));
				gate.update(ask("gate"));
			} else {
				late();
				gate.update(gateOnly);
			}
		});
		const gate = harness.session.registerTurnPolicy(gateOnly);

		expect(await runTurn(harness, 3)).toHaveLength(4);
		expect(asked).toEqual(["registered before request 2", "gate before request 3", "updated before request 3"]);
	});
});
