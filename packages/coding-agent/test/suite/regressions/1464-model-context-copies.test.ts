import {
	type AgentLoopNextActionContext,
	type AgentMessage,
	type AgentTool,
	CONVERSATION_LOG_READ_LIMIT_MAX,
	fold,
} from "@hansjm10/volt-agent-core";
import {
	type Api,
	type ApiProvider,
	type AssistantMessageEventStream,
	type Context,
	type FauxProvider,
	fauxAssistantMessage,
	fauxToolCall,
	type Model,
	type PromptCacheRefreshResult,
	type SimpleStreamOptions,
} from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionTurnPolicy } from "../../../src/core/agent-session.ts";
import type { ExtensionFactory, PolicyRegistration } from "../../../src/core/extensions/types.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "../harness.ts";

// #1464: every decision about the next action copied the whole history, whether or not a policy
// looked at it. Only a policy with a `nextAction` is handed a copy now, one of its own per decision.

/** The saved messages, by the timestamp each keeps through every copy. */
const SAVED = ["first question", "first answer", "second question", "second answer"];

/** For the copies the test makes itself, which a spy on `structuredClone` then does not count. */
const cloneInTest = globalThis.structuredClone;

const harnesses: Harness[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	// Cleanup also checks that the session's state is a fresh fold of its log.
	for (const harness of harnesses.splice(0)) await harness.cleanup();
});

/** A session reopened over the saved messages, whose `step` tool runs `onStep` with the number of its call. */
async function reopened(
	onStep: (call: number) => void = () => {},
	options: Pick<HarnessOptions, "api" | "extensionFactories" | "models" | "refreshPromptCache"> = {},
): Promise<Harness> {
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
		...options,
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
		requests.push(cloneInTest(context.messages));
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

/** How many copies of saved messages Volt makes in a turn of four requests, with `policies` registered. */
async function countCopies(harness: Harness, policies: readonly AgentSessionTurnPolicy[] = []): Promise<number> {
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

/** Change each of `messages` in place. */
function change(messages: readonly AgentMessage[]): void {
	for (const message of messages) {
		if (message.role === "user") message.content = "changed";
		if (message.role === "assistant") message.content = [{ type: "text", text: "changed" }];
		if (message.role === "toolResult") message.content.length = 0;
	}
}

/** Change everything a policy is handed, in place. */
function vandalize({ context, completedTurn }: AgentLoopNextActionContext): void {
	change([...context.messages, ...(completedTurn ? [completedTurn.message] : [])]);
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
			const withoutPolicies = await countCopies(await reopened());
			// Four requests take five decisions: one before each, and the one that ends the turn.
			expect((await countCopies(await reopened(), policies)) - withoutPolicies).toBe(
				copiesPerDecision * 5 * SAVED.length,
			);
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

// #1597: each request copied the whole history for the extensions' `context` handlers, whether or not there was one.
// Without that copy a request carries the log's own messages, so an extension's provider is handed a copy instead.
describe("#1597 history copies for model requests", () => {
	const API = "extension-api";

	/** Answers from `faux` and changes the messages of each request it is given, in place. */
	class ChangingProvider implements ApiProvider {
		readonly api: Api = API;
		readonly calls: string[] = [];
		faux: FauxProvider | undefined;
		refreshes = true;

		stream(model: Model<Api>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
			return this.faux!.stream(model, this.take("stream", context), options);
		}

		streamSimple(model: Model<Api>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
			return this.faux!.streamSimple(model, this.take("streamSimple", context), options);
		}

		async refreshPromptCache(
			model: Model<Api>,
			context: Context,
			options?: SimpleStreamOptions,
		): Promise<PromptCacheRefreshResult> {
			return await this.faux!.refreshPromptCache!(model, this.take("refreshPromptCache", context), options);
		}

		canRefreshPromptCache(): boolean {
			return this.refreshes;
		}

		/** A copy for `faux`, which reads its context only later: the one given is changed at once. */
		private take(call: string, context: Context): Context {
			this.calls.push(call);
			const copy = { ...context, messages: cloneInTest(context.messages) };
			change(context.messages);
			context.messages.reverse();
			return copy;
		}
	}

	const onVolt = (provider: ChangingProvider): ExtensionFactory => {
		return (volt) =>
			volt.registerProvider("extension", {
				api: provider.api,
				streamSimple: (model, context, options) => provider.streamSimple(model, context, options),
			});
	};
	const onClient = (provider: ChangingProvider): ExtensionFactory => {
		return (volt) =>
			volt.on("before_agent_start", (_event, ctx) => ctx.modelRegistry.client.registerProvider(provider));
	};
	const routes = [
		["volt.registerProvider", onVolt],
		["ctx.modelRegistry.client.registerProvider", onClient],
	] as const;

	/** A reopened session whose model an extension's provider serves, registered by `route`. */
	async function served(
		route: typeof onVolt,
		options: Parameters<typeof reopened>[1] = {},
	): Promise<{ harness: Harness; provider: ChangingProvider }> {
		const provider = new ChangingProvider();
		const harness = await reopened(undefined, {
			...options,
			api: API,
			extensionFactories: [{ factory: route(provider), permissions: ["providers"] }],
		});
		provider.faux = harness.faux;
		return { harness, provider };
	}

	it("copies nothing without a context handler, and calls the provider the host registered itself", async () => {
		expect(await countCopies(await reopened())).toBe(0);

		const harness = await reopened(undefined, {
			extensionFactories: [(volt) => volt.on("before_agent_start", () => {})],
		});
		expect(await countCopies(harness)).toBe(0);
		expect(harness.session.modelRegistry.client.getProvider(harness.faux.api)).toBe(harness.faux);
	});

	it.each([1, 2])("makes one copy per request for %i extensions with a context handler", async (extensions) => {
		let handled = 0;
		const handler: ExtensionFactory = (volt) =>
			volt.on("context", () => {
				handled++;
			});
		const harness = await reopened(undefined, {
			extensionFactories: Array.from({ length: extensions }, () => handler),
		});
		expect(await countCopies(harness)).toBe(4 * SAVED.length);
		expect(handled).toBe(4 * extensions);
	});

	it("sends what a context handler changes in place, and keeps it from the log", async () => {
		const harness = await reopened(undefined, {
			// Not the tool call: a request cannot end with an assistant message.
			extensionFactories: [(volt) => volt.on("context", ({ messages }) => change(messages.slice(0, SAVED.length)))],
		});
		const original = structuredClone(messagesOf(harness));
		const requests = await runTurn(harness, 1);

		const changed = SAVED.map(() => "changed");
		expect(requests.map((messages) => messages.map(getMessageText))).toEqual([
			[...changed, "go"],
			[...changed, "go", "", "step 1"],
		]);
		expect(messagesOf(harness).slice(0, SAVED.length)).toEqual(original);
		await expectStateMatchesLog(harness);
	});

	describe.each(routes)("a provider registered with %s", (_name, route) => {
		it("is handed one copy per request", async () => {
			const { harness, provider } = await served(route);
			expect(await countCopies(harness)).toBe(4 * SAVED.length);
			expect(provider.calls).toEqual(Array(4).fill("streamSimple"));
		});

		it("cannot change the log or the next request", async () => {
			const { harness, provider } = await served(route);
			const original = structuredClone(messagesOf(harness));
			const requests = await runTurn(harness, 1);

			expect(provider.calls).toEqual(["streamSimple", "streamSimple"]);
			expect(requests.map((messages) => messages.slice(0, SAVED.length))).toEqual([original, original]);
			expect(requests[1]?.map(getMessageText)).toEqual([...SAVED, "go", "", "step 1"]);
			expect(requests[1]?.at(-2)).toMatchObject({ content: [{ type: "toolCall", name: "step" }] });
			expect(messagesOf(harness).slice(0, SAVED.length)).toEqual(original);
			await expectStateMatchesLog(harness);
		});
	});

	describe("prompt-cache refresh", () => {
		const refreshable = {
			models: [
				{
					id: "refreshable",
					promptCache: {
						modes: ["explicit"],
						retention: { short: { ttlSeconds: 300 } },
						refreshesOnHit: true,
					},
				},
			],
			refreshPromptCache: true,
		} satisfies Parameters<typeof reopened>[1];

		it("hands a provider registered on the client its own messages, as a direct request does", async () => {
			const { harness, provider } = await served(onClient, refreshable);
			await runTurn(harness, 0);
			const original = structuredClone(messagesOf(harness));

			expect(await harness.control.conversation.refreshPromptCache()).toMatchObject({ status: "refreshed" });
			expect(messagesOf(harness)).toEqual(original);
			await expectStateMatchesLog(harness);

			const direct: Context = { messages: [{ role: "user", content: "direct", timestamp: 0 }] };
			harness.setResponses([fauxAssistantMessage("answered")]);
			const answer = await harness.session.modelRegistry.client.stream(harness.getModel(), direct).result();
			expect(getMessageText(answer)).toBe("answered");
			expect(direct.messages).toEqual([{ role: "user", content: "direct", timestamp: 0 }]);
			expect(provider.calls).toEqual(["streamSimple", "refreshPromptCache", "stream"]);
		});

		it("is supported when the extension's provider supports it", async () => {
			const { harness, provider } = await served(onClient, refreshable);
			await runTurn(harness, 0);
			const { client } = harness.session.modelRegistry;
			expect(client.supportsPromptCacheRefresh(harness.getModel())).toBe(true);
			provider.refreshes = false;
			expect(client.supportsPromptCacheRefresh(harness.getModel())).toBe(false);

			const without = await served(onVolt, refreshable);
			expect(
				without.harness.session.modelRegistry.client.supportsPromptCacheRefresh(without.harness.getModel()),
			).toBe(false);
		});
	});
});
