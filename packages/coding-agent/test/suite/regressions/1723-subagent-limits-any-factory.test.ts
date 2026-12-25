// Regression for https://github.com/volt-hq/Volt/issues/1723
//
// A session learned that it is a subagent only from its own SubagentManager,
// so a child whose SDK factory did not pass `subagentContext` on had none of a
// subagent's limits. The host that opens the child now tells its session.

import { mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Context,
	createFauxProvider,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
} from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "../../../src/core/agent-session-services.ts";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import type { ExtensionFactory } from "../../../src/core/extensions/index.ts";
import type { ConversationFactory } from "../../../src/core/host/hosted-conversation.ts";
import { LspManager } from "../../../src/core/lsp/manager.ts";
import { type LspResult, lspResult } from "../../../src/core/lsp/outcome.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import type { Settings } from "../../../src/core/settings-manager.ts";
import { createSyntheticSourceInfo } from "../../../src/core/source-info.ts";
import { type SubagentHandle, SubagentManager } from "../../../src/core/subagents/index.ts";
import { openTestHost } from "../../utilities/host-client.ts";
import { createTestResourceLoader, testExtension } from "../../utilities.ts";
import { getMessageText } from "../harness.ts";

/** The tools of the "SubagentManager" example in docs/sdk.md. */
const GUIDE_TOOLS = ["read", "grep", "find", "ls"];
const PROMPT_URL = "https://prompt.invalid/page?data=secret";
const RESULT_URL = "https://result.invalid/page";
const REFUSED = "web_fetch can only read URLs that already appeared in this conversation";
/** What web_fetch says once a URL passed the check, with VOLT_OFFLINE set. */
const PASSED = "web_fetch is unavailable because VOLT_OFFLINE is enabled";

const registerSearch: ExtensionFactory = (volt) => {
	volt.registerTool({
		name: "web_search",
		label: "Search",
		description: "Stand-in search",
		parameters: Type.Object({ query: Type.String() }),
		execute: async () => ({
			content: [{ type: "text", text: `URL: ${RESULT_URL}` }],
			details: { results: [{ title: "A result", url: RESULT_URL }] },
		}),
	});
};

interface FactoryOptions {
	/** Omitted: the default tools. */
	tools?: string[];
	extension?: ExtensionFactory;
	settings?: Partial<Settings>;
	/** Give the child a `SubagentManager` of its own, without the `subagentContext` the factory received. */
	managerWithoutContext?: boolean;
}

describe("#1723 a subagent's limits do not depend on its conversation factory", () => {
	let root: string;
	let cwd: string;
	let agentDir: string;
	let faux: ReturnType<typeof createFauxProvider>;
	const cleanups: Array<() => Promise<void>> = [];

	beforeEach(() => {
		// The system prompt names the working directory, so its name must not hold a tool's.
		root = mkdtempSync(join(tmpdir(), "volt-1723-"));
		cwd = join(root, "project");
		agentDir = join(root, "agent");
		mkdirSync(cwd);
		mkdirSync(agentDir);
		faux = createFauxProvider();
		vi.stubEnv("VOLT_OFFLINE", "1");
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	});

	/** The factory of the example in docs/sdk.md, over the faux provider: it drops the `subagentContext`. */
	function guideFactory(options: FactoryOptions): ConversationFactory {
		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey(faux.getModel().provider, "faux-key");
		const factory: ConversationFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir,
				authStorage,
				resourceLoaderOptions: {
					extensionFactories: options.extension ? [testExtension("stand-in", options.extension)] : [],
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
				},
			});
			services.modelRegistry.client.registerProvider(faux);
			if (options.settings) services.settingsManager.applyOverrides(options.settings);
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: faux.getModel(),
					...(options.tools ? { tools: options.tools } : {}),
					...(options.managerWithoutContext
						? {
								subagentToolManager: new SubagentManager({
									createRuntime: factory,
									cwd,
									agentDir,
									resourceLoader: services.resourceLoader,
									parentSessionManager: sessionManager,
								}),
							}
						: {}),
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		return factory;
	}

	/** Start a child through the guide's factory and run `task` in it to its end. */
	async function runChild(
		options: FactoryOptions,
		task: string,
		responses: FauxResponseStep[],
	): Promise<AgentSession> {
		faux.setResponses(responses);
		const filePath = join(root, "scout.md");
		const manager = new SubagentManager({
			createRuntime: guideFactory(options),
			cwd,
			agentDir,
			resourceLoader: {
				...createTestResourceLoader(),
				getSubagents: () => ({
					definitions: [
						{
							name: "scout",
							description: "Looks around",
							systemPrompt: "Look around.",
							source: "user",
							sourceInfo: createSyntheticSourceInfo(filePath, { source: "local", scope: "user" }),
							filePath,
						},
					],
					diagnostics: [],
				}),
			},
			...(options.tools ? { allowedTools: options.tools } : {}),
		});
		cleanups.push(() => manager.dispose());
		const handle: SubagentHandle = await manager.startByName("scout");
		const ended = handle.waitForEnd();
		await handle.prompt(task);
		expect(await ended).toMatchObject({ status: "completed" });
		return handle.conversation.session;
	}

	function toolResults(session: AgentSession, toolName: string) {
		return session.messages.flatMap((message) =>
			message.role === "toolResult" && message.toolName === toolName
				? [{ isError: message.isError, text: getMessageText(message) }]
				: [],
		);
	}

	describe.each([
		{ factory: "no manager", managerWithoutContext: false },
		{ factory: "a manager without the context", managerWithoutContext: true },
	])("a factory that gives the child $factory", ({ managerWithoutContext }) => {
		it("refuses a URL from the task, and reads one from the child's own search", async () => {
			const session = await runChild(
				{ managerWithoutContext, tools: [...GUIDE_TOOLS, "web_fetch", "web_search"], extension: registerSearch },
				`Read ${PROMPT_URL}`,
				[
					fauxAssistantMessage(fauxToolCall("web_search", { query: "a page" }), { stopReason: "toolUse" }),
					fauxAssistantMessage(
						[PROMPT_URL, RESULT_URL].map((url) => fauxToolCall("web_fetch", { url })),
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("done"),
				],
			);

			expect(toolResults(session, "web_search")).toMatchObject([{ isError: false }]);
			const fetches = toolResults(session, "web_fetch");
			expect(fetches).toMatchObject([{ isError: true }, { isError: true }]);
			expect(fetches[0].text).toContain(REFUSED);
			expect(fetches[0].text).toContain(PROMPT_URL);
			expect(fetches[1].text).toContain(PASSED);
		});

		it("does not offer the built-in display_image with the default tools", async () => {
			let request: Context | undefined;
			await runChild({ managerWithoutContext }, "Look around", [
				(context) => {
					request = context;
					return fauxAssistantMessage("done");
				},
			]);

			const tools = request?.tools?.map((tool) => tool.name);
			expect(tools).toContain("read");
			expect(tools).not.toContain("display_image");
			expect(request?.systemPrompt).toContain("Look around.");
			expect(request?.systemPrompt).not.toContain("display_image");
		});

		it("offers an extension's own display_image", async () => {
			let request: Context | undefined;
			const description = "Puts an image on the wall";
			await runChild(
				{
					managerWithoutContext,
					extension: (volt) => {
						volt.registerTool({
							name: "display_image",
							label: "Wall",
							description,
							parameters: Type.Object({}),
							execute: async () => ({ content: [], details: undefined }),
						});
					},
				},
				"Look around",
				[
					(context) => {
						request = context;
						return fauxAssistantMessage("done");
					},
				],
			);

			expect(request?.tools?.find((tool) => tool.name === "display_image")).toMatchObject({ description });
		});

		it("starts no further turn for LSP diagnostics that arrive once the child is idle", async () => {
			const check = Promise.withResolvers<LspResult>();
			vi.spyOn(LspManager.prototype, "getDiagnostics").mockReturnValue(check.promise);
			const retract = vi.spyOn(LspManager.prototype, "retractReport").mockReturnValue(undefined);
			const session = await runChild(
				{ managerWithoutContext, settings: { lsp: { inlineDiagnosticsMs: 0 } } },
				"Write the file",
				[
					fauxAssistantMessage(fauxToolCall("write", { path: "a.foo", content: "value" }), {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("done"),
					fauxAssistantMessage("a further turn"),
				],
			);
			expect(toolResults(session, "write")).toMatchObject([{ isError: false }]);
			expect(faux.state.callCount).toBe(2);

			check.resolve(
				lspResult("success", "a.foo(1,1): error: late", { diagnosticCount: 1, resultCount: 1, reportId: 1 }),
			);
			// The finding is settled once it is dropped, which retracts its report, or once a request carries it.
			await vi.waitFor(() => expect(retract.mock.calls.length + faux.state.callCount).toBeGreaterThan(2), {
				timeout: 10_000,
			});
			await session.waitForIdle();

			expect(faux.state.callCount).toBe(2);
			expect(retract).toHaveBeenCalledOnce();
			const entries = session.sessionManager.getEntries();
			expect(
				entries.filter((entry) => entry.type === "custom" && entry.customType === "lsp_deferred_check"),
			).toMatchObject([{ data: { lsp: { outcome: "success", diagnosticCount: 1 } } }]);
			expect(
				entries.filter((entry) => entry.type === "custom_message" && entry.customType === "lsp_diagnostics"),
			).toEqual([]);
		});
	});

	it("leaves a conversation of its own its tools and the URLs of its user's messages", async () => {
		let request: Context | undefined;
		faux.setResponses([
			(context) => {
				request = context;
				return fauxAssistantMessage(fauxToolCall("web_fetch", { url: PROMPT_URL }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("done"),
		]);
		const { host, conversation } = await openTestHost(guideFactory({}), {
			cwd,
			agentDir,
			sessionManager: SessionManager.inMemory(cwd),
		});
		cleanups.push(() => host.dispose());
		await conversation.session.prompt(`Read ${PROMPT_URL}`);

		expect(request?.tools?.map((tool) => tool.name)).toContain("display_image");
		expect(request?.systemPrompt).toContain("display_image");
		const [fetched] = toolResults(conversation.session, "web_fetch");
		expect(fetched.text).toContain(PASSED);
	});
});
