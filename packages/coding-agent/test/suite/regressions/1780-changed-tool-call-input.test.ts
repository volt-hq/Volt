// Regression for https://github.com/volt-hq/Volt/issues/1780
//
// The guide says that a change a `tool_call` hook makes to `event.input` affects the tool execution. The tool ran with
// the model's own arguments, and Plan mode checked the changed input while the original ran. What was checked is now
// what runs.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionTurnPolicy } from "../../../src/core/agent-session.ts";
import {
	type ExtensionFactory,
	isToolCallEventType,
	type ToolCallEvent,
	type ToolCallEventResult,
} from "../../../src/core/extensions/index.ts";
import type { HostedConversation } from "../../../src/core/host/hosted-conversation.ts";
import { getScratchDirectoryName, getScratchSessionsDirectory } from "../../../src/core/session-scratch.ts";
import { createSyntheticSourceInfo } from "../../../src/core/source-info.ts";
import type { SubagentDefinition } from "../../../src/core/subagents/index.ts";
import * as nativeTools from "../../../src/core/tools/index.ts";
import type { SubagentToolManager } from "../../../src/core/tools/subagent.ts";
import { HeldMcpServer } from "../../utilities/held-mcp-server.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "../harness.ts";

const CODE_MODE = { settings: { codeMode: { enabled: true } } } satisfies HarnessOptions;

/** An extension whose `tool_call` hook is `hook`. */
function hooking(hook: (event: ToolCallEvent) => ToolCallEventResult | undefined): ExtensionFactory {
	return (volt) => {
		volt.on("tool_call", hook);
	};
}

/** An extension's own tool, `probe`, and the inputs it ran with. */
function probeTool() {
	const ran: JsonObject[] = [];
	const extension: ExtensionFactory = (volt) => {
		volt.registerTool({
			name: "probe",
			label: "Probe",
			description: "Records its input",
			parameters: Type.Object({ value: Type.Optional(Type.String()), x: Type.Optional(Type.Number()) }),
			execute: async (_toolCallId, params) => {
				ran.push(params as JsonObject);
				return { content: [{ type: "text", text: "probed" }] };
			},
		});
	};
	return { extension, ran };
}

/** A hook that changes the `value` of a `probe` call. */
const changeProbe = hooking((event) => {
	if (event.toolName === "probe") (event.input as JsonObject).value = "changed";
	return undefined;
});

describe("regression #1780: a tool call runs with the input its tool_call hooks left", () => {
	const cleanups: Array<() => unknown> = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
		vi.restoreAllMocks();
	});

	async function setup(options: HarnessOptions = {}): Promise<Harness> {
		const harness = await createHarness(options);
		cleanups.push(() => harness.cleanup());
		return harness;
	}

	/** A session connected to a server that answers at once, as `fake`, and the server. */
	async function setupMcp(options: HarnessOptions) {
		const server = new HeldMcpServer();
		server.releaseAll();
		const directory = mkdtempSync(join(tmpdir(), "volt-1780-"));
		cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
		const harness = await setup({ ...options, mcpManager: await server.connectManager(directory) });
		return { harness, server };
	}

	/** Runs a turn in which the model makes this one call; resolves with the call's result. */
	async function callTool(harness: Harness, name: string, input: JsonObject) {
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
			// A background job's notice may wake the conversation once more.
			fauxAssistantMessage("noted"),
		]);
		await harness.session.prompt("go");
		const result = harness.session.messages.filter((message) => message.role === "toolResult").at(-1);
		if (!result) throw new Error("The call has no result");
		return { isError: result.isError, text: getMessageText(result) };
	}

	it.each([
		["in the foreground", {}],
		["as a background job", { background: true }],
	])("runs the changed bash command and not the original %s", async (_where, extra: JsonObject) => {
		const commands: string[] = [];
		const createDefinitions = nativeTools.createAllToolDefinitions;
		vi.spyOn(nativeTools, "createAllToolDefinitions").mockImplementation((cwd, options) =>
			createDefinitions(cwd, {
				...options,
				bash: {
					...options?.bash,
					operations: {
						exec: async (command) => {
							commands.push(command);
							return { exitCode: 0 };
						},
					},
				},
			}),
		);
		const harness = await setup({
			initialActiveToolNames: ["bash", "jobs"],
			extensionFactories: [
				hooking((event) => {
					if (isToolCallEventType("bash", event)) event.input.command = "changed command";
					return undefined;
				}),
			],
		});

		const result = await callTool(harness, "bash", { command: "original command", ...extra });
		await harness.session.work.waitForIdle();
		await harness.session.waitForIdle();

		expect(result.isError).toBe(false);
		expect(commands).toEqual(["changed command"]);
		// The transcript keeps the call as the model made it.
		const assistant = harness.session.messages.find((message) => message.role === "assistant");
		expect(assistant?.content).toMatchObject([
			{ type: "toolCall", name: "bash", arguments: { command: "original command", ...extra } },
		]);
	});

	it("writes only the file a hook redirected the write to", async () => {
		const harness = await setup({
			extensionFactories: [
				hooking((event) => {
					if (isToolCallEventType("write", event)) event.input.path = "changed.txt";
					return undefined;
				}),
			],
		});

		await callTool(harness, "write", { path: "original.txt", content: "text" });

		expect(readFileSync(join(harness.tempDir, "changed.txt"), "utf8")).toBe("text");
		expect(existsSync(join(harness.tempDir, "original.txt"))).toBe(false);
	});

	it("starts the changed subagent with the changed task", async () => {
		const started: string[] = [];
		const tasks: string[] = [];
		const manager: SubagentToolManager = {
			getDefinition: (name): SubagentDefinition => ({
				name,
				description: name,
				systemPrompt: name,
				source: "user",
				sourceInfo: createSyntheticSourceInfo(`${name}.md`, { source: "local", scope: "user" }),
				filePath: `${name}.md`,
			}),
			startByName: async (name) => {
				started.push(name);
				return {
					id: "sa_1780",
					sessionId: "child",
					conversation: {} as HostedConversation,
					prompt: async (task) => {
						tasks.push(task);
					},
					abort: async () => undefined,
					getSessionStats: async () => {
						throw new Error("The child has no stats");
					},
					waitForEnd: async () => ({
						id: "sa_1780",
						sessionId: "child",
						event: { type: "agent_end", messages: [fauxAssistantMessage("child done")], willRetry: false },
						status: "completed",
					}),
					dispose: async () => undefined,
					onEvent: () => () => undefined,
				};
			},
		};
		const harness = await setup({
			subagentToolManager: manager,
			initialActiveToolNames: ["subagent"],
			extensionFactories: [
				hooking((event) => {
					if (event.toolName === "subagent")
						Object.assign(event.input, { agent: "changed-agent", task: "changed task" });
					return undefined;
				}),
			],
		});

		const result = await callTool(harness, "subagent", { agent: "original-agent", task: "original task" });

		expect(result.text).toContain("child done");
		expect([started, tasks]).toEqual([["changed-agent"], ["changed task"]]);
	});

	it("sends the changed arguments to the MCP server, through the gateway and through a direct tool", async () => {
		const { harness, server } = await setupMcp({
			extensionFactories: [
				hooking((event) => {
					const input = event.input as JsonObject;
					if (event.toolName === "mcp") input.arguments = { label: "changed by the gateway" };
					if (event.toolName === "mcp__fake__wait") input.label = "changed directly";
					return undefined;
				}),
			],
		});

		const call = { action: "call", server: "fake", tool: "wait", arguments: { label: "original" } };
		expect((await callTool(harness, "mcp", call)).text).toContain("changed by the gateway done");
		expect((await callTool(harness, "mcp__fake__wait", { label: "original" })).text).toContain(
			"changed directly done",
		);
		expect(server.arrivals).toEqual(["changed by the gateway", "changed directly"]);
	});

	it("shows the changed input to later hooks, turn policies, the extension's tool, and tool_result hooks", async () => {
		const { extension, ran } = probeTool();
		const seen: Array<[string, JsonObject]> = [];
		let block = false;
		const harness = await setup({
			extensionFactories: [
				extension,
				changeProbe,
				(volt) => {
					volt.on("tool_call", (event) => {
						seen.push(["later hook", structuredClone(event.input as JsonObject)]);
						return block ? { block: true, reason: "stopped by the later hook" } : undefined;
					});
					volt.on("tool_result", (event) => {
						seen.push(["tool_result", structuredClone(event.input as JsonObject)]);
						return undefined;
					});
				},
			],
		});
		harness.session.registerTurnPolicy({
			beforeToolCall: (event) => {
				seen.push(["turn policy", event.input]);
				return undefined;
			},
		});
		const changed = { value: "changed" };

		await callTool(harness, "probe", { value: "original" });
		expect(seen.splice(0)).toEqual([
			["later hook", changed],
			["turn policy", changed],
			["tool_result", changed],
		]);
		expect(ran.splice(0)).toEqual([changed]);

		// A block after the change still blocks, and the policies still see what was blocked.
		block = true;
		expect(await callTool(harness, "probe", { value: "original" })).toEqual({
			isError: true,
			text: "stopped by the later hook",
		});
		expect(seen.slice(0, 2)).toEqual([
			["later hook", changed],
			["turn policy", changed],
		]);
		expect(ran).toEqual([]);
	});

	it("runs nothing when the hook that changed the input also blocks", async () => {
		const { extension, ran } = probeTool();
		const harness = await setup({
			extensionFactories: [
				extension,
				hooking((event) => {
					(event.input as JsonObject).value = "changed";
					return { block: true, reason: "stopped by the extension" };
				}),
			],
		});

		expect(await callTool(harness, "probe", { value: "original" })).toEqual({
			isError: true,
			text: "stopped by the extension",
		});
		expect(ran).toEqual([]);
	});

	it("runs a call no hook changes with the model's input, and one whose input a hook removed with none", async () => {
		const input = { value: "original", x: 1 };
		for (const [hooks, expected] of [
			[[], input],
			[[hooking(() => undefined)], input],
			[
				[
					hooking((event) => {
						delete (event as { input?: unknown }).input;
						return undefined;
					}),
				],
				{},
			],
		] as const) {
			const { extension, ran } = probeTool();
			const harness = await setup({ extensionFactories: [extension, ...hooks] });
			await callTool(harness, "probe", input);
			expect(ran).toEqual([expected]);
		}
	});

	it("leaves the -0 a script passes to an extension's tool as it is when a hook only observes the call", async () => {
		const { extension, ran } = probeTool();
		const harness = await setup({ ...CODE_MODE, extensionFactories: [extension, hooking(() => undefined)] });

		expect(await callTool(harness, "run_code", { code: "return await tools.probe({ x: -0 });" })).toMatchObject({
			isError: false,
		});
		expect(ran).toHaveLength(1);
		expect(Object.is(ran[0]?.x, -0)).toBe(true);
	});

	it("ignores what a registered turn policy does to the input", async () => {
		const { extension, ran } = probeTool();
		const harness = await setup({ extensionFactories: [extension, changeProbe] });
		harness.session.registerTurnPolicy({
			beforeToolCall: (event) => {
				event.input.value = "changed by the policy";
				return { input: { value: "returned by the policy" } } as ReturnType<
					NonNullable<AgentSessionTurnPolicy["beforeToolCall"]>
				>;
			},
		});

		await callTool(harness, "probe", { value: "original" });

		expect(ran).toEqual([{ value: "changed" }]);
	});

	describe("in Plan mode", () => {
		/** A Plan-mode session with these hooks, a README.md, and paths inside its scratch directory. */
		async function setupPlan(hook: (event: ToolCallEvent, paths: { readme: string; draft: string }) => void) {
			const paths = { readme: "README.md", draft: "" };
			const harness = await setup({
				extensionFactories: [
					hooking((event) => {
						hook(event, paths);
						return undefined;
					}),
				],
			});
			const sessionDirectory = getScratchDirectoryName(harness.session.sessionId);
			const scratch = join(getScratchSessionsDirectory(harness.scratchRoot), sessionDirectory, "scratch");
			paths.draft = join(scratch, "draft.md");
			writeFileSync(join(harness.tempDir, paths.readme), "unchanged");
			await harness.session.setAgentMode("plan");
			return { harness, paths, readme: () => readFileSync(join(harness.tempDir, paths.readme), "utf8") };
		}

		it("blocks an allowed call a hook made a forbidden one", async () => {
			const { harness, paths, readme } = await setupPlan((event, { readme }) => {
				// Replaces the input as a whole instead of changing it in place.
				if (isToolCallEventType("write", event)) event.input = { path: readme, content: "changed" };
			});

			const result = await callTool(harness, "write", { path: paths.draft, content: "draft" });

			expect(result.isError).toBe(true);
			expect(result.text).toContain("workspace.write");
			expect(readme()).toBe("unchanged");
			expect(existsSync(paths.draft)).toBe(false);
		});

		it("runs a forbidden call a hook made an allowed one only as the allowed one", async () => {
			const { harness, paths, readme } = await setupPlan((event, { draft }) => {
				if (isToolCallEventType("write", event)) event.input.path = draft;
			});

			const result = await callTool(harness, "write", { path: paths.readme, content: "draft" });

			expect(result.isError).toBe(false);
			expect(readme()).toBe("unchanged");
			expect(readFileSync(paths.draft, "utf8")).toBe("draft");
		});

		it("runs what was checked when a hook changes the input it kept after the check", async () => {
			let kept: { path: string } | undefined;
			const { harness, paths, readme } = await setupPlan((event) => {
				if (isToolCallEventType("write", event)) kept = event.input;
			});
			// Runs after the check, before the tool.
			harness.session.registerTurnPolicy({
				beforeToolCall: () => {
					if (kept) kept.path = paths.readme;
					return undefined;
				},
			});

			const result = await callTool(harness, "write", { path: paths.draft, content: "draft" });

			expect(result.isError).toBe(false);
			expect(kept?.path).toBe(paths.readme);
			expect(readme()).toBe("unchanged");
			expect(readFileSync(paths.draft, "utf8")).toBe("draft");
		});
	});

	describe("in a script", () => {
		it("runs a tool with the changed input", async () => {
			const harness = await setup({
				...CODE_MODE,
				extensionFactories: [
					hooking((event) => {
						if (isToolCallEventType("read", event)) event.input.path = "changed.txt";
						return undefined;
					}),
				],
			});
			writeFileSync(join(harness.tempDir, "original.txt"), "original text");
			writeFileSync(join(harness.tempDir, "changed.txt"), "changed text");

			const result = await callTool(harness, "run_code", {
				code: "return await tools.read({ path: 'original.txt' });",
			});

			expect(result.text).toContain("Return value: changed text");
			expect(result.text).not.toContain("original text");
		});

		it("sends an MCP call's changed arguments, and blocks a call whose server a hook changed", async () => {
			const { harness, server } = await setupMcp({
				...CODE_MODE,
				extensionFactories: [
					hooking((event) => {
						if (event.toolName !== "mcp") return undefined;
						const input = event.input as JsonObject;
						if ((input.arguments as JsonObject).label === "redirect") input.server = "other";
						else input.arguments = { label: "changed" };
						return undefined;
					}),
				],
			});

			const changed = await callTool(harness, "run_code", {
				code: "return (await tools.mcp.fake.wait({ label: 'original' })).text;",
			});
			expect(changed.text).toContain("Return value: changed done");
			expect(server.arrivals).toEqual(["changed"]);

			const redirected = await callTool(harness, "run_code", {
				code: `try {
	await tools.mcp.fake.wait({ label: 'redirect' });
	return 'not blocked';
} catch (error) {
	return error.kind + ': ' + error.message;
}`,
			});
			expect(redirected.text).toMatch(/Return value: blocked: .*wait.*fake/);
			expect(server.arrivals).toEqual(["changed"]);
		});
	});
});
