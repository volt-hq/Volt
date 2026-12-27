import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@hansjm10/volt-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { computeCodeModeBindings } from "../../src/core/code-mode/bindings.ts";
import { codeModeDispatchHostOf, createCodeModeCallHandler } from "../../src/core/code-mode/dispatch.ts";
import { CodeModeImageStore } from "../../src/core/code-mode/images.ts";
import { McpAuditLogger } from "../../src/core/mcp/audit.ts";
import {
	createEmptyMcpMergedConfig,
	finalizeMcpConfig,
	mergeMcpConfigFile,
	sourceForMcpConfigPath,
} from "../../src/core/mcp/config.ts";
import { McpManager } from "../../src/core/mcp/manager.ts";
import { McpMetadataCache } from "../../src/core/mcp/metadata-cache.ts";
import { McpOutputStore } from "../../src/core/mcp/output-store.ts";
import type { McpClientConnection, McpClientFactory } from "../../src/core/mcp/types.ts";
import type { AgentMode } from "../../src/core/planning.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import type { SessionToolRuntime } from "../../src/core/session/tool-runtime.ts";
import type { SessionTurnPolicy } from "../../src/core/session/turn-policy.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { HeldMcpServer } from "../utilities/held-mcp-server.ts";
import { testExtension } from "../utilities.ts";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";

interface SeenEvent {
	type: "tool_call" | "tool_result";
	toolName: string;
	toolCallId: string;
	input: unknown;
	origin: unknown;
	isError?: boolean;
}

type SessionInternals = {
	_tools: SessionToolRuntime;
	_turnPolicy: SessionTurnPolicy;
	_planning: { hasResearch(): boolean };
};

describe("code mode MCP dispatch in a session", () => {
	let tempDir: string;
	let agentDir: string;
	const sessions: AgentSession[] = [];
	let seen: SeenEvent[];
	let serverCalls: Array<{ name: string; arguments: unknown }>;
	let heldServer: HeldMcpServer;
	let heldMetadata: McpMetadataCache;

	beforeEach(() => {
		tempDir = join(tmpdir(), `volt-code-mode-mcp-dispatch-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
		seen = [];
		serverCalls = [];
		heldServer = new HeldMcpServer();
		heldMetadata = new McpMetadataCache({ agentDir });
	});

	afterEach(async () => {
		heldServer.releaseAll();
		for (const session of sessions.splice(0)) {
			session.dispose();
			await session.waitForClosed();
		}
		rmSync(tempDir, { recursive: true, force: true });
	});

	/**
	 * An MCP manager, with an audit log, connected to the server `fake`. `read_note` is a trusted read promoted to a
	 * direct tool and returns text, an image, and structured content; `write_note` is not a read. With `heldLimit`,
	 * the server is `heldServer` instead, limited to that many calls at once.
	 */
	async function createManager(heldLimit?: number): Promise<McpManager> {
		const source = sourceForMcpConfigPath(join(agentDir, "mcp.json"), {
			scope: "user",
			label: "test",
			precedence: 1,
			shared: false,
		});
		const merged = createEmptyMcpMergedConfig();
		mergeMcpConfigFile(
			merged,
			{
				servers: {
					fake: {
						command: "fake-mcp",
						trustedReads: { tools: ["read_note"] },
						directTools: ["read_note"],
						...(heldLimit === undefined ? {} : { maxConcurrentCalls: heldLimit }),
					},
				},
			},
			source,
		);
		const tool = (name: string, readOnly: boolean) => ({
			name,
			description: name,
			inputSchema: { type: "object", properties: { id: { type: "number" } } },
			annotations: { readOnlyHint: readOnly },
		});
		const noteServer: McpClientFactory = {
			connect: async () =>
				({
					getServerVersion: () => ({ name: "fake", version: "1.0.0" }),
					listTools: async () => ({ tools: [tool("read_note", true), tool("write_note", false)] }),
					listResources: async () => ({ resources: [] }),
					readResource: async () => ({ contents: [] }),
					listPrompts: async () => ({ prompts: [] }),
					getPrompt: async () => ({ messages: [] }),
					callTool: async (params) => {
						serverCalls.push({ name: params.name, arguments: params.arguments });
						return {
							content: [
								{ type: "text", text: "note body" },
								{ type: "image", data: PNG_1X1, mimeType: "image/png" },
							],
							structuredContent: { id: 1, title: "Note" },
						};
					},
					close: async () => undefined,
				}) as McpClientConnection,
		};
		const manager = new McpManager({
			config: finalizeMcpConfig(merged),
			clientFactory: heldLimit === undefined ? noteServer : heldServer.clientFactory,
			metadataCache: heldLimit === undefined ? new McpMetadataCache({ agentDir }) : heldMetadata,
			outputStore: new McpOutputStore({ agentDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
			auditLogger: new McpAuditLogger(agentDir),
		});
		await manager.connectServer("fake");
		return manager;
	}

	/** A session with an extension that records the tool hooks it sees, and `run_code` active with `codeMode`. */
	async function createSession(options: {
		agentMode: AgentMode;
		excludeTools?: string[];
		codeMode?: boolean;
		/** Connects the session's manager to `heldServer` with this limit; see `createManager`. */
		heldLimit?: number;
	}): Promise<AgentSession> {
		if (options.codeMode)
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ codeMode: { enabled: true } }));
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey("anthropic", "test-api-key");
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			extensionFactories: [
				testExtension("recorder", (volt) => {
					volt.on("tool_call", (event) => {
						seen.push({
							type: "tool_call",
							toolName: event.toolName,
							toolCallId: event.toolCallId,
							input: event.input,
							origin: event.origin,
						});
						return undefined;
					});
					volt.on("tool_result", (event) => {
						seen.push({
							type: "tool_result",
							isError: event.isError,
							toolName: event.toolName,
							toolCallId: event.toolCallId,
							input: event.input,
							origin: event.origin,
						});
						return undefined;
					});
				}),
			],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: getModel("anthropic", "claude-haiku-4-5")!,
			authStorage,
			settingsManager,
			sessionManager: SessionManager.inMemory(tempDir),
			resourceLoader,
			agentMode: options.agentMode,
			mcpManager: await createManager(options.heldLimit),
			...(options.excludeTools ? { excludeTools: options.excludeTools } : {}),
		});
		sessions.push(session);
		return session;
	}

	/** Calls a binding, by path, the way a script running in `session` would, from the code-mode call `run-1`. */
	function scriptCalls(session: AgentSession) {
		const internals = session as unknown as SessionInternals;
		const handle = createCodeModeCallHandler({
			host: codeModeDispatchHostOf(internals._tools, internals._turnPolicy, tempDir),
			bindings: computeCodeModeBindings(internals._tools.codeModeBindingSources()),
			parentToolCallId: "run-1",
		});
		let seq = 0;
		return (path: string[], args: Record<string, unknown>) =>
			handle({
				seq: ++seq,
				binding: JSON.stringify(path),
				args,
				signal: new AbortController().signal,
				images: new CodeModeImageStore().stage(),
				maxValueBytes: 1024 * 1024,
			});
	}

	function auditEntries(): Array<Record<string, unknown>> {
		return readFileSync(join(agentDir, "mcp", "audit.jsonl"), "utf-8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	}

	function outputStoreFiles(): string[] {
		const dir = join(agentDir, "mcp", "output");
		return existsSync(dir) ? readdirSync(dir) : [];
	}

	const origin = { kind: "code_mode", parentToolCallId: "run-1", seq: 1 };

	it("calls an MCP tool through the gateway's hooks and the manager, and gives the script the whole result", async () => {
		const call = scriptCalls(await createSession({ agentMode: "build" }));
		const value = await call(["mcp", "fake", "read_note"], { id: 1 });
		expect(value).toMatchObject({
			text: "note body",
			structured: { id: 1, title: "Note" },
			images: [{ type: "image", ref: expect.any(String), mimeType: "image/png", width: 1, height: 1 }],
		});
		const input = { action: "call", server: "fake", tool: "read_note", arguments: { id: 1 } };
		expect(seen).toStrictEqual([
			{ type: "tool_call", toolName: "mcp", toolCallId: "run-1:cm:1", input, origin },
			{ type: "tool_result", toolName: "mcp", toolCallId: "run-1:cm:1", input, origin, isError: false },
		]);
		expect(serverCalls).toStrictEqual([{ name: "read_note", arguments: { id: 1 } }]);
		expect(auditEntries()).toEqual([
			expect.objectContaining({
				callerSurface: "model",
				parentToolCallId: "run-1",
				server: "fake",
				item: "read_note",
				kind: "tool",
				risk: "read",
				status: "completed",
			}),
		]);
		// The result never enters the output store, whose entries the model's own calls read back.
		expect(outputStoreFiles()).toStrictEqual([]);
	});

	it("calls a promoted MCP tool through its direct tool's hooks when the gateway is excluded", async () => {
		const call = scriptCalls(await createSession({ agentMode: "build", excludeTools: ["mcp"] }));
		expect(await call(["mcp", "fake", "read_note"], { id: 1 })).toMatchObject({ text: "note body" });
		const toolName = "mcp__fake__read_note";
		expect(seen).toStrictEqual([
			{ type: "tool_call", toolName, toolCallId: "run-1:cm:1", input: { id: 1 }, origin },
			{ type: "tool_result", toolName, toolCallId: "run-1:cm:1", input: { id: 1 }, origin, isError: false },
		]);
		expect(serverCalls).toStrictEqual([{ name: "read_note", arguments: { id: 1 } }]);
	});

	it("authorizes a trusted-read MCP call through the gateway in Plan mode and counts it as research", async () => {
		const session = await createSession({ agentMode: "plan" });
		const internals = session as unknown as SessionInternals;
		const call = scriptCalls(session);
		expect(internals._planning.hasResearch()).toBe(false);
		expect(await call(["mcp", "fake", "read_note"], { id: 1 })).toMatchObject({
			text: "note body",
			structured: { id: 1, title: "Note" },
		});
		expect(seen.map((event) => [event.type, event.toolName])).toStrictEqual([
			["tool_call", "mcp"],
			["tool_result", "mcp"],
		]);
		expect(internals._planning.hasResearch()).toBe(true);
	});

	it("finishes a script that calls a server with the limit 1 twice at once", async () => {
		const call = scriptCalls(await createSession({ agentMode: "build", heldLimit: 1 }));
		const both = Promise.all([
			call(["mcp", "fake", "wait"], { label: "first" }),
			call(["mcp", "fake", "wait"], { label: "second" }),
		]);
		await heldServer.expectArrivals(["first"]);
		heldServer.release("first");
		await heldServer.expectArrivals(["first", "second"]);
		heldServer.release("second");
		expect(await both).toMatchObject([{ text: "first done" }, { text: "second done" }]);
		expect(heldServer.peak).toBe(1);
	});

	it("keeps one slot from a script's cold listing through invocation, shared with independent discovery", async () => {
		const session = await createSession({ agentMode: "build", heldLimit: 1 });
		const call = scriptCalls(session);
		const path = ["mcp", "fake", "wait"];
		// A running script keeps the bindings it captured before this cache entry went away.
		heldMetadata.delete("fake");
		heldServer.holdNextListing = "script metadata";
		const first = call(path, { label: "first" });
		await heldServer.expectArrivals(["script metadata"]);
		heldServer.holdNextListing = "discovery";
		const discovery = session.getMcpManager()!.connectServer("FAKE");
		await heldServer.expectArrivals(["script metadata"]);
		heldServer.release("script metadata");
		await heldServer.expectArrivals(["script metadata", "first"]);
		heldServer.release("first");
		expect(await first).toMatchObject({ text: "first done" });
		await heldServer.expectArrivals(["script metadata", "first", "discovery"]);
		const second = call(path, { label: "second" });
		await vi.waitFor(() =>
			expect(seen.map((event) => event.type)).toEqual(["tool_call", "tool_result", "tool_call"]),
		);
		await heldServer.expectArrivals(["script metadata", "first", "discovery"]);
		heldServer.release("discovery");
		expect(await discovery).toMatchObject({ server: { status: "ready" } });
		await heldServer.expectArrivals(["script metadata", "first", "discovery", "second"]);
		heldServer.release("second");
		expect(await second).toMatchObject({ text: "second done" });
		const full = ["fake.tools", "fake.resources", "fake.prompts"];
		expect(heldServer.listings).toEqual([...full, "fake.tools", ...full]);
		expect(heldServer.connections).toEqual(["fake"]);
		expect(heldServer.peak).toBe(1);
	});

	it("counts a script's calls and the model's own toward the same limit", async () => {
		const session = await createSession({ agentMode: "build", heldLimit: 1 });
		const call = scriptCalls(session);
		const gateway = (session as unknown as SessionInternals)._tools.registeredTool("mcp");
		if (!gateway) throw new Error("the session has no mcp gateway");
		const modelCall = (label: string) =>
			gateway.execute(label, { action: "call", server: "fake", tool: "wait", arguments: { label } });

		const model = modelCall("model");
		await heldServer.expectArrivals(["model"]);
		const script = call(["mcp", "fake", "wait"], { label: "script" });
		// The script's call has passed its hook, so only the limit holds it back.
		await vi.waitFor(() => expect(seen.map((event) => event.type)).toEqual(["tool_call"]));
		await heldServer.expectArrivals(["model"]);
		heldServer.release("model");
		await heldServer.expectArrivals(["model", "script"]);

		const nextModel = modelCall("next model");
		await heldServer.expectArrivals(["model", "script"]);
		heldServer.release("script");
		await heldServer.expectArrivals(["model", "script", "next model"]);
		heldServer.release("next model");

		expect(await script).toMatchObject({ text: "script done" });
		for (const result of [await model, await nextModel]) expect(result.isError).not.toBe(true);
		expect(heldServer.peak).toBe(1);
	});

	it("checks the current grant profile when a script call queued in Build mode starts in Plan mode", async () => {
		const session = await createSession({ agentMode: "build", heldLimit: 1 });
		const manager = session.getMcpManager()!;
		const holder = manager.callToolRaw("fake", "wait", { label: "held" }, { surface: "local" });
		await heldServer.expectArrivals(["held"]);
		const waiting = scriptCalls(session)(["mcp", "fake", "wait"], { label: "untrusted" });
		await vi.waitFor(() => expect(seen.map((event) => event.type)).toEqual(["tool_call"]));
		await heldServer.expectArrivals(["held"]);
		await session.setAgentMode("plan");
		heldServer.releaseAll();
		await holder;
		await expect(waiting).rejects.toMatchObject({
			kind: "failed",
			reason: "unavailable",
			message: expect.stringContaining("not an effectively trusted read"),
		});
		expect(seen).toMatchObject([
			{ type: "tool_call", toolName: "mcp", origin },
			{ type: "tool_result", toolName: "mcp", origin, isError: true },
		]);
		expect(heldServer.arrivals).toEqual(["held"]);
		expect(auditEntries().map((entry) => entry.arguments)).toEqual([{ label: "held" }]);
	});

	it("withdraws a script call on disconnect before the model frees the slot", async () => {
		const session = await createSession({ agentMode: "build", heldLimit: 1 });
		const manager = session.getMcpManager()!;
		const gateway = (session as unknown as SessionInternals)._tools.registeredTool("mcp")!;
		const model = gateway.execute("model", {
			action: "call",
			server: "fake",
			tool: "wait",
			arguments: { label: "model" },
		});
		await heldServer.expectArrivals(["model"]);
		const path = ["mcp", "fake", "wait"];
		const waiting = scriptCalls(session)(path, { label: "obsolete" });
		const rejection = expect(waiting).rejects.toMatchObject({ kind: "failed", reason: "unavailable" });
		await vi.waitFor(() => expect(seen.map((event) => event.type)).toEqual(["tool_call"]));
		await heldServer.expectArrivals(["model"]);
		await manager.disconnectServer("fake");
		await rejection;
		expect(seen.map((event) => event.type)).toEqual(["tool_call", "tool_result"]);
		heldServer.releaseAll();
		await model;
		expect(heldServer.connections).toEqual(["fake"]);
		expect(await scriptCalls(session)(path, { label: "fresh" })).toMatchObject({ text: "fresh done" });
		expect(heldServer.arrivals).toEqual(["model", "fresh"]);
		expect(heldServer.connections).toEqual(["fake", "fake"]);
		expect(auditEntries().map((entry) => entry.arguments)).toEqual([{ label: "model" }, { label: "fresh" }]);
	});

	/** What the session's gateway tells the model about a tool through either schema-discovery path. */
	async function discoverTool(
		session: AgentSession,
		action: "describe" | "search",
		server: string,
		tool: string,
	): Promise<Record<string, unknown>> {
		const gateway = (session as unknown as SessionInternals)._tools.registeredTool("mcp");
		if (!gateway) throw new Error("the session has no mcp gateway");
		const result = await gateway.execute(
			action,
			action === "describe" ? { action, server, tool } : { action, server, query: tool, includeSchema: true },
		);
		expect(result.isError).not.toBe(true);
		const data = (result.details as { result: Record<string, unknown> }).result;
		const text = result.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		expect(JSON.parse(text)).toEqual(data);
		const description = action === "search" ? data.selectedTool : data;
		expect(description).toMatchObject({ tool });
		return description as Record<string, unknown>;
	}

	const MCP_RESULT = "Promise<{ text: string; structured?: unknown; images: ImageRef[] }>";

	it.each(["describe", "search"] as const)(
		"%s includes script bindings and guidance only while run_code is active",
		async (action) => {
			const without = await createSession({ agentMode: "build" });
			expect(without.getActiveToolNames()).not.toContain("run_code");
			expect(await discoverTool(without, action, "fake", "read_note")).not.toHaveProperty("codeMode");

			const withCodeMode = await createSession({ agentMode: "build", codeMode: true });
			expect(withCodeMode.getActiveToolNames()).toContain("run_code");
			expect(await discoverTool(withCodeMode, action, "fake", "write_note")).toMatchObject({
				tool: "write_note",
				codeMode: {
					call: "tools.mcp.fake.write_note(args)",
					returns: MCP_RESULT,
					guidance: expect.stringContaining("Prefer run_code with this binding"),
				},
			});
			// Matched as the manager looks the server up.
			expect(await discoverTool(withCodeMode, action, "FAKE", "read_note")).toMatchObject({
				codeMode: { call: "tools.mcp.fake.read_note(args)", returns: MCP_RESULT },
			});
			withCodeMode.setActiveToolsByName(withCodeMode.getActiveToolNames().filter((name) => name !== "run_code"));
			expect(await discoverTool(withCodeMode, action, "fake", "read_note")).not.toHaveProperty("codeMode");
		},
	);

	it.each(["describe", "search"] as const)(
		"%s includes bindings only for MCP tools a script could call in Plan mode",
		async (action) => {
			const session = await createSession({ agentMode: "plan", codeMode: true });
			expect(session.getActiveToolNames()).toContain("run_code");
			expect(await discoverTool(session, action, "fake", "read_note")).toMatchObject({
				codeMode: { call: "tools.mcp.fake.read_note(args)", returns: MCP_RESULT },
			});
			const unbound = await discoverTool(session, action, "fake", "write_note");
			expect(unbound).toMatchObject({ tool: "write_note" });
			expect(unbound).not.toHaveProperty("codeMode");
		},
	);
});
