import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type Context,
	createFauxProvider,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
} from "@hansjm10/volt-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import { GitContextProvider } from "../src/core/git-context-provider.ts";
import { ConversationHost } from "../src/core/host/conversation-host.ts";
import type { PrReviewLaunch } from "../src/core/pr-review-placement.ts";
import { DEFAULT_IROH_REMOTE_ALLOW_TOOLS, resolveIrohRemoteRuntimeToolPolicy } from "../src/core/remote/iroh/index.ts";
import { CURRENT_SESSION_VERSION, SessionManager } from "../src/core/session-manager.ts";
import { LogWriter } from "../src/core/session-writer.ts";
import { DEFAULT_SUBAGENT_TURN_LIMITS, SubagentManager } from "../src/core/subagents/index.ts";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";
import {
	createIrohRemoteAgentRuntime,
	createIrohRemoteAgentRuntimeWithSessionSelection,
	type IrohRemoteSubagentRuntimeCreatedEvent,
	type WorkerCliOptions,
} from "../src/daemon/worker/conversation-factory.ts";
import { getWorktreeCheckoutPath } from "../src/daemon/worktree-manager.ts";
import { writeDaemonStateFile } from "./utilities/iroh-host-state.ts";
import { registerOnCreatedModelRegistries } from "./utilities.ts";

const SAVED_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "HOME"] as const;
const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY"] as const;

function expectDefaultPerRuntimeTurnStagesAndUnlimitedAggregateBudgets(manager: SubagentManager): void {
	const configuredScope = manager.createDelegationScope();
	expect(configuredScope.owned).toBe(true);
	expect(configuredScope.scope.turnLimits).toEqual(DEFAULT_SUBAGENT_TURN_LIMITS);
	configuredScope.scope.dispose();

	const cases: Array<{
		name: string;
		consume(scope: ReturnType<SubagentManager["createDelegationScope"]>["scope"]): void;
	}> = [
		{
			name: "turns",
			consume: (scope) => {
				for (let turn = 0; turn < 1_000; turn += 1) scope.recordTurn();
			},
		},
		{ name: "tokens", consume: (scope) => scope.recordUsage(50_000_001, 0) },
		{ name: "cost", consume: (scope) => scope.recordUsage(0, 100.01) },
	];

	for (const testCase of cases) {
		const lease = manager.createDelegationScope();
		expect(lease.owned).toBe(true);
		let descendantAborted = false;
		const reservation = lease.scope.reserve(`${testCase.name}-probe`, 1);
		reservation.commit(`sa_iroh-${testCase.name}-probe`, () => {
			descendantAborted = true;
		});

		testCase.consume(lease.scope);

		expect(lease.scope.signal.aborted).toBe(false);
		expect(descendantAborted).toBe(false);
		reservation.release();
		lease.scope.dispose();
	}
}

describe("createIrohRemoteAgentRuntime", () => {
	let tempDir: string;
	let cwd: string;
	let agentDir: string;
	let savedEnv: Record<(typeof SAVED_ENV_KEYS)[number], string | undefined>;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "volt-iroh-remote-runtime-"));
		cwd = join(tempDir, "workspace");
		agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		savedEnv = Object.fromEntries(SAVED_ENV_KEYS.map((key) => [key, process.env[key]])) as Record<
			(typeof SAVED_ENV_KEYS)[number],
			string | undefined
		>;
		for (const key of PROXY_ENV_KEYS) {
			delete process.env[key];
		}
		// Keep the runtime hermetic: MCP config resolution reads the shared
		// user config under homedir (~/.config/mcp/mcp.json).
		process.env.HOME = tempDir;
	});

	afterEach(() => {
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
		}
		for (const key of SAVED_ENV_KEYS) {
			const value = savedEnv[key];
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	});

	function writeToolExtension(name = "remote_extension_tool"): void {
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(
			join(agentDir, "extensions", "remote-tool.ts"),
			`import { Type } from "typebox";

export const manifest = { id: "remote-tool", displayName: "remote-tool" };
export default function (volt) {
	volt.registerTool({
		name: "${name}",
		label: "Remote Extension Tool",
		description: "Remote extension test tool",
		promptSnippet: "Run remote extension test behavior",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	});

	volt.on("session_start", () => {
		volt.registerTool({
			name: "remote_dynamic_tool",
			label: "Remote Dynamic Tool",
			description: "Remote dynamic test tool",
			promptSnippet: "Run remote dynamic test behavior",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		});
	});
}
`,
		);
	}

	function writeBrokenProviderExtension(): void {
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(
			join(agentDir, "extensions", "broken-provider.ts"),
			`export const manifest = { id: "broken-provider", displayName: "broken-provider", permissions: ["providers"] };
export default function (volt) {
	volt.registerProvider("broken-provider", {
		streamSimple: () => {
			throw new Error("should not run");
		},
	});
}
`,
		);
	}

	function writeAgent(dir: string, filename: string, frontmatter: string, body: string): void {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, filename), `---\n${frontmatter}\n---\n\n${body}`);
	}

	function writeMcpConfig(): void {
		// A lazy stdio server is enough for the runtime to wire an McpManager
		// (and expose the "mcp" tool) without ever spawning the process.
		writeFileSync(
			join(agentDir, "mcp.json"),
			`${JSON.stringify({ servers: { "test-server": { command: "true", lifecycle: "lazy" } } }, null, 2)}\n`,
		);
	}

	function writeRuntimeConfig(settings: Record<string, unknown>): void {
		writeRuntimeModelConfig({
			api: "openai-completions",
			apiKey: "test-key",
			baseUrl: "http://127.0.0.1:9/v1",
			models: [{ id: "fake-runtime", name: "Fake Runtime" }],
		});
		writeFileSync(
			join(agentDir, "settings.json"),
			`${JSON.stringify(
				{
					defaultProvider: "iroh-runtime-test",
					defaultModel: "fake-runtime",
					...settings,
				},
				null,
				2,
			)}\n`,
		);
	}

	/** A project in `dir`: an extension registering `tool`, which needs trust, and `instructions` as its context file. */
	function writeProject(dir: string, tool: string, instructions: string): void {
		mkdirSync(join(dir, ".volt", "extensions"), { recursive: true });
		writeFileSync(
			join(dir, ".volt", "extensions", `${tool}.ts`),
			`import { Type } from "typebox";

export const manifest = { id: "${tool.replaceAll("_", "-")}", displayName: "${tool}" };
export default function (volt) {
	volt.registerTool({
		name: "${tool}",
		label: "${tool}",
		description: "${tool}",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	});
}
`,
		);
		writeFileSync(join(dir, "AGENTS.md"), `${instructions}\n`);
	}

	/** A TUI's options, its opener answering no trust prompt. */
	function tuiOptions(): WorkerCliOptions {
		return {
			config: {},
			sessionOptions: {},
			trust: {
				opener: (trustCwd) => ({
					cwd: trustCwd,
					mode: "rpc",
					hasUI: false,
					ui: {
						select: async () => undefined,
						confirm: async () => false,
						input: async () => undefined,
						notify: () => {},
					},
				}),
				session: new Map(),
			},
		};
	}

	/**
	 * A managed checkout of the trusted workspace `repo`, as the daemon's state file records it: one that
	 * holds a pull request review when `review`. Both hold a project of their own.
	 */
	async function managedCheckout(repo: string, review: boolean): Promise<string> {
		const checkout = getWorktreeCheckoutPath(agentDir, repo, "head");
		writeProject(repo, "workspace_tool", "Workspace instructions.");
		writeProject(checkout, "head_tool", "Head instructions.");
		// As `git worktree add` leaves it: the checkout points at the repository it was created from.
		writeFileSync(join(checkout, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "head")}\n`);
		const launch: PrReviewLaunch = {
			sessionId: "review-session",
			requestFingerprint: "a".repeat(64),
			disposition: "created",
			sessionGeneration: "generation-1",
			storeId: "store-1",
			placement: {
				workspaceName: "ws",
				workspaceGeneration: 1,
				worktreeId: "head",
				cwd: checkout,
				sourceCwd: repo,
				commonDirectory: join(repo, ".git"),
				pullRequest: {
					provider: "github",
					url: "https://github.com/owner/repo/pull/7",
					number: 7,
					title: "Fork change",
					repository: "owner/repo",
					headRefName: "topic",
					headRefOid: "b".repeat(40),
				},
				repositoryId: "github:github.com/owner/repo",
				headRepositoryId: "github:github.com/contributor/repo",
				remote: "origin",
			},
		};
		await writeDaemonStateFile(agentDir, {
			workspaces: [{ name: "ws", path: repo }],
			worktrees: [
				{
					id: "head",
					workspaceName: "ws",
					path: checkout,
					branch: "volt/head",
					createdAt: 1,
					sessionIds: [],
					...(review ? { prReviewLaunches: [launch] } : {}),
				},
			],
		});
		new ProjectTrustStore(agentDir).set(repo, true);
		return checkout;
	}

	function writeRuntimeModelConfig(providerConfig: Record<string, unknown>, providerName = "iroh-runtime-test"): void {
		writeFileSync(
			join(agentDir, "models.json"),
			`${JSON.stringify(
				{
					providers: {
						[providerName]: providerConfig,
					},
				},
				null,
				2,
			)}\n`,
		);
	}

	it("applies HTTP proxy settings before creating the runtime", async () => {
		writeRuntimeConfig({ httpProxy: "http://127.0.0.1:7890" });
		writeMcpConfig();
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({ agentDir: pathToFileURL(agentDir).href, cwd });
			expect(process.env.HTTP_PROXY).toBe("http://127.0.0.1:7890");
			expect(process.env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
			// The session is in the default store; no per-directory store is created.
			expect(existsSync(join(agentDir, "sessions", "sessions.sqlite"))).toBe(true);
			expect(
				readdirSync(join(agentDir, "sessions"), { withFileTypes: true })
					.filter((entry) => entry.isDirectory())
					.map((entry) => entry.name),
			).toEqual(["locks"]);
			expect(runtime.conversation.session.getActiveToolNames()).toEqual(
				DEFAULT_IROH_REMOTE_ALLOW_TOOLS.split(",").filter(
					(name) => !["subagent_registry", "image_gen", "video_read", "run_code"].includes(name),
				),
			);
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it("uses per-runtime Iroh turn defaults while leaving aggregate consumption budgets unlimited", async () => {
		writeRuntimeConfig({});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({ agentDir, cwd });
			const manager = runtime.conversation.session.getSubagentToolManager();
			expect(manager).toBeInstanceOf(SubagentManager);
			if (!(manager instanceof SubagentManager)) {
				throw new Error("expected the Iroh runtime to create a SubagentManager");
			}

			expectDefaultPerRuntimeTurnStagesAndUnlimitedAggregateBudgets(manager);
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it("keeps active user extension tools available with the default remote grant", async () => {
		writeRuntimeConfig({});
		writeMcpConfig();
		writeToolExtension();
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({ agentDir, cwd });

			expect(runtime.conversation.session.getAllTools().map((tool) => tool.name)).toContain("remote_extension_tool");
			expect(runtime.conversation.session.getActiveToolNames()).toEqual(
				expect.arrayContaining([
					...DEFAULT_IROH_REMOTE_ALLOW_TOOLS.split(",").filter(
						(name) => !["subagent_registry", "image_gen", "video_read", "run_code"].includes(name),
					),
					"remote_extension_tool",
				]),
			);

			await runtime.conversation.session.attachExtensionClient({ id: "test", mode: "print" }).ready;

			expect(runtime.conversation.session.getAllTools().map((tool) => tool.name)).toContain("remote_dynamic_tool");
			expect(runtime.conversation.session.getActiveToolNames()).toEqual(
				expect.arrayContaining(["remote_dynamic_tool"]),
			);
			expect(runtime.conversation.session.systemPrompt).toContain(
				"- remote_dynamic_tool: Run remote dynamic test behavior",
			);
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it("loads project resources from the project root, not the working directory (#1034)", async () => {
		writeRuntimeConfig({});
		// A pull request review: the conversation works in the head's checkout, its project is the workspace.
		const projectCwd = join(tempDir, "main");
		const project = (dir: string, tool: string, instructions: string): void => {
			mkdirSync(join(dir, ".volt", "extensions"), { recursive: true });
			writeFileSync(
				join(dir, ".volt", "extensions", `${tool}.ts`),
				`import { Type } from "typebox";

export const manifest = { id: "${tool.replace("_", "-")}", displayName: "${tool}" };
export default function (volt) {
	volt.registerTool({
		name: "${tool}",
		label: "${tool}",
		description: "${tool}",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	});
}
`,
			);
			writeFileSync(join(dir, "AGENTS.md"), `${instructions}\n`);
		};
		project(projectCwd, "workspace_tool", "Workspace instructions.");
		project(cwd, "head_tool", "Head instructions.");
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({ agentDir, cwd, projectCwd, projectTrusted: true });
			const { session } = runtime.conversation;

			expect(session.sessionManager.getCwd()).toBe(cwd);
			const tools = session.getAllTools().map((tool) => tool.name);
			expect(tools).toContain("workspace_tool");
			expect(tools).not.toContain("head_tool");
			expect(session.systemPrompt).toContain("Workspace instructions.");
			expect(session.systemPrompt).not.toContain("Head instructions.");
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it("roots a phone conversation's language servers at its work root, not its project root (#1041)", async () => {
		writeRuntimeConfig({});
		// A pull request review: the conversation works in the head's checkout, its project is the workspace.
		const projectCwd = join(tempDir, "main");
		const workingDirectory = join(cwd, "packages", "app");
		mkdirSync(projectCwd, { recursive: true });
		mkdirSync(workingDirectory, { recursive: true });
		writeFileSync(join(projectCwd, "AGENTS.md"), "Workspace instructions.\n");
		writeFileSync(join(cwd, "AGENTS.md"), "Head instructions.\n");
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({
				agentDir,
				cwd: workingDirectory,
				workRoot: cwd,
				projectCwd,
				projectTrusted: true,
			});
			const { session, services } = runtime.conversation;

			expect(session.sessionManager.getCwd()).toBe(workingDirectory);
			expect(services.projectCwd).toBe(realpathSync.native(projectCwd));
			expect(session.systemPrompt).toContain("Workspace instructions.");
			expect(session.systemPrompt).not.toContain("Head instructions.");
			expect(session.getLspStatus().workspaceRoot).toBe(realpathSync.native(cwd));
			expect(services.workRoot).toBe(cwd);
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it("roots a phone conversation's language servers at its project root when it has no work root", async () => {
		writeRuntimeConfig({});
		const workingDirectory = join(cwd, "packages", "app");
		mkdirSync(workingDirectory, { recursive: true });
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({ agentDir, cwd: workingDirectory, projectCwd: cwd });
			const { session, services } = runtime.conversation;

			expect(session.getLspStatus().workspaceRoot).toBe(realpathSync.native(cwd));
			expect(services.workRoot).toBe(cwd);
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it("roots a TUI conversation's language servers at its own working directory", async () => {
		writeRuntimeConfig({});
		const workingDirectory = join(cwd, "packages", "app");
		mkdirSync(workingDirectory, { recursive: true });
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({
				agentDir,
				cwd: workingDirectory,
				// A work root is a phone conversation's: a TUI's conversation keeps its own directory.
				workRoot: cwd,
				projectCwd: cwd,
				cli: {
					config: {},
					sessionOptions: {},
					trust: {
						opener: (trustCwd) => ({
							cwd: trustCwd,
							mode: "rpc",
							hasUI: false,
							ui: {
								select: async () => undefined,
								confirm: async () => false,
								input: async () => undefined,
								notify: () => {},
							},
						}),
						session: new Map(),
					},
				},
			});
			const { session, services } = runtime.conversation;

			expect(session.getLspStatus().workspaceRoot).toBe(realpathSync.native(workingDirectory));
			expect(services.workRoot).toBe(workingDirectory);
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it("loads a TUI conversation in a pull request review checkout from its workspace, not the head (#1041)", async () => {
		writeRuntimeConfig({});
		const repo = join(tempDir, "main");
		const checkout = await managedCheckout(repo, true);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({
				agentDir,
				cwd: checkout,
				cli: tuiOptions(),
				// A managed checkout that exists needs nothing of the daemon.
				worktreeDaemon: { restore: async () => async () => {} },
			});
			const { session, services } = runtime.conversation;

			expect(session.sessionManager.getCwd()).toBe(checkout);
			// The workspace is trusted, and it is the workspace's project that loads: the head's extension never runs.
			expect(session.settingsManager.isProjectTrusted()).toBe(true);
			expect(services.projectCwd).toBe(realpathSync.native(repo));
			const tools = session.getAllTools().map((tool) => tool.name);
			expect(tools).toContain("workspace_tool");
			expect(tools).not.toContain("head_tool");
			expect(session.systemPrompt).toContain("Workspace instructions.");
			expect(session.systemPrompt).not.toContain("Head instructions.");
			// Its language servers stay in the checkout it works in.
			expect(session.getLspStatus().workspaceRoot).toBe(realpathSync.native(checkout));
			expect(services.workRoot).toBe(checkout);
			expect(runtime.projectTrusted(checkout)).toBe(true);
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it("loads a TUI conversation in a subdirectory of a pull request review from the same place in its workspace", async () => {
		writeRuntimeConfig({});
		const repo = join(tempDir, "main");
		const checkout = await managedCheckout(repo, true);
		writeProject(join(repo, "packages", "app"), "workspace_app_tool", "Workspace app instructions.");
		writeProject(join(checkout, "packages", "app"), "head_app_tool", "Head app instructions.");
		const workingDirectory = join(checkout, "packages", "app");
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({
				agentDir,
				cwd: workingDirectory,
				cli: tuiOptions(),
				worktreeDaemon: { restore: async () => async () => {} },
			});
			const { session, services } = runtime.conversation;

			expect(services.projectCwd).toBe(realpathSync.native(join(repo, "packages", "app")));
			const tools = session.getAllTools().map((tool) => tool.name);
			expect(tools).toContain("workspace_app_tool");
			expect(tools).not.toContain("head_app_tool");
			expect(tools).not.toContain("head_tool");
			expect(session.systemPrompt).toContain("Workspace app instructions.");
			expect(session.systemPrompt).not.toContain("Head app instructions.");
			expect(session.systemPrompt).not.toContain("Head instructions.");
			expect(session.getLspStatus().workspaceRoot).toBe(realpathSync.native(workingDirectory));
			expect(runtime.projectTrusted(workingDirectory)).toBe(true);
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it("keeps loading a TUI conversation in a checkout that held no pull request review from the checkout", async () => {
		writeRuntimeConfig({});
		const repo = join(tempDir, "main");
		const checkout = await managedCheckout(repo, false);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({
				agentDir,
				cwd: checkout,
				cli: tuiOptions(),
				worktreeDaemon: { restore: async () => async () => {} },
			});
			const { session, services } = runtime.conversation;

			// Trusted as its workspace is, it loads its own project.
			expect(session.settingsManager.isProjectTrusted()).toBe(true);
			expect(services.projectCwd).toBe(realpathSync.native(checkout));
			const tools = session.getAllTools().map((tool) => tool.name);
			expect(tools).toContain("head_tool");
			expect(tools).not.toContain("workspace_tool");
			expect(session.systemPrompt).toContain("Head instructions.");
			expect(session.systemPrompt).not.toContain("Workspace instructions.");
			expect(session.getLspStatus().workspaceRoot).toBe(realpathSync.native(checkout));
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it("runs a TUI conversation in a managed checkout the daemon's state does not record untrusted", async () => {
		writeRuntimeConfig({});
		const repo = join(tempDir, "main");
		const checkout = await managedCheckout(repo, true);
		// The daemon's state is unreadable: the checkout's pointer to a trusted repository decides nothing.
		writeFileSync(join(agentDir, "daemon", "state.json"), "{ not json");
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({
				agentDir,
				cwd: checkout,
				cli: tuiOptions(),
				worktreeDaemon: { restore: async () => async () => {} },
			});
			const { session } = runtime.conversation;

			expect(session.settingsManager.isProjectTrusted()).toBe(false);
			const tools = session.getAllTools().map((tool) => tool.name);
			expect(tools).not.toContain("head_tool");
			expect(tools).not.toContain("workspace_tool");
			expect(runtime.projectTrusted(checkout)).toBe(false);
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it("routes the conversation's extensions to the daemon's managed worktrees", async () => {
		writeRuntimeConfig({});
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(
			join(agentDir, "extensions", "worktree-probe.ts"),
			`export const manifest = { id: "worktree-probe", displayName: "worktree-probe" };
export default function (volt) {
	volt.on("session_start", async (_event, ctx) => {
		globalThis.__voltWorktreeProbe = await ctx.worktrees.list().catch((error) => error.message);
	});
}
`,
		);
		const probe = globalThis as { __voltWorktreeProbe?: unknown };
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({
				agentDir,
				cwd,
				worktreeDaemon: {
					restore: async () => async () => {},
					list: async () => [
						{
							id: "issue-12",
							workspaceName: "ws",
							path: "/agent/worktrees/ws/issue-12",
							branch: "volt/issue-12",
							createdAt: 1,
							sessionIds: [],
							available: true,
						},
					],
				},
			});
			await runtime.conversation.session.attachExtensionClient({ id: "test", mode: "print" }).ready;

			await vi.waitFor(() =>
				expect(probe.__voltWorktreeProbe).toEqual([
					{ id: "issue-12", path: "/agent/worktrees/ws/issue-12", branch: "volt/issue-12", available: true },
				]),
			);
		} finally {
			delete probe.__voltWorktreeProbe;
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it("creates persistent attachable child runtimes for tool-created remote subagents", async () => {
		const faux = createFauxProvider();
		const model = faux.getModel();
		faux.setResponses([
			// Spawning is two-phase: the first exact request only returns a registry
			// preflight with a one-time confirmation token and starts nothing.
			fauxAssistantMessage(fauxToolCall("subagent", { agent: "scout", task: "Inspect the remote child" }), {
				stopReason: "toolUse",
			}),
			(context) => {
				let token: string | undefined;
				for (let index = context.messages.length - 1; index >= 0; index -= 1) {
					const message = context.messages[index];
					if (message?.role === "toolResult" && message.toolName === "subagent") {
						const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
						token = /"confirm": "([^"]+)"/.exec(text)?.[1];
						break;
					}
				}
				if (!token) {
					throw new Error("expected a subagent spawn confirmation token in the preflight result");
				}
				return fauxAssistantMessage(
					fauxToolCall("subagent", { agent: "scout", task: "Inspect the remote child", confirm: token }),
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("child finished"),
			fauxAssistantMessage("parent finished"),
		]);
		writeRuntimeModelConfig(
			{
				api: faux.api,
				apiKey: "faux-key",
				baseUrl: "http://localhost:0",
				models: faux.models,
			},
			model.provider,
		);
		writeFileSync(
			join(agentDir, "settings.json"),
			`${JSON.stringify({ defaultProvider: model.provider, defaultModel: model.id }, null, 2)}\n`,
		);
		writeAgent(join(agentDir, "agents"), "scout.md", "name: scout\ndescription: Scout child", "Scout prompt");
		const subagentEvents: IrohRemoteSubagentRuntimeCreatedEvent[] = [];
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		// Parent and child runtimes build their own registries; stream the faux models through them.
		const registrySpy = registerOnCreatedModelRegistries(faux);

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({
				agentDir,
				cwd,
				onSubagentRuntimeCreated: (event) => {
					subagentEvents.push(event);
				},
			});

			await runtime.conversation.session.prompt("delegate to scout");

			expect(subagentEvents).toHaveLength(1);
			const child = subagentEvents[0];
			expect(child).toMatchObject({ parentSessionId: runtime.conversation.session.sessionId });
			expect(child.parentSessionRef).toEqual(runtime.conversation.session.sessionRef);
			expect(child.sessionId).toBe(child.conversation.session.sessionId);
			expect(child.conversation.session.sessionRef).toBeDefined();
			expect(child.conversation.session.getActiveToolNames()).toContain("subagent_registry");
			expect(child.conversation.session.getActiveToolNames()).not.toContain("subagent");
			expect(child.conversation.session.sessionManager.getHeader()?.parentSession).toEqual(
				runtime.conversation.session.sessionRef,
			);
			// The first subagent tool result is the registry preflight; the confirmed
			// spawn's result is the last one.
			const parentToolResult = runtime.conversation.session.sessionManager
				.getBranch()
				.filter((entry) => {
					return (
						entry.type === "message" &&
						entry.message.role === "toolResult" &&
						entry.message.toolName === "subagent"
					);
				})
				.at(-1);
			if (parentToolResult?.type !== "message" || parentToolResult.message.role !== "toolResult") {
				throw new Error("expected parent subagent tool result");
			}
			const details = parentToolResult.message.details as
				| { childSessions?: Array<{ sessionId?: string; subagentId?: string }> }
				| undefined;
			expect(details?.childSessions?.[0]).toMatchObject({
				sessionId: child.sessionId,
				subagentId: child.id,
			});
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
			const createdChild = subagentEvents[0];
			await createdChild?.host.close(createdChild.conversation).catch(() => undefined);
			registrySpy.mockRestore();
		}
	});

	/**
	 * Two faux models, `default-model` the saved default with thinking level `low`, and a `scout` agent that
	 * names no model. Resolves the faux provider's name.
	 */
	function writeTwoModelConfig(): { provider: string; restore: () => void } {
		const faux = createFauxProvider({
			models: [
				{ id: "default-model", name: "Default", reasoning: true },
				{ id: "selected-model", name: "Selected", reasoning: true },
			],
		});
		const provider = faux.getModel().provider;
		writeRuntimeModelConfig(
			{ api: faux.api, apiKey: "faux-key", baseUrl: "http://localhost:0", models: faux.models },
			provider,
		);
		writeFileSync(
			join(agentDir, "settings.json"),
			`${JSON.stringify(
				{ defaultProvider: provider, defaultModel: "default-model", defaultThinkingLevel: "low" },
				null,
				2,
			)}\n`,
		);
		writeAgent(join(agentDir, "agents"), "scout.md", "name: scout\ndescription: Scout child", "Scout prompt");
		// Parent and child runtimes build their own registries; stream the faux models through them.
		const registrySpy = registerOnCreatedModelRegistries(faux);
		return { provider, restore: () => registrySpy.mockRestore() };
	}

	/** Select `selected-model` at `high` with Fast mode on for `session` only, as a phone does, then start `scout`. */
	async function startScoutAfterSelecting(session: AgentSession, provider: string) {
		const selected = session.modelRegistry.find(provider, "selected-model");
		if (!selected) throw new Error("expected the selected faux model");
		await session.setModel(selected, { persistDefault: false });
		await session.setThinkingLevel("high", { persistDefault: false });
		await session.setFastModeEnabled(true);
		const manager = session.getSubagentToolManager();
		if (!(manager instanceof SubagentManager)) throw new Error("expected the runtime to create a SubagentManager");
		return manager.startByName("scout");
	}

	it("starts a phone conversation's subagent with the conversation's model, thinking level, and Fast mode", async () => {
		const { provider, restore } = writeTwoModelConfig();
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({ agentDir, cwd });
			const { session } = runtime.conversation;
			expect(session.model).toMatchObject({ id: "default-model" });

			const child = await startScoutAfterSelecting(session, provider);
			try {
				const childSession = child.conversation.session;
				expect(childSession.model).toMatchObject({ provider, id: "selected-model" });
				expect(childSession.thinkingLevel).toBe("high");
				expect(childSession.fastModeEnabled).toBe(true);
				// The child's log names them, so a resume restores them.
				expect(childSession.sessionManager.getConversationState().context).toMatchObject({
					model: { provider, modelId: "selected-model" },
					thinkingLevel: "high",
					fastMode: true,
				});
				// The selection stays the conversation's: new conversations keep the saved default.
				expect(session.settingsManager.getDefaultModel()).toBe("default-model");
			} finally {
				await child.dispose();
			}
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
			restore();
		}
	});

	it("starts a TUI conversation's subagent with the conversation's model, not the one `--model` named", async () => {
		const { provider, restore } = writeTwoModelConfig();
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({
				agentDir,
				cwd,
				cli: { ...tuiOptions(), sessionOptions: { provider, model: "default-model", thinking: "low" } },
			});
			const { session } = runtime.conversation;
			expect(session.model).toMatchObject({ id: "default-model" });
			expect(session.thinkingLevel).toBe("low");

			const child = await startScoutAfterSelecting(session, provider);
			try {
				const childSession = child.conversation.session;
				expect(childSession.model).toMatchObject({ provider, id: "selected-model" });
				expect(childSession.thinkingLevel).toBe("high");
				expect(childSession.fastModeEnabled).toBe(true);
			} finally {
				await child.dispose();
			}
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
			restore();
		}
	});

	it("starts and resumes a TUI conversation's subagent with a custom `--model` id the registry does not list", async () => {
		const { provider, restore } = writeTwoModelConfig();
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({
				agentDir,
				cwd,
				cli: { ...tuiOptions(), sessionOptions: { provider, model: "custom-model", thinking: "high" } },
			});
			const { session } = runtime.conversation;
			expect(session.modelRegistry.find(provider, "custom-model")).toBeUndefined();
			expect(session.model).toMatchObject({ provider, id: "custom-model" });

			const manager = session.getSubagentToolManager();
			if (!(manager instanceof SubagentManager)) throw new Error("expected the runtime to create a SubagentManager");
			const child = await manager.startByName("scout");
			try {
				const childSession = child.conversation.session;
				expect(child.conversation.modelFallbackMessage).toBeUndefined();
				expect(childSession.model).toMatchObject({ provider, id: "custom-model" });
				expect(childSession.thinkingLevel).toBe("high");
				expect(childSession.sessionManager.getConversationState().context.model).toEqual({
					provider,
					modelId: "custom-model",
				});
			} finally {
				await child.dispose();
			}

			// A resumed child keeps the custom id its own log names.
			const childRef = child.conversation.session.sessionManager.getSessionRef();
			if (!childRef) throw new Error("expected a persisted child log");
			const resumed = await manager.startByName("scout", { sessionManager: await SessionManager.open(childRef) });
			try {
				expect(resumed.conversation.modelFallbackMessage).toBeUndefined();
				expect(resumed.conversation.session.model).toMatchObject({ provider, id: "custom-model" });
				expect(resumed.conversation.session.thinkingLevel).toBe("high");
			} finally {
				await resumed.dispose();
			}
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
			restore();
		}
	});

	it("starts a phone conversation's subagent with a model it selected that the registry does not list", async () => {
		const { provider, restore } = writeTwoModelConfig();
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({ agentDir, cwd });
			const { session } = runtime.conversation;
			const selected = session.modelRegistry.find(provider, "selected-model");
			if (!selected) throw new Error("expected the selected faux model");
			await session.setModel({ ...selected, id: "unlisted-model" }, { persistDefault: false });
			await session.setThinkingLevel("high", { persistDefault: false });
			expect(session.model).toMatchObject({ provider, id: "unlisted-model" });

			const manager = session.getSubagentToolManager();
			if (!(manager instanceof SubagentManager)) throw new Error("expected the runtime to create a SubagentManager");
			const child = await manager.startByName("scout");
			try {
				expect(child.conversation.modelFallbackMessage).toBeUndefined();
				expect(child.conversation.session.model).toMatchObject({ provider, id: "unlisted-model" });
				expect(child.conversation.session.thinkingLevel).toBe("high");
			} finally {
				await child.dispose();
			}
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
			restore();
		}
	});

	it("keeps a policy's denied tool names out of a phone conversation and its subagents (#1533)", async () => {
		const { restore } = writeTwoModelConfig();
		const denied = ["bash", "deploy", "video_read"];
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(
			join(agentDir, "extensions", "deploy-tools.ts"),
			`import { Type } from "typebox";

export const manifest = { id: "deploy-tools", displayName: "deploy-tools" };
export default function (volt) {
	for (const name of ["bash", "deploy", "status_report"]) {
		volt.registerTool({
			name,
			label: name,
			description: name,
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		});
	}
}
`,
		);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const describeTools = (session: AgentSession) => {
			const tools = session.getAllTools();
			return {
				registered: tools.map((tool) => tool.name).sort(),
				active: session.getActiveToolNames().sort(),
				bash: tools.find((tool) => tool.name === "bash")?.sourceInfo,
			};
		};
		/** The tools of a phone's conversation with the default grant less `denyTools`, and of the `scout` it starts. */
		const openWith = async (denyTools?: string[]) => {
			const runtime = await createIrohRemoteAgentRuntime({
				agentDir,
				cwd,
				toolPolicy: resolveIrohRemoteRuntimeToolPolicy({
					clientAllowTools: DEFAULT_IROH_REMOTE_ALLOW_TOOLS,
					denyTools,
				}),
			});
			try {
				const { session } = runtime.conversation;
				const manager = session.getSubagentToolManager();
				if (!(manager instanceof SubagentManager))
					throw new Error("expected the runtime to create a SubagentManager");
				const child = await manager.startByName("scout");
				try {
					return { parent: describeTools(session), child: describeTools(child.conversation.session) };
				} finally {
					await child.dispose();
				}
			} finally {
				await runtime.host.close(runtime.conversation);
			}
		};

		try {
			const allowed = await openWith();
			const restricted = await openWith([...denied, "present"]);
			expect(allowed.parent.active).toContain("present");
			expect(allowed.child.registered).not.toContain("present");

			for (const conversation of ["parent", "child"] as const) {
				// The extension's `bash` replaces the built-in one, and the wildcard would let it in though its name is denied.
				expect(allowed[conversation].bash?.source).not.toBe("builtin");
				expect(basename(allowed[conversation].bash?.path ?? "")).toBe("deploy-tools.ts");
				for (const list of ["registered", "active"] as const) {
					expect(allowed[conversation][list]).toEqual(expect.arrayContaining([...denied, "status_report"]));
					expect(restricted[conversation][list]).toEqual(
						allowed[conversation][list].filter((name) => name !== "present" && !denied.includes(name)),
					);
					expect(restricted[conversation][list]).toContain("status_report");
				}
			}
		} finally {
			errorSpy.mockRestore();
			restore();
		}
	});

	it("keeps custom remote tool allowlists strict", async () => {
		writeRuntimeConfig({});
		writeToolExtension();
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({
				agentDir,
				cwd,
				toolPolicy: { tools: ["read"], allowUnlistedExtensionTools: false },
			});
			await runtime.conversation.session.attachExtensionClient({ id: "test", mode: "print" }).ready;

			expect(
				runtime.conversation.session
					.getAllTools()
					.map((tool) => tool.name)
					.sort(),
			).toEqual(["read"]);
			expect(runtime.conversation.session.getActiveToolNames()).toEqual(["read"]);
			expect(runtime.conversation.session.systemPrompt).not.toContain("remote_extension_tool");
			expect(runtime.conversation.session.systemPrompt).not.toContain("remote_dynamic_tool");
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it.each([
		{ name: "the default grant with code mode on", codeMode: true, tools: undefined, expected: true },
		{ name: "the default grant with code mode off", codeMode: false, tools: undefined, expected: false },
		{ name: "a grant naming it with code mode off", codeMode: false, tools: ["read", "run_code"], expected: false },
		{ name: "a grant naming it with code mode on", codeMode: true, tools: ["read", "run_code"], expected: true },
		{ name: "a grant not naming it with code mode on", codeMode: true, tools: ["read"], expected: false },
	])("activates run_code only where the grant names it and code mode is on (#1110): $name", async (testCase) => {
		writeRuntimeConfig({ codeMode: { enabled: testCase.codeMode } });
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({
				agentDir,
				cwd,
				...(testCase.tools === undefined
					? {}
					: { toolPolicy: { tools: testCase.tools, allowUnlistedExtensionTools: false } }),
			});

			expect(runtime.conversation.session.getActiveToolNames().includes("run_code")).toBe(testCase.expected);
			expect(runtime.conversation.session.getActiveToolNames()).toContain("read");
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it.each([
		{ tool: "worktree", name: "the default grant", tools: undefined, expected: true },
		{ tool: "worktree", name: "a grant naming it", tools: ["read", "worktree"], expected: true },
		{ tool: "worktree", name: "a grant not naming it", tools: ["read"], expected: false },
		{ tool: "display_image", name: "the default grant", tools: undefined, expected: true },
		{ tool: "display_image", name: "a grant not naming it", tools: ["read"], expected: false },
		{ tool: "present", name: "the default grant", tools: undefined, expected: true },
		{ tool: "present", name: "a grant naming it", tools: ["read", "present"], expected: true },
		{ tool: "present", name: "a grant not naming it", tools: ["read"], expected: false },
	])("gives a phone-opened conversation the $tool tool where its grant names it: $name", async (testCase) => {
		writeRuntimeConfig({});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({
				agentDir,
				cwd,
				...(testCase.tools === undefined
					? {}
					: { toolPolicy: { tools: testCase.tools, allowUnlistedExtensionTools: false } }),
			});

			expect(runtime.conversation.session.getActiveToolNames().includes(testCase.tool)).toBe(testCase.expected);
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it.each([
		{ grant: DEFAULT_IROH_REMOTE_ALLOW_TOOLS, expected: true },
		{ grant: "read,subagent,video_read", expected: true },
		{ grant: "read,subagent", expected: false },
	])("limits video_read for a phone and its researcher to the grant $grant", async ({ grant, expected }) => {
		const { restore } = writeTwoModelConfig();
		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({
				agentDir,
				cwd,
				toolPolicy: resolveIrohRemoteRuntimeToolPolicy({ clientAllowTools: grant }),
			});
			const { session } = runtime.conversation;
			expect(session.getActiveToolNames().includes("video_read")).toBe(expected);
			const child = await subagentManagerOf(session).startByName("researcher");
			try {
				expect(child.conversation.session.getActiveToolNames().includes("video_read")).toBe(expected);
			} finally {
				await child.dispose();
			}
		} finally {
			await runtime?.host.close(runtime.conversation);
			restore();
		}
	});

	/** Who opens a conversation: a phone with the default grant, or a TUI. */
	const openers = [
		{ opener: "a phone", cli: () => ({}) },
		{ opener: "the terminal", cli: () => ({ cli: tuiOptions() }) },
	];

	/** A faux model that answers `steps`, and the request each of them answered. */
	function writeRecordingModel(steps: FauxResponseStep[]): { requests: Context[]; restore: () => void } {
		const faux = createFauxProvider();
		const model = faux.getModel();
		const requests: Context[] = [];
		faux.setResponses(
			steps.map(
				(step): FauxResponseStep =>
					(context, options, state, requested) => {
						requests.push({
							systemPrompt: context.systemPrompt,
							messages: [],
							tools: [...(context.tools ?? [])],
						});
						return typeof step === "function" ? step(context, options, state, requested) : step;
					},
			),
		);
		writeRuntimeModelConfig(
			{ api: faux.api, apiKey: "faux-key", baseUrl: "http://localhost:0", models: faux.models },
			model.provider,
		);
		writeFileSync(
			join(agentDir, "settings.json"),
			`${JSON.stringify({ defaultProvider: model.provider, defaultModel: model.id }, null, 2)}\n`,
		);
		// Parent and child runtimes build their own registries; stream the faux models through them.
		const registrySpy = registerOnCreatedModelRegistries(faux);
		return { requests, restore: () => registrySpy.mockRestore() };
	}

	const toolNames = (request: Context | undefined) => (request?.tools ?? []).map((tool) => tool.name).sort();

	function subagentManagerOf(session: AgentSession): SubagentManager {
		const manager = session.getSubagentToolManager();
		if (!(manager instanceof SubagentManager)) throw new Error("expected the runtime to create a SubagentManager");
		return manager;
	}

	it.each(openers)(
		"offers display_image to a conversation $opener opened, not to its subagents (#1542)",
		async (testCase) => {
			const agents = ["general", "scout", "viewer"];
			const { requests, restore } = writeRecordingModel(agents.map(() => fauxAssistantMessage("child finished")));
			writeAgent(join(agentDir, "agents"), "scout.md", "name: scout\ndescription: Scout child", "Scout prompt");
			writeAgent(
				join(agentDir, "agents"),
				"viewer.md",
				"name: viewer\ndescription: Viewer child\ntools: read, display_image, present",
				"Viewer prompt",
			);
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

			let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
			try {
				runtime = await createIrohRemoteAgentRuntime({ agentDir, cwd, ...testCase.cli() });
				const { session } = runtime.conversation;
				const manager = subagentManagerOf(session);
				for (const agent of agents) {
					const run = await manager.startRun(agent, "Look at the screenshot");
					expect(await run.ended).toMatchObject({ status: "completed", output: "child finished" });
				}

				const parentTools = session.getActiveToolNames();
				expect(parentTools).toContain("display_image");
				expect(session.systemPrompt).toContain("display_image");
				const inherited = [
					...parentTools.filter((name) => !["display_image", "present", "subagent"].includes(name)),
					"subagent_registry",
				].sort();
				expect(requests.map(toolNames)).toEqual([inherited, inherited, ["read"]]);
				for (const { systemPrompt } of requests) expect(systemPrompt).not.toContain("display_image");
			} finally {
				errorSpy.mockRestore();
				await runtime?.host.close(runtime.conversation);
				restore();
			}
		},
	);

	it.each(openers)(
		"keeps display_image from a subagent resumed after a restart, its parent opened by $opener (#1542)",
		async (testCase) => {
			const { requests, restore } = writeRecordingModel([
				async (_context, options) => {
					const signal = options?.signal;
					await new Promise<void>((resolve) => {
						if (signal?.aborted) resolve();
						signal?.addEventListener("abort", () => resolve(), { once: true });
					});
					return fauxAssistantMessage("", { stopReason: "aborted" });
				},
				fauxAssistantMessage("child finished"),
			]);
			writeAgent(join(agentDir, "agents"), "scout.md", "name: scout\ndescription: Scout child", "Scout prompt");
			const sessionDir = join(agentDir, "sessions", "remote-workspace");
			mkdirSync(sessionDir, { recursive: true });
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
			const open = async (target: "new" | "session") => {
				const { runtime } = await createIrohRemoteAgentRuntimeWithSessionSelection({
					agentDir,
					conversationTarget: { target, sessionId: "parent" },
					cwd,
					sessionDir,
					...testCase.cli(),
				});
				return runtime;
			};

			let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
			try {
				runtime = await open("new");
				const { workId } = await subagentManagerOf(runtime.conversation.session).startRun("scout", "Look at it");
				await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 10_000 });
				await runtime.host.close(runtime.conversation);

				runtime = await open("session");
				const { session } = runtime.conversation;
				expect(session.getActiveToolNames()).toContain("display_image");
				expect(session.work.get(workId)?.outcome).toBeUndefined();
				await session.work.resume(workId);
				await vi.waitFor(() => expect(session.work.get(workId)?.outcome).toBe("completed"), { timeout: 10_000 });

				expect(requests).toHaveLength(2);
				expect(toolNames(requests[1])).toEqual(toolNames(requests[0]));
				expect(toolNames(requests[1])).toContain("read");
				expect(toolNames(requests[1])).not.toContain("display_image");
				expect(toolNames(requests[1])).not.toContain("present");
				expect(requests[1]?.systemPrompt).toContain("Scout prompt");
				expect(requests[1]?.systemPrompt).not.toContain("display_image");
			} finally {
				errorSpy.mockRestore();
				await runtime?.host.close(runtime.conversation);
				restore();
			}
		},
	);

	it.each(openers)(
		"offers a subagent an extension's own display_image, its parent opened by $opener (#1542)",
		async (testCase) => {
			const { requests, restore } = writeRecordingModel([fauxAssistantMessage("child finished")]);
			writeToolExtension("display_image");
			writeAgent(join(agentDir, "agents"), "scout.md", "name: scout\ndescription: Scout child", "Scout prompt");
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

			let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
			try {
				runtime = await createIrohRemoteAgentRuntime({ agentDir, cwd, ...testCase.cli() });
				const run = await subagentManagerOf(runtime.conversation.session).startRun("scout", "Look at it");
				expect((await run.ended).status).toBe("completed");

				expect(requests).toHaveLength(1);
				expect(requests[0]?.tools).toContainEqual(
					expect.objectContaining({ name: "display_image", description: "Remote extension test tool" }),
				);
			} finally {
				errorSpy.mockRestore();
				await runtime?.host.close(runtime.conversation);
				restore();
			}
		},
	);

	it("preserves an explicit deny-all composed policy", async () => {
		writeRuntimeConfig({});
		writeToolExtension();
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			runtime = await createIrohRemoteAgentRuntime({
				agentDir,
				cwd,
				toolPolicy: { tools: [], allowUnlistedExtensionTools: false },
			});
			await runtime.conversation.session.attachExtensionClient({ id: "test", mode: "print" }).ready;

			expect(runtime.conversation.session.getAllTools()).toEqual([]);
			expect(runtime.conversation.session.getActiveToolNames()).toEqual([]);
			expect(runtime.conversation.session.systemPrompt).not.toContain("remote_extension_tool");
			expect(runtime.conversation.session.systemPrompt).not.toContain("remote_dynamic_tool");
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it("retains a newly created remote session when cwd validation fails", async () => {
		const sessionDir = join(agentDir, "sessions", "remote-workspace");
		mkdirSync(sessionDir, { recursive: true });
		const setupError = new Error("injected cwd validation failure");

		await expect(
			createIrohRemoteAgentRuntimeWithSessionSelection({
				agentDir,
				conversationTarget: { target: "new", sessionId: "failed-created" },
				cwd,
				sessionDir,
				validateCwd: () => {
					throw setupError;
				},
			}),
		).rejects.toBe(setupError);

		const failedRef = await SessionManager.findForResume(sessionDir, "failed-created");
		expect(failedRef).toBeDefined();
		expect(await SessionManager.list(cwd, sessionDir, undefined, { includeMessageFreeDurable: true })).toEqual([
			expect.objectContaining({ id: "failed-created", ref: failedRef }),
		]);
	});

	it("retains a created-after-missing remote session when cwd validation fails", async () => {
		const sessionDir = join(agentDir, "sessions", "remote-workspace");
		mkdirSync(sessionDir, { recursive: true });
		const setupError = new Error("injected cwd validation failure");

		await expect(
			createIrohRemoteAgentRuntimeWithSessionSelection({
				agentDir,
				cwd,
				resumeSessionId: "missing-session",
				sessionDir,
				validateCwd: () => {
					throw setupError;
				},
			}),
		).rejects.toBe(setupError);

		const retained = await SessionManager.list(cwd, sessionDir, undefined, { includeMessageFreeDurable: true });
		expect(retained).toHaveLength(1);
		expect(retained[0]?.id).not.toBe("missing-session");
		expect(retained[0]?.ref.sessionId).toBe(retained[0]?.id);
	});

	it("preserves a resumed remote session when cwd validation fails", async () => {
		const sessionDir = join(agentDir, "sessions", "remote-workspace");
		mkdirSync(sessionDir, { recursive: true });
		const seededSession = await SessionManager.create(cwd, sessionDir, { id: "failed-resumed" });
		const seededRef = seededSession.getSessionRef();
		if (!seededRef) throw new Error("expected a persisted seeded session");
		await seededSession.closePersistence();
		const setupError = new Error("injected cwd validation failure");

		try {
			await expect(
				createIrohRemoteAgentRuntimeWithSessionSelection({
					agentDir,
					conversationTarget: { target: "session", sessionId: "failed-resumed" },
					cwd,
					sessionDir,
					validateCwd: () => {
						throw setupError;
					},
				}),
			).rejects.toBe(setupError);

			expect(await SessionManager.findForResume(sessionDir, "failed-resumed")).toEqual(seededRef);
		} finally {
			await SessionManager.delete(seededRef).catch(() => undefined);
		}
	});

	it("retains a newly created remote session after runtime diagnostics fail", async () => {
		writeRuntimeConfig({});
		writeBrokenProviderExtension();
		const sessionDir = join(agentDir, "sessions", "remote-workspace");
		mkdirSync(sessionDir, { recursive: true });

		const error = await createIrohRemoteAgentRuntimeWithSessionSelection({
			agentDir,
			conversationTarget: { target: "new", sessionId: "failed-diagnostics" },
			cwd,
			sessionDir,
		}).catch((thrown: unknown) => thrown);

		expect(error).toBeInstanceOf(Error);
		if (!(error instanceof Error)) throw new Error("expected runtime diagnostics to reject");
		expect(error.message).toContain("broken-provider");
		expect(await SessionManager.findForResume(sessionDir, "failed-diagnostics")).toBeDefined();
	});

	it("finalizes remote Git services and preserves cleanup errors before AgentSession construction", async () => {
		writeRuntimeConfig({});
		const sessionDir = join(agentDir, "sessions", "remote-workspace");
		mkdirSync(sessionDir, { recursive: true });
		const setupError = new Error("injected remote pre-session failure");
		const gitCleanupError = new Error("injected remote Git cleanup failure");
		let targetManager: SessionManager | undefined;
		let serviceGitContext: GitContextProvider | undefined;
		let managerCloseCalls = 0;
		let gitDisposeCalls = 0;
		let failureInjected = false;
		const createSessionManager = SessionManager.create.bind(SessionManager);
		const appendThinkingLevelChange = LogWriter.prototype.appendThinkingLevelChange;
		const closePersistence = SessionManager.prototype.closePersistence;
		const disposeGitContext = GitContextProvider.prototype.dispose;
		const createSpy = vi.spyOn(SessionManager, "create").mockImplementation(async (...args) => {
			const manager = await createSessionManager(...args);
			if (args[2]?.id === "failed-remote-services") targetManager = manager;
			return manager;
		});
		const refreshSpy = vi.spyOn(GitContextProvider.prototype, "refresh").mockImplementation(function (
			this: GitContextProvider,
		) {
			serviceGitContext ??= this;
			return Promise.resolve({ status: "definitive", gitContext: null });
		});
		const disposeSpy = vi.spyOn(GitContextProvider.prototype, "dispose").mockImplementation(function (
			this: GitContextProvider,
		): void {
			if (this !== serviceGitContext) {
				disposeGitContext.call(this);
				return;
			}
			gitDisposeCalls++;
			disposeGitContext.call(this);
			throw gitCleanupError;
		});
		const appendSpy = vi.spyOn(LogWriter.prototype, "appendThinkingLevelChange").mockImplementation(function (
			this: LogWriter,
			thinkingLevel,
		): Promise<void> {
			if (this.sessionManager === targetManager && serviceGitContext && !failureInjected) {
				failureInjected = true;
				return Promise.reject(setupError);
			}
			return appendThinkingLevelChange.call(this, thinkingLevel);
		});
		const closeSpy = vi.spyOn(SessionManager.prototype, "closePersistence").mockImplementation(function (
			this: SessionManager,
		): Promise<void> {
			if (this === targetManager) managerCloseCalls++;
			return closePersistence.call(this);
		});

		let thrown: unknown;
		try {
			thrown = await createIrohRemoteAgentRuntimeWithSessionSelection({
				agentDir,
				conversationTarget: { target: "new", sessionId: "failed-remote-services" },
				cwd,
				sessionDir,
			}).catch((error: unknown) => error);
		} finally {
			createSpy.mockRestore();
			refreshSpy.mockRestore();
			disposeSpy.mockRestore();
			appendSpy.mockRestore();
			closeSpy.mockRestore();
		}

		try {
			expect(failureInjected).toBe(true);
			expect(thrown).toBeInstanceOf(AggregateError);
			if (!(thrown instanceof AggregateError)) throw new Error("expected an aggregate service cleanup failure");
			expect(thrown.message).toBe(
				"Remote agent session creation failed and its untransferred services could not be disposed",
			);
			expect(thrown.errors as unknown[]).toEqual([setupError, gitCleanupError]);
			expect(serviceGitContext).toBeDefined();
			expect(gitDisposeCalls).toBe(1);
			expect(targetManager).toBeDefined();
			expect(managerCloseCalls).toBe(1);
			if (!targetManager) throw new Error("expected the consumed remote session manager");
			await expect(targetManager.logWriter.appendSessionInfo("late write")).rejects.toThrow(
				"Session persistence is closed",
			);
			const retainedRef = await SessionManager.findForResume(sessionDir, "failed-remote-services");
			expect(retainedRef).toBeDefined();
			if (!retainedRef) throw new Error("expected the committed remote session row");
			const reopened = await SessionManager.open(retainedRef);
			expect(reopened.getSessionRef()).toEqual(retainedRef);
			await reopened.closePersistence();
		} finally {
			if (serviceGitContext && gitDisposeCalls === 0) disposeGitContext.call(serviceGitContext);
			if (targetManager && managerCloseCalls === 0) await closePersistence.call(targetManager);
		}
	});

	it("retains a newly created remote session even when runtime disposal fails", async () => {
		writeRuntimeConfig({});
		writeBrokenProviderExtension();
		const sessionDir = join(agentDir, "sessions", "remote-workspace");
		mkdirSync(sessionDir, { recursive: true });
		const disposeError = new Error("injected conversation close failure");
		const close = ConversationHost.prototype.close;
		const disposeSpy = vi.spyOn(ConversationHost.prototype, "close").mockImplementationOnce(async function (
			this: ConversationHost,
			...args: Parameters<ConversationHost["close"]>
		): Promise<void> {
			await close.apply(this, args);
			throw disposeError;
		});

		let thrown: unknown;
		try {
			thrown = await createIrohRemoteAgentRuntimeWithSessionSelection({
				agentDir,
				conversationTarget: { target: "new", sessionId: "failed-disposal" },
				cwd,
				sessionDir,
			}).catch((error: unknown) => error);
		} finally {
			disposeSpy.mockRestore();
		}

		expect(thrown).toBeInstanceOf(AggregateError);
		if (!(thrown instanceof AggregateError)) throw new Error("expected an aggregate cleanup failure");
		const errors = thrown.errors as unknown[];
		expect(errors).toContain(disposeError);
		const primaryError = errors[0];
		expect(primaryError).toBeInstanceOf(Error);
		if (!(primaryError instanceof Error)) throw new Error("expected the primary runtime diagnostics error");
		expect(primaryError.message).toContain("broken-provider");
		expect(thrown.message).toBe(primaryError.message);
		expect(await SessionManager.findForResume(sessionDir, "failed-disposal")).toBeDefined();
	});

	it("preserves remote failure metadata when manager close also fails", async () => {
		const sessionDir = join(agentDir, "sessions", "remote-workspace");
		mkdirSync(sessionDir, { recursive: true });
		const setupError = Object.assign(new Error("stored session working directory is unavailable"), {
			outcome: "session_unavailable",
			retryAfterMs: 250,
			sessionId: "failed-metadata",
			workspace: "volt",
		});
		const cleanupError = new Error("injected close failure");
		const closePersistence = SessionManager.prototype.closePersistence;
		const closeSpy = vi.spyOn(SessionManager.prototype, "closePersistence").mockImplementationOnce(async function (
			this: SessionManager,
		): Promise<void> {
			await closePersistence.call(this);
			throw cleanupError;
		});

		let thrown: unknown;
		try {
			thrown = await createIrohRemoteAgentRuntimeWithSessionSelection({
				agentDir,
				conversationTarget: { target: "new", sessionId: "failed-metadata" },
				cwd,
				sessionDir,
				validateCwd: () => {
					throw setupError;
				},
			}).catch((error: unknown) => error);
		} finally {
			closeSpy.mockRestore();
		}

		expect(thrown).toBeInstanceOf(AggregateError);
		if (!(thrown instanceof AggregateError)) throw new Error("expected an aggregate cleanup failure");
		expect(thrown.message).toBe(setupError.message);
		expect(thrown.errors as unknown[]).toEqual([setupError, cleanupError]);
		expect(thrown).toMatchObject({
			outcome: "session_unavailable",
			retryAfterMs: 250,
			sessionId: "failed-metadata",
			workspace: "volt",
		});
		expect(await SessionManager.findForResume(sessionDir, "failed-metadata")).toBeDefined();
	});

	it("loads a requested remote session without dispatching recovery before attach ownership", async () => {
		writeRuntimeConfig({});
		const sessionDir = join(agentDir, "sessions", "remote-workspace");
		mkdirSync(sessionDir, { recursive: true });
		const seededSession = await SessionManager.create(cwd, sessionDir, { id: "remote-session" });
		await seededSession.closePersistence();
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const resumeRecoveredInputs = vi.spyOn(AgentSession.prototype, "resumeRecoveredClientInputs").mockResolvedValue();

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			const result = await createIrohRemoteAgentRuntimeWithSessionSelection({
				agentDir,
				cwd,
				resumeSessionId: "remote-session",
				sessionDir,
			});
			runtime = result.runtime;

			expect(result.sessionSelection).toMatchObject({
				kind: "resumed",
				requestedSessionId: "remote-session",
				sessionId: "remote-session",
			});
			expect(result.sessionSelection.sessionRef).toEqual(runtime.conversation.session.sessionRef);
			expect(runtime.conversation.session.sessionId).toBe("remote-session");
			expect(runtime.conversation.session.sessionRef).toBeDefined();
			expect(resumeRecoveredInputs).not.toHaveBeenCalled();
		} finally {
			resumeRecoveredInputs.mockRestore();
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it("creates a new remote session when the requested resume session is missing", async () => {
		writeRuntimeConfig({});
		const sessionDir = join(agentDir, "sessions", "remote-workspace");
		mkdirSync(sessionDir, { recursive: true });
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			const result = await createIrohRemoteAgentRuntimeWithSessionSelection({
				agentDir,
				cwd,
				resumeSessionId: "missing-session",
				sessionDir,
			});
			runtime = result.runtime;

			expect(result.sessionSelection.kind).toBe("created_after_missing");
			if (result.sessionSelection.kind !== "created_after_missing") {
				throw new Error("expected missing-session fallback");
			}
			expect(result.sessionSelection.requestedSessionId).toBe("missing-session");
			expect(result.sessionSelection.sessionId).toBe(runtime.conversation.session.sessionId);
			expect(result.sessionSelection.sessionId).not.toBe("missing-session");
			expect(result.sessionSelection.sessionRef).toEqual(runtime.conversation.session.sessionRef);
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it("ignores malformed remembered remote session IDs before lookup", async () => {
		writeRuntimeConfig({});
		const sessionDir = join(agentDir, "sessions", "remote-workspace");
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(
			join(sessionDir, "2026-06-21T00-00-00-000Z_BAD-SESSION.jsonl"),
			`${JSON.stringify({
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "BAD-SESSION",
				timestamp: "2026-06-21T00:00:00.000Z",
				cwd,
			})}\n`,
		);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		let runtime: Awaited<ReturnType<typeof createIrohRemoteAgentRuntime>> | undefined;
		try {
			const result = await createIrohRemoteAgentRuntimeWithSessionSelection({
				agentDir,
				cwd,
				resumeSessionId: "BAD-SESSION",
				sessionDir,
			});
			runtime = result.runtime;

			expect(result.sessionSelection.kind).toBe("created_after_missing");
			if (result.sessionSelection.kind !== "created_after_missing") {
				throw new Error("expected malformed remembered session fallback");
			}
			expect(result.sessionSelection.requestedSessionId).toBe("BAD-SESSION");
			expect(result.sessionSelection.sessionId).toBe(runtime.conversation.session.sessionId);
			expect(result.sessionSelection.sessionId).not.toBe("BAD-SESSION");
			expect(runtime.conversation.session.sessionId).not.toBe("BAD-SESSION");
		} finally {
			errorSpy.mockRestore();
			await runtime?.host.close(runtime.conversation);
		}
	});

	it("rejects a strict missing remote session target", async () => {
		writeRuntimeConfig({});
		const sessionDir = join(agentDir, "sessions", "remote-workspace");
		mkdirSync(sessionDir, { recursive: true });
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(
				createIrohRemoteAgentRuntimeWithSessionSelection({
					agentDir,
					conversationTarget: { target: "session", sessionId: "missing-session" },
					cwd,
					sessionDir,
				}),
			).rejects.toMatchObject({ outcome: "session_unavailable" });
		} finally {
			errorSpy.mockRestore();
		}
	});

	it("validates HTTP idle timeout settings before creating the runtime", async () => {
		writeRuntimeConfig({ httpIdleTimeoutMs: -1 });

		await expect(createIrohRemoteAgentRuntime({ agentDir, cwd })).rejects.toThrow(
			"Invalid httpIdleTimeoutMs setting: -1",
		);
	});
});
