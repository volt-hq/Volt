import type { AgentMessage } from "@hansjm10/volt-agent-core";
import { type Context, fauxAssistantMessage, fauxToolCall, type JsonObject, type Tool } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

// #1768: a model writes a call's arguments in the order of the tool's schema, or of the earlier calls it is sent. Both
// have to name the description before the command or script, so that it titles the card while the rest streams in.

/** The names of the arguments of each tool call in `messages`, in order, by the call's id. */
function argumentOrder(messages: readonly AgentMessage[]): Record<string, string[]> {
	return Object.fromEntries(
		messages
			.flatMap((message) => (message.role === "assistant" ? message.content : []))
			.flatMap((block) => (block.type === "toolCall" ? [[block.id, Object.keys(block.arguments)]] : [])),
	);
}

/** The names of the first two parameters of the tool `name`, as a provider is sent them. */
function firstParameters(tools: readonly Tool[] | undefined, name: string): string[] {
	const parameters = JSON.parse(JSON.stringify(tools?.find((tool) => tool.name === name)?.parameters));
	return Object.keys(parameters.properties).slice(0, 2);
}

describe("#1768 description before the command or script", () => {
	let harness: Harness | undefined;

	afterEach(async () => {
		await harness?.cleanup();
		harness = undefined;
	});

	/** A session opened over a saved conversation that made `calls`, each given as an id, a tool and its arguments. */
	async function resumed(calls: readonly (readonly [string, string, JsonObject])[]): Promise<Harness> {
		harness = await createHarness({
			api: "openai-codex-responses",
			log: "sqlite",
			settings: { codeMode: { enabled: true } },
			seed: (seed) => {
				seed.sessionName("Description first").user("go");
				for (const [id, name, args] of calls) {
					seed.assistant("", { toolCalls: [fauxToolCall(name, args, { id })] }).toolResult(id, "ok");
				}
				seed.assistant("done");
			},
		});
		return harness;
	}

	/** What the model is sent for a prompt. */
	async function request(session: Harness): Promise<Context> {
		const requests: Context[] = [];
		session.setResponses([
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("ok");
			},
		]);
		await session.session.prompt("continue");
		expect(requests).toHaveLength(1);
		return requests[0]!;
	}

	it("offers bash and run_code with the description first", async () => {
		const { tools, providerPrefix } = await request(await resumed([]));
		for (const offered of [tools, providerPrefix?.tools]) {
			expect(firstParameters(offered, "bash")).toEqual(["description", "command"]);
			expect(firstParameters(offered, "run_code")).toEqual(["description", "code"]);
		}
	});

	it("replays the calls of a resumed session in schema order, and leaves the log as it is", async () => {
		const session = await resumed([
			["bash", "bash", { description: "List the files", command: "ls", timeout: 5, background: true }],
			["script", "run_code", { description: "Add numbers", code: "return 1 + 1;" }],
			["undeclared", "bash", { attempt: 2, description: "List the files", command: "ls" }],
			["unregistered", "retired_tool", { description: "Gone", command: "ls" }],
		]);
		const stored = {
			bash: ["background", "command", "description", "timeout"],
			script: ["code", "description"],
			undeclared: ["attempt", "command", "description"],
			unregistered: ["command", "description"],
		};
		const replayed = {
			bash: ["description", "command", "timeout", "background"],
			script: ["description", "code"],
			undeclared: ["description", "command", "attempt"],
			unregistered: ["command", "description"],
		};
		expect(argumentOrder(session.session.messages)).toEqual(stored);

		expect(argumentOrder((await request(session)).messages)).toEqual(replayed);
		expect(argumentOrder(session.session.messages)).toEqual(stored);

		// Plan mode takes bash away; a call that then changed its order would lose the cached prompt.
		await session.session.setAgentMode("plan");
		expect(session.session.getActiveToolNames()).not.toContain("bash");
		expect(argumentOrder((await request(session)).messages)).toEqual(replayed);
	});
});
