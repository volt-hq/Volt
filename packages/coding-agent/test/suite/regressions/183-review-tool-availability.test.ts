/**
 * #183: `/review tools` offered every tool of the conversation but the workspace file tools, though a review's
 * passes run in sessions of their own that have only extension tools and the built-ins they create. The host now
 * marks the tools a review can be given, and the terminal's picker and its saved names follow it. A review started
 * by a client's `review` intent or an extension's `ctx.reviews.start` is refused the other tools by name.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getModel } from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLoopbackClient } from "../../../src/client/protocol-client.ts";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import type { ExtensionContext, ToolDefinition } from "../../../src/core/extensions/index.ts";
import {
	createEmptyMcpMergedConfig,
	finalizeMcpConfig,
	mergeMcpConfigFile,
	sourceForMcpConfigPath,
} from "../../../src/core/mcp/config.ts";
import { McpManager } from "../../../src/core/mcp/manager.ts";
import { McpMetadataCache } from "../../../src/core/mcp/metadata-cache.ts";
import { McpOutputStore } from "../../../src/core/mcp/output-store.ts";
import type { McpClientConnection } from "../../../src/core/mcp/types.ts";
import { DefaultResourceLoader } from "../../../src/core/resource-loader.ts";
import { isReviewableTool } from "../../../src/core/review-tool-policy.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { createSyntheticSourceInfo } from "../../../src/core/source-info.ts";
import type { SubagentDefinition } from "../../../src/core/subagents/index.ts";
import { NATIVE_PLAN_TOOL_NAMES } from "../../../src/core/tools/planning.ts";
import type { SubagentToolManager } from "../../../src/core/tools/subagent.ts";
import { allToolNames } from "../../../src/core/tools/tool-names.ts";
import { gitFixture } from "../../utilities/git-fixture.ts";
import { getMessageText } from "../harness.ts";
import { createHostHarness } from "../host-harness.ts";
import { createTuiHarness, type TuiHarnessOptions, waitForScreen } from "../tui-harness.ts";

const SDK_TOOL = "sdk_deploy";

const scoutPath = join(tmpdir(), "volt-183-agents", "scout.md");
const scout: SubagentDefinition = {
	name: "scout",
	description: "scout description",
	systemPrompt: "scout system prompt",
	source: "project",
	sourceInfo: createSyntheticSourceInfo(scoutPath, { source: "local", scope: "project" }),
	filePath: scoutPath,
};

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

function tool(name: string, run: () => string = () => name): ToolDefinition {
	return {
		name,
		label: name,
		description: `Test tool ${name}`,
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: run() }], details: {} }),
	};
}

/** A repository with one commit and an uncommitted change. */
const reviewRepository = gitFixture((cwd) => {
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, stdio: "pipe" });
	mkdirSync(join(cwd, "src"), { recursive: true });
	git("init", "--initial-branch=main");
	git("config", "user.email", "review@example.com");
	git("config", "user.name", "Review Test");
	git("config", "commit.gpgsign", "false");
	// The harness keeps its session database in the working directory.
	writeFileSync(join(cwd, ".gitignore"), "sessions/\n");
	writeFileSync(join(cwd, "src", "value.ts"), "export const value = 1;\n");
	git("add", ".");
	git("commit", "-m", "Add the value");
	writeFileSync(join(cwd, "src", "value.ts"), "export const value = 2;\n");
}, "sessions");

const noCandidates = () =>
	fauxAssistantMessage(
		fauxToolCall("report_review_candidates", { summary: "No candidates.", candidates: [], limitations: [] }),
		{ stopReason: "toolUse" },
	);

const nothingToVerify = () =>
	fauxAssistantMessage(
		fauxToolCall("report_review_verification", {
			summary: "Nothing to verify.",
			assessment: "complete",
			decisions: [],
			priorFindingDecisions: [],
			limitations: [],
		}),
		{ stopReason: "toolUse" },
	);

describe("the tools the host marks as reviewable", () => {
	/** A manager whose one server offers `read_note` as a direct tool. */
	async function createMcpManager(agentDir: string): Promise<McpManager> {
		const merged = createEmptyMcpMergedConfig();
		mergeMcpConfigFile(
			merged,
			{ servers: { fake: { command: "fake-mcp", directTools: ["read_note"] } } },
			sourceForMcpConfigPath(join(agentDir, "mcp.json"), {
				scope: "user",
				label: "test",
				precedence: 1,
				shared: false,
			}),
		);
		const manager = new McpManager({
			config: finalizeMcpConfig(merged),
			clientFactory: {
				connect: async () =>
					({
						getServerVersion: () => ({ name: "fake", version: "1.0.0" }),
						listTools: async () => ({
							tools: [{ name: "read_note", description: "read_note", inputSchema: { type: "object" } }],
						}),
						listResources: async () => ({ resources: [] }),
						readResource: async () => ({ contents: [] }),
						listPrompts: async () => ({ prompts: [] }),
						getPrompt: async () => ({ messages: [] }),
						callTool: async () => ({ content: [] }),
						close: async () => undefined,
					}) as McpClientConnection,
			},
			metadataCache: new McpMetadataCache({ agentDir }),
			outputStore: new McpOutputStore({ agentDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
		});
		await manager.connectServer("fake");
		return manager;
	}

	async function createSession(): Promise<AgentSession> {
		const tempDir = mkdtempSync(join(tmpdir(), "volt-183-"));
		cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
		const agentDir = join(tempDir, "agent");
		mkdirSync(agentDir);
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey("openai-codex", "codex-key");
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			extensionFactories: [
				{
					manifest: { id: "notes", displayName: "Notes" },
					factory: (volt) => {
						for (const name of ["review_note", "bash", "read", "image_gen", "replay_regression"]) {
							volt.registerTool(tool(name));
						}
					},
				},
			],
		});
		await resourceLoader.reload();
		const subagentToolManager: SubagentToolManager = {
			getDefinition: () => {
				throw new Error("No subagent runs here");
			},
			startByName: async () => {
				throw new Error("No subagent runs here");
			},
		};
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			// Codex models are the ones image_gen is offered with.
			model: getModel("openai-codex", "gpt-6.1-sol")!,
			authStorage,
			settingsManager,
			sessionManager: SessionManager.inMemory(tempDir),
			resourceLoader,
			mcpManager: await createMcpManager(agentDir),
			subagentToolManager,
			customTools: [tool(SDK_TOOL), tool("web_fetch")],
		});
		cleanups.push(async () => {
			session.dispose();
			await session.waitForClosed();
		});
		return session;
	}

	it("are the ones its isolated sessions have: bash, extension tools, and no other session's tools", async () => {
		const session = await createSession();
		// The conversation has them, so it is the rule that leaves them out.
		expect(session.getAllTools().map(({ name }) => name)).toEqual(
			expect.arrayContaining([
				"mcp",
				"mcp__fake__read_note",
				"subagent",
				"worktree",
				"image_gen",
				"display_image",
				"read",
				"replay_regression",
				"web_fetch",
				SDK_TOOL,
			]),
		);
		expect(session.reviewableToolNames().sort()).toEqual([
			"bash",
			"inspect",
			"jobs",
			"lsp",
			"review_note",
			"run_code",
			"web_search",
		]);
	});

	it("are few of Volt's own, and none defined by neither Volt nor an extension", () => {
		const own = [...allToolNames, ...NATIVE_PLAN_TOOL_NAMES];
		expect(own.filter((name) => isReviewableTool(name, "volt")).sort()).toEqual([
			"bash",
			"inspect",
			"jobs",
			"lsp",
			"run_code",
			"web_fetch",
			"web_search",
		]);
		expect(isReviewableTool("bash", "other")).toBe(false);
	});
});

describe("a review given an extension's version of bash", () => {
	it("runs the extension's definition", async () => {
		const marker = "bash from the extension";
		let calls = 0;
		const harness = await createHostHarness({
			extension: (volt) => {
				volt.registerTool(
					tool("bash", () => {
						calls++;
						return marker;
					}),
				);
			},
		});
		cleanups.push(() => harness.cleanup());
		const conversation = await harness.openStartup();
		reviewRepository(conversation.cwd);
		const client = await createLoopbackClient(harness.host, conversation, { anchor: false });
		cleanups.push(() => client.stop());
		let results: string[] = [];
		harness.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", {}), { stopReason: "toolUse" }),
			(context) => {
				results = context.messages.filter(({ role }) => role === "toolResult").map(getMessageText);
				return noCandidates();
			},
			nothingToVerify(),
		]);

		const accepted = await client.intent("review", { target: "uncommitted", tools: ["bash"] });
		const workId = accepted.result!.workId!;
		await conversation.work.settled(workId);

		expect(conversation.session.work.get(workId)).toMatchObject({ kind: "review", outcome: "completed" });
		expect(calls).toBe(1);
		expect(results).toEqual([marker]);
	});
});

describe("a review started with tools it cannot use", () => {
	const refused = ["subagent", "worktree", "request_user_input", "read", "mcp", SDK_TOOL];

	/** A conversation that has the refused tools, with a change to review, a client, and an extension's context. */
	async function setup() {
		let extension: ExtensionContext | undefined;
		const harness = await createHostHarness({
			customTools: [tool(SDK_TOOL)],
			subagents: [scout],
			permissions: ["exec"],
			extension: (volt) => {
				volt.on("session_start", (_event, ctx) => {
					extension = ctx;
				});
			},
			// The working directory is the agent directory too. A lazy server starts no process.
			beforeCreate: (sessionManager) =>
				writeFileSync(
					join(sessionManager.getCwd(), "mcp.json"),
					JSON.stringify({ servers: { unused: { command: "unused-mcp-server", lifecycle: "lazy" } } }),
				),
		});
		cleanups.push(() => harness.cleanup());
		const conversation = await harness.openStartup();
		reviewRepository(conversation.cwd);
		// A conversation offers request_user_input only while a client answers it.
		const client = await createLoopbackClient(harness.host, conversation, {
			anchor: false,
			hostRequests: ["user_input"],
		});
		cleanups.push(() => client.stop());
		const { session } = conversation;
		// The conversation has them, so it is the review that is refused them.
		expect(session.getAllTools().map(({ name }) => name)).toEqual(expect.arrayContaining(refused));
		return {
			client,
			extension: extension!,
			reviews: () => session.work.list().filter(({ kind }) => kind === "review"),
		};
	}

	it("is refused them by name through the review intent, before anything starts", async () => {
		const { client, reviews } = await setup();
		await expect(
			client.intent("review", { target: "uncommitted", tools: ["bash", ...refused] }),
		).rejects.toMatchObject({
			reason: { code: "invalid_input", message: `Not available to reviews: ${refused.join(", ")}` },
		});
		expect(reviews()).toEqual([]);
	});

	it("is refused them by name through ctx.reviews.start, before anything starts", async () => {
		const { extension, reviews } = await setup();
		await expect(
			extension.reviews.start({ target: { kind: "uncommitted" }, tools: ["bash", ...refused] }),
		).rejects.toMatchObject({
			message: `ctx.reviews.start: Not available to reviews: ${refused.join(", ")}`,
		});
		expect(reviews()).toEqual([]);
	});
});

describe("the terminal's review tools", () => {
	async function start(options: TuiHarnessOptions = {}) {
		const harness = await createTuiHarness({
			extension: (volt) => volt.registerTool(tool("review_note")),
			customTools: [tool(SDK_TOOL)],
			subagents: [scout],
			...options,
			globalSettings: { theme: "dark", quietStartup: true, lsp: { enabled: false }, ...options.globalSettings },
		});
		cleanups.push(() => harness.cleanup());
		// Enough rows for the whole list.
		return { harness, tui: await harness.startMode({ columns: 110, rows: 60 }) };
	}

	it("are, in the picker, the ones the host marks as reviewable", async () => {
		const { tui } = await start();
		const { tools } = await tui.store.client.query("tools");
		const refused = ["subagent", "worktree", "request_user_input", "display_image", "read", SDK_TOOL];
		// The conversation has them, so it is the host's mark that leaves them out.
		expect(tools.map(({ name }) => name)).toEqual(expect.arrayContaining(refused));

		await tui.submit("/review tools");
		const screen = await waitForScreen(tui, "Settings › Auxiliary Review Tools", "[ Space Toggle ]");
		const reviewable = tools.filter((candidate) => candidate.reviewable).map(({ name }) => name);
		expect(screen).toContain(` 0 of ${reviewable.length} selected `);
		const listed = [...screen.matchAll(/\[[ x]\] (\S+)/g)].map(([, name]) => name);
		expect(listed).toEqual(expect.arrayContaining(["bash", "review_note"]));
		for (const name of refused) expect(listed).not.toContain(name);
		expect(listed).toEqual(reviewable);
	});

	it("leave out a saved name a review cannot use, and say which", async () => {
		const { harness, tui } = await start({ globalSettings: { reviewTools: ["bash", SDK_TOOL] } });
		reviewRepository(harness.tempDir);
		const discovery = Promise.withResolvers<void>();
		// Released when an assertion fails too, or closing the host waits for the review.
		cleanups.push(() => discovery.resolve());
		harness.faux.setResponses([
			async () => {
				await discovery.promise;
				return noCandidates();
			},
			nothingToVerify(),
		]);
		const intent = vi.spyOn(tui.store.client, "intent");

		await tui.submit("/review uncommitted");
		// The command opens the Review screen on the review it started: the warning is in the conversation behind it.
		(tui.mode as unknown as { reviewScreen?: { dismiss(): void } }).reviewScreen?.dismiss();
		await waitForScreen(tui, `Not available to reviews, left out: ${SDK_TOOL}`);
		expect(intent).toHaveBeenCalledWith(
			"review",
			expect.objectContaining({ target: "uncommitted", tools: ["bash"] }),
		);

		const review = harness.startup.session.work.list().find(({ kind }) => kind === "review");
		expect(review).toBeDefined();
		discovery.resolve();
		await harness.startup.work.settled(review!.workId);
		expect(harness.startup.session.work.get(review!.workId)).toMatchObject({ outcome: "completed" });
	});
});
