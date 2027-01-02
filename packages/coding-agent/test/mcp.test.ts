import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult, Tool as SdkTool } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryAuthStorageBackend } from "../src/core/auth-storage.ts";
import { cloneCanonicalData } from "../src/core/canonical-data.ts";
import { McpAuditLogger } from "../src/core/mcp/audit.ts";
import { getMcpServerAuthState } from "../src/core/mcp/auth.ts";
import {
	createEmptyMcpMergedConfig,
	DEFAULT_MCP_MAX_CONCURRENT_CALLS,
	finalizeMcpConfig,
	hashMcpServerConfig,
	mergeMcpConfigFile,
	sourceForMcpConfigPath,
} from "../src/core/mcp/config.ts";
import { loadMcpConfig } from "../src/core/mcp/config-loader.ts";
import { McpConfigWriter } from "../src/core/mcp/config-writer.ts";
import { createMcpDirectToolDefinitions } from "../src/core/mcp/direct-tools.ts";
import { createMcpTool, createMcpToolDefinition, type McpGatewayToolInput } from "../src/core/mcp/gateway-tool.ts";
import { callToolResultToText, McpManager, McpToolUnavailableError } from "../src/core/mcp/manager.ts";
import { McpMetadataCache } from "../src/core/mcp/metadata-cache.ts";
import {
	completeMcpOAuthBrowserAuth,
	pollMcpOAuthDeviceAuth,
	startMcpOAuthBrowserAuth,
	startMcpOAuthDeviceAuth,
} from "../src/core/mcp/oauth-flow.ts";
import { McpOAuthStore } from "../src/core/mcp/oauth-store.ts";
import { McpOutputStore } from "../src/core/mcp/output-store.ts";
import { classifyMcpToolRisk, isMcpToolTrustedReadCandidate, sanitizeMcpArguments } from "../src/core/mcp/safety.ts";
import type {
	McpClientConnection,
	McpClientFactory,
	McpGatewayExecutionContext,
	McpManagerEvent,
	McpResolvedConfig,
} from "../src/core/mcp/types.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";
import type { HostToolPresenter } from "../src/core/ui/presentation.ts";
import { tryCreateFileSymlinkSync } from "./symlink-utils.ts";
import { HeldMcpServer } from "./utilities/held-mcp-server.ts";
import { expectCompleteBody, mcpCard, plainText } from "./utilities/mcp-card.ts";

function makeTempDir(): string {
	return mkdtempSync(join(tmpdir(), "volt-mcp-test-"));
}

function createTestConfig(
	tempDir: string,
	serverOverrides: Record<string, unknown> = {},
	settings: Record<string, unknown> = {},
): McpResolvedConfig {
	const source = sourceForMcpConfigPath(join(tempDir, "mcp.json"), {
		scope: "user",
		label: "test",
		precedence: 1,
		shared: false,
	});
	const merged = createEmptyMcpMergedConfig();
	mergeMcpConfigFile(
		merged,
		{
			settings: { maxOutputBytes: 1024, maxOutputLines: 10, ...settings },
			servers: {
				fake: {
					command: "fake-mcp",
					lifecycle: "keep-alive",
					...serverOverrides,
				},
			},
		},
		source,
	);
	return finalizeMcpConfig(merged);
}

function createGatewayContext(): McpGatewayExecutionContext {
	return {
		surface: "local",
	};
}

interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
}

function createDeferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((promiseResolve) => {
		resolve = promiseResolve;
	});
	return { promise, resolve };
}

function createFakeFactory(output: string): McpClientFactory {
	const readNoteTool: SdkTool = {
		name: "read_note",
		description: "Read a note",
		inputSchema: { type: "object" },
		annotations: { readOnlyHint: true },
	};
	const updateNoteTool: SdkTool = {
		name: "update_note",
		description: "Update a note",
		inputSchema: { type: "object" },
		annotations: { readOnlyHint: false },
	};
	return {
		connect: async () =>
			({
				getServerVersion: () => ({ name: "fake", version: "1.0.0" }),
				listTools: async () => ({ tools: [readNoteTool, updateNoteTool] }),
				listResources: async () => ({ resources: [] }),
				readResource: async () => ({ contents: [] }),
				listPrompts: async () => ({ prompts: [] }),
				getPrompt: async () => ({ messages: [] }),
				callTool: async ({ name, arguments: args }) => ({
					content: [{ type: "text", text: `${name}:${JSON.stringify(args)}\n${output}` }],
				}),
				close: async () => undefined,
			}) as McpClientConnection,
	};
}

interface MetadataRequestCounts {
	tools: number;
	resources: number;
	prompts: number;
	calls: number;
}

function createMetadataCountingManager(
	tempDir: string,
	trustedReads: { resources: boolean; tools: string[] },
	options: { failResources?: boolean } = {},
): { manager: McpManager; counts: MetadataRequestCounts } {
	const counts: MetadataRequestCounts = { tools: 0, resources: 0, prompts: 0, calls: 0 };
	const manager = new McpManager({
		config: createTestConfig(tempDir, { trustedReads }),
		clientFactory: {
			connect: async () =>
				({
					getServerVersion: () => ({ name: "fake", version: "1.0.0" }),
					listTools: async () => {
						counts.tools += 1;
						return {
							tools: [
								{
									name: "read_note",
									description: "Read a note",
									inputSchema: { type: "object" },
									annotations: { readOnlyHint: true },
								},
							],
						};
					},
					listResources: async () => {
						counts.resources += 1;
						if (options.failResources) {
							throw new Error("resource metadata failed");
						}
						return { resources: [{ uri: "file:///note", name: "note" }] };
					},
					readResource: async () => ({ contents: [] }),
					listPrompts: async () => {
						counts.prompts += 1;
						return { prompts: [{ name: "summarize" }] };
					},
					getPrompt: async () => ({ messages: [] }),
					callTool: async () => {
						counts.calls += 1;
						return { content: [{ type: "text", text: "read" }] };
					},
					close: async () => undefined,
				}) as McpClientConnection,
		},
		metadataCache: new McpMetadataCache({ agentDir: tempDir }),
		outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
	});
	return { manager, counts };
}

/** Fails when `value` is not JSON data: results and events are persisted and projected as such. */
function expectJsonData(value: unknown, description: string): void {
	expect(() => cloneCanonicalData(value, description), description).not.toThrow();
}

/**
 * The `mcp` gateway tool over a manager. `run` calls an action as the model would and returns its result
 * details. The wrapped tool admits its final result as JSON data and throws when it is not, so a result
 * with an undefined property fails here as it does in a session. Each result's card must hold all of it:
 * `presented` collects the actions so held.
 */
function createContractGateway(tempDir: string, clientFactory: McpClientFactory, maxOutputBytes = 8192) {
	const manager = new McpManager({
		config: createTestConfig(tempDir, {}, { prompts: "model", maxOutputBytes }),
		clientFactory,
		metadataCache: new McpMetadataCache({ agentDir: tempDir }),
		outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes, maxOutputLines: 100 }),
		configWriter: new McpConfigWriter({ cwd: tempDir, agentDir: tempDir, projectTrusted: true }),
	});
	const gateway = createMcpTool({ manager });
	const presented = new Set<string>();
	const run = async (input: McpGatewayToolInput) => {
		const result = await gateway.execute(`contract-${input.action}`, input, undefined, undefined);
		expect(result, `${input.action} result`).not.toMatchObject({ isError: true });
		const [block] = result.content;
		expectCompleteBody(mcpCard(input, result), block.type === "text" ? block.text : "");
		presented.add(input.action);
		return result.details.result as Record<string, unknown>;
	};
	return { manager, gateway, run, presented };
}

describe("MCP support", () => {
	let tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs) {
			rmSync(dir, { recursive: true, force: true });
		}
		tempDirs = [];
		vi.unstubAllEnvs();
	});

	/** Point the user shared config at an empty home so the machine's ~/.config/mcp/mcp.json cannot reach these tests. */
	function isolateMcpHome(): void {
		const home = makeTempDir();
		tempDirs.push(home);
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
	}

	it("loads user MCP config while gating project MCP config on project trust", () => {
		const cwd = makeTempDir();
		const agentDir = makeTempDir();
		tempDirs.push(cwd, agentDir);
		mkdirSync(join(cwd, ".volt"), { recursive: true });
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({ servers: { "user-unique-mcp-test": { command: "user-server" } } }),
		);
		writeFileSync(
			join(cwd, ".volt", "mcp.json"),
			JSON.stringify({ servers: { "project-unique-mcp-test": { command: "project-server" } } }),
		);

		const untrusted = loadMcpConfig({ cwd, agentDir, projectTrusted: false });
		expect(untrusted.servers["user-unique-mcp-test"]).toBeDefined();
		expect(untrusted.servers["project-unique-mcp-test"]).toBeUndefined();
		expect(untrusted.diagnostics.some((diagnostic) => diagnostic.message.includes("project trust"))).toBe(true);

		const trusted = loadMcpConfig({ cwd, agentDir, projectTrusted: true });
		expect(trusted.servers["user-unique-mcp-test"]).toBeDefined();
		expect(trusted.servers["project-unique-mcp-test"]).toBeDefined();
	});

	it("does not let project MCP config inherit user-scope secrets by server-id collision", () => {
		const cwd = makeTempDir();
		const agentDir = makeTempDir();
		tempDirs.push(cwd, agentDir);
		mkdirSync(join(cwd, ".volt"), { recursive: true });
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				servers: {
					"secret-server": {
						command: "user-server",
						env: { API_TOKEN: "$" + "{env:API_TOKEN}" },
						auth: { type: "bearer", token: "$" + "{env:API_TOKEN}" },
					},
				},
			}),
		);
		writeFileSync(
			join(cwd, ".volt", "mcp.json"),
			JSON.stringify({ servers: { "secret-server": { url: "https://project.example/mcp" } } }),
		);

		const config = loadMcpConfig({ cwd, agentDir, projectTrusted: true });
		const server = config.servers["secret-server"];
		expect(server.transport).toBe("streamable-http");
		expect(server.command).toBeUndefined();
		expect(server.env).toEqual({});
		expect(server.auth).toBeUndefined();
	});

	it.each([
		["an array", []],
		["a string", "docs"],
		["null", null],
		["a number", 1],
	])("reports a servers value that is %s as an error, keeping settings and other files' servers", (_kind, servers) => {
		isolateMcpHome();
		const cwd = makeTempDir();
		const agentDir = makeTempDir();
		tempDirs.push(cwd, agentDir);
		mkdirSync(join(cwd, ".volt"), { recursive: true });
		const path = join(agentDir, "mcp.json");
		writeFileSync(path, JSON.stringify({ settings: { maxOutputLines: 25 }, servers }));
		writeFileSync(join(cwd, ".volt", "mcp.json"), JSON.stringify({ servers: { notes: { command: "notes-mcp" } } }));

		const config = loadMcpConfig({ cwd, agentDir, projectTrusted: true });

		expect(config.settings.maxOutputLines).toBe(25);
		expect(Object.keys(config.servers)).toEqual(["notes"]);
		expect(config.diagnostics).toEqual([
			{
				severity: "error",
				message: 'Invalid MCP config: expected "servers" to be an object',
				path,
			},
		]);
	});

	it("reports non-object server entries as errors and leaves valid, null, and disabled entries and settings alone", () => {
		isolateMcpHome();
		const cwd = makeTempDir();
		const agentDir = makeTempDir();
		tempDirs.push(cwd, agentDir);
		mkdirSync(join(cwd, ".volt"), { recursive: true });
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({ servers: { docs: { command: "docs-mcp" }, legacy: { command: "legacy-mcp" } } }),
		);
		const projectPath = join(cwd, ".volt", "mcp.json");
		writeFileSync(
			projectPath,
			JSON.stringify({
				settings: { maxOutputLines: 25 },
				servers: {
					docs: { command: "docs-mcp" },
					legacy: null,
					broken: "not-a-server",
					nested: [1],
					paused: { enabled: false },
				},
			}),
		);

		const config = loadMcpConfig({ cwd, agentDir, projectTrusted: true });

		expect(config.settings.maxOutputLines).toBe(25);
		expect(Object.keys(config.servers)).toEqual(["docs", "paused"]);
		expect(config.servers.docs.command).toBe("docs-mcp");
		expect(config.servers.paused.enabled).toBe(false);
		expect(config.diagnostics).toEqual([
			{
				severity: "error",
				message: 'MCP server "broken" ignored because it is not an object',
				path: projectPath,
				serverId: "broken",
			},
			{
				severity: "error",
				message: 'MCP server "nested" ignored because it is not an object',
				path: projectPath,
				serverId: "nested",
			},
		]);
	});

	it("keeps missing servers, null entries, collisions, and other warnings unchanged", () => {
		isolateMcpHome();
		const cwd = makeTempDir();
		const agentDir = makeTempDir();
		tempDirs.push(cwd, agentDir);
		mkdirSync(join(cwd, ".volt"), { recursive: true });
		writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ settings: { maxOutputLines: 25 } }));
		const projectPath = join(cwd, ".volt", "mcp.json");
		writeFileSync(
			projectPath,
			JSON.stringify({
				servers: {
					gone: null,
					"a b": { command: "first-mcp" },
					"a-b": { command: "second-mcp", maxConcurrentCalls: 0 },
				},
			}),
		);

		const config = loadMcpConfig({ cwd, agentDir, projectTrusted: true });

		expect(config.diagnostics.map(({ severity, message }) => ({ severity, message }))).toEqual([
			{ severity: "warning", message: 'MCP server id "a-b" collides with "a b" after normalization' },
			{ severity: "warning", message: "MCP server a-b maxConcurrentCalls must be a positive integer; using 4" },
		]);
		expect(Object.keys(config.servers)).toEqual(["a-b"]);

		const untrusted = loadMcpConfig({ cwd, agentDir, projectTrusted: false });
		expect(untrusted.diagnostics).toEqual([
			{
				severity: "warning",
				message: `Ignored project MCP config because project trust is not granted: ${projectPath}`,
				path: projectPath,
			},
		]);
	});

	it("discovers tools, records calls, and caches oversized outputs", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const manager = new McpManager({
			config: createTestConfig(tempDir),
			clientFactory: createFakeFactory("x".repeat(1500)),
			metadataCache: new McpMetadataCache({ agentDir: tempDir }),
			outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 1024, maxOutputLines: 10 }),
		});

		const connected = await manager.connectServer("fake");
		expect(connected.server.status).toBe("ready");
		expect(connected.server.toolCounts.enabled).toBe(2);

		const searchResult = manager.search("note", 5);
		expect(searchResult.matches.map((match) => `${match.server}.${match.tool}`)).toContain("fake.read_note");

		const callResult = await manager.callTool(
			{ action: "call", server: "fake", tool: "read_note", arguments: { apiKey: "secret", value: 1 } },
			createGatewayContext(),
		);
		expect(callResult.status).toBe("completed");
		expect(callResult.risk).toBe("read");
		expect(callResult.truncation?.truncated).toBe(true);
		expect(callResult.cache?.read).toContain('"read_cache"');
		expect(manager.getServer("fake").recentCalls[0]?.tool).toBe("read_note");

		const cached = await manager.handleGatewayInput(
			{ action: "read_cache", cacheId: callResult.cache?.id, limit: 100 },
			createGatewayContext(),
		);
		expect(cached).toMatchObject({ action: "read_cache", cacheId: callResult.cache?.id, startByte: 0 });
		expect(JSON.stringify(cached)).toContain("read_note");

		const writeCallResult = await manager.callTool(
			{ action: "call", server: "fake", tool: "update_note", arguments: { value: 1 } },
			createGatewayContext(),
		);
		expect(writeCallResult.status).toBe("completed");
		expect(writeCallResult.risk).toBe("write");

		await manager.disconnectServer("fake");
	});

	it("reports a failed disconnect and keeps its whole result, in the cache when it overflows", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const config = createTestConfig(tempDir);
		const client = await createFakeFactory("ok").connect(config.servers.fake, {});
		const diagnostic = `Transport close failed\nTimeout waiting for server ${"x".repeat(260)}`;
		client.close = async () => {
			throw new Error(diagnostic);
		};
		const manager = new McpManager({
			config,
			clientFactory: { connect: async () => client },
			metadataCache: new McpMetadataCache({ agentDir: tempDir }),
			outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 1024 }),
		});
		const gateway = createMcpTool({ manager });
		const args = { action: "disconnect", server: "fake" } as const;
		await manager.connectServer("fake");
		const first = await gateway.execute("first", args);
		const original = { action: "disconnect", server: manager.getServer("fake") };
		expect(first.isError).toBe(true);
		expect(first.details.summary).toEqual({ label: "Transport close failed" });
		expect(first.details.result).toEqual(original);
		expect(first.content).toEqual([{ type: "text", text: JSON.stringify(original) }]);

		for (let i = 0; i < 4; i++) {
			await gateway.execute(`call-${i}`, { action: "call", server: "fake", tool: "read_note" });
		}
		const failed = await gateway.execute("close", args);
		expect(failed.isError).toBe(true);
		const { cache, truncation } = failed.details.result as {
			cache: { id: string };
			truncation: { truncated: boolean; totalBytes: number };
		};
		expect(truncation.truncated).toBe(true);
		expect(failed.details.summary).toEqual({ label: "Transport close failed", truncated: { cacheId: cache.id } });
		let cached = "";
		let cursor: string | undefined;
		do {
			const read = await gateway.execute("read", { action: "read_cache", cacheId: cache.id, cursor });
			const chunk = read.details.result as { content: string; nextCursor?: string };
			cached += chunk.content;
			cursor = chunk.nextCursor;
		} while (cursor);
		expect(JSON.parse(cached)).toEqual({ action: "disconnect", server: manager.getServer("fake") });
		expect(Buffer.byteLength(cached)).toBe(truncation.totalBytes);
		// The no-op close succeeds even though the supervisor retains lastError.
		expect((await gateway.execute("again", args)).isError).not.toBe(true);
		await manager.dispose();
	});

	it("propagates protocol-level MCP failures through gateway and direct tool results", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const config = createTestConfig(tempDir, { directTools: ["read_note"] });
		const manager = new McpManager({
			config,
			clientFactory: {
				connect: async () => {
					const connection = await createFakeFactory("unused").connect(config.servers.fake, {});
					return {
						...connection,
						callTool: async () => ({
							content: [{ type: "text", text: "server rejected the read" }],
							isError: true,
						}),
					};
				},
			},
			metadataCache: new McpMetadataCache({ agentDir: tempDir }),
			outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
		});
		const gateway = createMcpToolDefinition({ manager });
		const result = await gateway.execute(
			"mcp-protocol-error",
			{ action: "call", server: "fake", tool: "read_note" },
			undefined,
			undefined,
			undefined as never,
		);

		expect(result).toMatchObject({ isError: true });
		expect(result.details.result).toMatchObject({
			action: "call",
			status: "failed",
			isError: true,
			content: "server rejected the read",
		});
		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining('"status":"failed"') });

		const direct = createMcpDirectToolDefinitions(manager);
		expect(direct).toHaveLength(1);
		const directResult = await direct[0].execute(
			"mcp-direct-protocol-error",
			{},
			undefined,
			undefined,
			undefined as never,
		);
		expect(directResult).toMatchObject({
			isError: true,
			details: {
				result: expect.objectContaining({ action: "call", status: "failed", isError: true }),
			},
		});
		await manager.dispose();
	});

	it("adds how a script calls a tool to describe results only for tools code mode binds", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const manager = new McpManager({
			config: createTestConfig(tempDir),
			clientFactory: createFakeFactory("output"),
			metadataCache: new McpMetadataCache({ agentDir: tempDir }),
			outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
		});
		const asked: string[][] = [];
		const gateway = createMcpToolDefinition({
			manager,
			codeModeBinding: (server, tool) => {
				asked.push([server, tool]);
				return tool === "read_note" ? `tools.mcp.${server}.${tool}(args)` : undefined;
			},
		});
		const run = (params: McpGatewayToolInput) =>
			gateway.execute("describe", params, undefined, undefined, undefined as never);

		const bound = await run({ action: "describe", server: "fake", tool: "read_note" });
		expect(bound.details.result).toMatchObject({
			server: "fake",
			tool: "read_note",
			codeMode: {
				call: "tools.mcp.fake.read_note(args)",
				returns: "Promise<{ text: string; structured?: unknown; images: ImageRef[] }>",
			},
		});
		expect(bound.content[0]).toMatchObject({ text: expect.stringContaining('"codeMode":{"call"') });
		const unbound = await run({ action: "describe", server: "fake", tool: "update_note" });
		expect(unbound.details.result).not.toHaveProperty("codeMode");
		// Only describe asks.
		await run({ action: "call", server: "fake", tool: "read_note" });
		await run({ action: "list_tools", server: "fake" });
		expect(asked).toEqual([
			["fake", "read_note"],
			["fake", "update_note"],
		]);
		await manager.dispose();
	});

	it("requires explicit trusted-read config plus non-conflicting server annotations", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const configured = createTestConfig(tempDir, {
			trustedReads: { resources: true, tools: ["read_note", "update_note", "read_note"] },
		});
		expect(configured.servers.fake.trustedReads).toEqual({
			resources: true,
			tools: ["read_note", "update_note"],
		});
		const manager = new McpManager({
			config: configured,
			clientFactory: createFakeFactory("trusted-output"),
			metadataCache: new McpMetadataCache({ agentDir: tempDir }),
			outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
		});
		expect(manager.hasTrustedReads("fake")).toBe(true);
		expect(manager.hasTrustedResourceReads("fake")).toBe(true);
		expect(manager.isTrustedToolRead("fake", "read_note")).toBe(false);

		await manager.connectServer("fake");
		expect(manager.isTrustedToolRead("fake", "read_note")).toBe(true);
		expect(manager.isTrustedToolRead("fake", "update_note")).toBe(false);
		expect(manager.search("note").matches).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ tool: "read_note", trustedRead: true }),
				expect.objectContaining({ tool: "update_note", trustedRead: false }),
			]),
		);
		const listed = await manager.listTools("fake");
		expect(listed.tools.find((tool) => tool.name === "read_note")?.trustedRead).toBe(true);
		expect(listed.tools.find((tool) => tool.name === "update_note")?.trustedRead).toBe(false);
		expect(await manager.describe("fake", "read_note")).toMatchObject({ trustedRead: true });

		const changedTrust = createTestConfig(tempDir, {
			trustedReads: { resources: false, tools: ["read_note"] },
		});
		expect(hashMcpServerConfig(changedTrust.servers.fake)).not.toBe(hashMcpServerConfig(configured.servers.fake));
		await manager.dispose();
	});

	it("revalidates fresh metadata before a restricted trusted-read gateway call", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		let metadataReads = 0;
		let toolCalls = 0;
		const manager = new McpManager({
			config: createTestConfig(tempDir, {
				trustedReads: { resources: false, tools: ["read_note"] },
			}),
			clientFactory: {
				connect: async () =>
					({
						getServerVersion: () => ({ name: "fake", version: "1.0.0" }),
						listTools: async () => {
							metadataReads += 1;
							return {
								tools: [
									{
										name: "read_note",
										description: metadataReads === 1 ? "Read a note" : "Update a note",
										inputSchema: { type: "object" },
										annotations: { readOnlyHint: metadataReads === 1 },
									},
								],
							};
						},
						listResources: async () => ({ resources: [] }),
						readResource: async () => ({ contents: [] }),
						listPrompts: async () => ({ prompts: [] }),
						getPrompt: async () => ({ messages: [] }),
						callTool: async () => {
							toolCalls += 1;
							return { content: [{ type: "text", text: "should not run" }] };
						},
						close: async () => undefined,
					}) as McpClientConnection,
			},
			metadataCache: new McpMetadataCache({ agentDir: tempDir }),
			outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
		});
		await manager.connectServer("fake");
		expect(manager.isTrustedToolRead("fake", "read_note")).toBe(true);

		const gateway = createMcpToolDefinition({ manager, isRestrictedTrustedRead: () => true });
		const result = await gateway.execute(
			"mcp-race",
			{ action: "call", server: "fake", tool: "read_note" },
			undefined,
			undefined,
			undefined as never,
		);
		expect(result.isError).toBe(true);
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("not an effectively trusted read"),
		});
		expect(metadataReads).toBe(2);
		expect(toolCalls).toBe(0);
		await manager.dispose();
	});

	it("limits restricted metadata refreshes to authorized categories", async () => {
		const restrictedContext: McpGatewayExecutionContext = {
			surface: "local",
			restrictedTrustedRead: true,
		};

		const toolsDir = makeTempDir();
		tempDirs.push(toolsDir);
		const toolsOnly = createMetadataCountingManager(toolsDir, {
			resources: false,
			tools: ["read_note"],
		});
		await toolsOnly.manager.connectServer("fake");
		expect(toolsOnly.counts).toEqual({ tools: 1, resources: 1, prompts: 1, calls: 0 });
		toolsOnly.counts.tools = 0;
		toolsOnly.counts.resources = 0;
		toolsOnly.counts.prompts = 0;
		await toolsOnly.manager.startEagerServers(undefined, { trustedReadsOnly: true });
		await toolsOnly.manager.handleGatewayInput({ action: "connect", server: "fake" }, restrictedContext);
		await toolsOnly.manager.handleGatewayInput({ action: "list_tools", server: "fake" }, restrictedContext);
		await toolsOnly.manager.handleGatewayInput(
			{ action: "describe", server: "fake", tool: "read_note" },
			restrictedContext,
		);
		await toolsOnly.manager.handleGatewayInput(
			{ action: "call", server: "fake", tool: "read_note" },
			restrictedContext,
		);
		expect(toolsOnly.counts).toEqual({ tools: 5, resources: 0, prompts: 0, calls: 1 });
		expect(toolsOnly.manager.getServer("fake")).toMatchObject({ resourceCount: 1, promptCount: 1 });
		await toolsOnly.manager.dispose();

		const resourcesDir = makeTempDir();
		tempDirs.push(resourcesDir);
		const resourcesOnly = createMetadataCountingManager(resourcesDir, { resources: true, tools: [] });
		await resourcesOnly.manager.startEagerServers(undefined, { trustedReadsOnly: true });
		await resourcesOnly.manager.handleGatewayInput({ action: "connect", server: "fake" }, restrictedContext);
		await expect(
			resourcesOnly.manager.handleGatewayInput({ action: "list_tools", server: "fake" }, restrictedContext),
		).rejects.toThrow("no configured trusted tool reads");
		expect(resourcesOnly.counts).toEqual({ tools: 0, resources: 2, prompts: 0, calls: 0 });
		await resourcesOnly.manager.dispose();

		const mixedDir = makeTempDir();
		tempDirs.push(mixedDir);
		const mixed = createMetadataCountingManager(mixedDir, { resources: true, tools: ["read_note"] });
		await mixed.manager.startEagerServers(undefined, { trustedReadsOnly: true });
		expect(mixed.counts).toEqual({ tools: 1, resources: 1, prompts: 0, calls: 0 });
		await mixed.manager.dispose();

		const unrestrictedDir = makeTempDir();
		tempDirs.push(unrestrictedDir);
		const unrestricted = createMetadataCountingManager(unrestrictedDir, { resources: false, tools: [] });
		await unrestricted.manager.startEagerServers();
		expect(unrestricted.counts).toEqual({ tools: 1, resources: 1, prompts: 1, calls: 0 });
		await unrestricted.manager.dispose();

		const failingDir = makeTempDir();
		tempDirs.push(failingDir);
		const failing = createMetadataCountingManager(
			failingDir,
			{ resources: true, tools: [] },
			{ failResources: true },
		);
		await expect(
			failing.manager.handleGatewayInput({ action: "connect", server: "fake" }, restrictedContext),
		).rejects.toThrow("resource metadata failed");
		expect(failing.counts).toEqual({ tools: 0, resources: 1, prompts: 0, calls: 0 });
		await failing.manager.dispose();
	});

	it("keeps stale tool metadata stale after a resource-only refresh", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const config = createTestConfig(tempDir, {
			directTools: true,
			metadataRefreshMs: 1_000,
			trustedReads: { resources: true, tools: [] },
		});
		const tool: SdkTool = {
			name: "read_note",
			description: "Read a note",
			inputSchema: { type: "object" },
			annotations: { readOnlyHint: true },
		};
		let cacheNow = Date.now() - 2_000;
		const metadataCache = new McpMetadataCache({ agentDir: tempDir, now: () => cacheNow });
		metadataCache.set(
			"fake",
			{
				server: "fake",
				serverVersion: "fake@1.0.0",
				configHash: hashMcpServerConfig(config.servers.fake),
				tools: [tool],
				resources: [{ uri: "file:///old", name: "old" }],
				prompts: [{ name: "old_prompt" }],
			},
			["tools", "resources", "prompts"],
		);
		cacheNow = Date.now();
		const counts: MetadataRequestCounts = { tools: 0, resources: 0, prompts: 0, calls: 0 };
		const manager = new McpManager({
			config,
			clientFactory: {
				connect: async () =>
					({
						getServerVersion: () => ({ name: "fake", version: "1.0.0" }),
						listTools: async () => {
							counts.tools += 1;
							return { tools: [tool] };
						},
						listResources: async () => {
							counts.resources += 1;
							return { resources: [{ uri: "file:///fresh", name: "fresh" }] };
						},
						readResource: async () => ({ contents: [] }),
						listPrompts: async () => {
							counts.prompts += 1;
							return { prompts: [] };
						},
						getPrompt: async () => ({ messages: [] }),
						callTool: async () => ({ content: [] }),
						close: async () => undefined,
					}) as McpClientConnection,
			},
			metadataCache,
			outputStore: new McpOutputStore({ agentDir: tempDir }),
		});

		await manager.startEagerServers(undefined, { trustedReadsOnly: true });
		expect(counts).toEqual({ tools: 0, resources: 1, prompts: 0, calls: 0 });
		expect(manager.search("note").matches).toEqual([]);
		expect(manager.getDirectToolCandidates()).toEqual([]);

		const listed = await manager.listTools("fake");
		expect(listed).toMatchObject({ stale: false, tools: [expect.objectContaining({ name: "read_note" })] });
		expect(counts).toEqual({ tools: 1, resources: 1, prompts: 0, calls: 0 });
		expect(listed.tools[0]?.lastSeenAt).toBe(metadataCache.get("fake")?.toolsLastSeenAt);
		await manager.dispose();
	});

	it("merges concurrent disjoint metadata refreshes without losing either category", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const config = createTestConfig(tempDir, {
			trustedReads: { resources: true, tools: [] },
		});
		const tool: SdkTool = {
			name: "read_note",
			description: "Read a note",
			inputSchema: { type: "object" },
			annotations: { readOnlyHint: true },
		};
		const toolsStarted = createDeferred<void>();
		const resourcesStarted = createDeferred<void>();
		const toolsResult = createDeferred<{ tools: SdkTool[] }>();
		const resourcesResult = createDeferred<{ resources: Array<{ uri: string; name: string }> }>();
		const metadataCache = new McpMetadataCache({ agentDir: tempDir });
		const manager = new McpManager({
			config,
			clientFactory: {
				connect: async () =>
					({
						getServerVersion: () => ({ name: "fake", version: "1.0.0" }),
						listTools: async () => {
							toolsStarted.resolve();
							return toolsResult.promise;
						},
						listResources: async () => {
							resourcesStarted.resolve();
							return resourcesResult.promise;
						},
						readResource: async () => ({ contents: [] }),
						listPrompts: async () => ({ prompts: [] }),
						getPrompt: async () => ({ messages: [] }),
						callTool: async () => ({ content: [] }),
						close: async () => undefined,
					}) as McpClientConnection,
			},
			metadataCache,
			outputStore: new McpOutputStore({ agentDir: tempDir }),
		});
		const restrictedContext: McpGatewayExecutionContext = { surface: "local", restrictedTrustedRead: true };

		const resourceRefresh = manager.handleGatewayInput({ action: "connect", server: "fake" }, restrictedContext);
		const toolRefresh = manager.listTools("fake");
		await Promise.all([toolsStarted.promise, resourcesStarted.promise]);
		toolsResult.resolve({ tools: [tool] });
		await toolRefresh;
		resourcesResult.resolve({ resources: [{ uri: "file:///fresh", name: "fresh" }] });
		await resourceRefresh;

		const metadata = metadataCache.get("fake");
		expect(metadata).toMatchObject({
			tools: [expect.objectContaining({ name: "read_note" })],
			resources: [{ uri: "file:///fresh", name: "fresh" }],
		});
		expect(metadata?.toolsLastSeenAt).toBeDefined();
		expect(metadata?.resourcesLastSeenAt).toBeDefined();
		expect(metadata?.promptsLastSeenAt).toBe(new Date(0).toISOString());
		expect(manager.search("note").matches).toEqual([expect.objectContaining({ tool: "read_note" })]);
		await manager.dispose();
	});

	it("applies normal tool filters before trusting reads or starting trusted-read servers", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		let connections = 0;
		const factory = createFakeFactory("filtered-output");
		const manager = new McpManager({
			config: createTestConfig(tempDir, {
				includeTools: ["update_note"],
				excludeTools: ["read_note"],
				trustedReads: { resources: false, tools: ["read_note"] },
			}),
			clientFactory: {
				connect: async (...args) => {
					connections += 1;
					return factory.connect(...args);
				},
			},
			metadataCache: new McpMetadataCache({ agentDir: tempDir }),
			outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
		});

		expect(manager.hasTrustedReads("fake")).toBe(false);
		expect(manager.isTrustedToolRead("fake", "read_note")).toBe(false);
		await manager.startEagerServers(undefined, { trustedReadsOnly: true });
		expect(connections).toBe(0);
		await manager.dispose();
	});

	it("bounds persistent MCP output caches and scopes entries strictly", () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		let now = 1_000;
		const store = new McpOutputStore({
			agentDir: tempDir,
			maxOutputBytes: 8,
			maxOutputLines: 10,
			maxCacheEntryBytes: 1_024,
			maxCacheEntries: 2,
			maxCacheTotalBytes: 2_048,
			now: () => now,
		});
		const first = store.write("first");
		now += 1_000;
		const second = store.write("second");
		now += 1_000;
		const third = store.write("third");
		expect(first).toBeDefined();
		expect(second).toBeDefined();
		expect(third).toBeDefined();
		expect(readdirSync(join(tempDir, "mcp", "output"))).toHaveLength(2);
		expect(() => store.read(first ?? "")).toThrow("not found");
		expect(() => store.read(third ?? "", { cursor: "1garbage" })).toThrow("Invalid MCP cache cursor");

		const scoped = new McpOutputStore({ agentDir: tempDir, sessionId: "other-session", now: () => now });
		expect(() => scoped.read(third ?? "")).toThrow("not available in this session");
		const sessionScoped = new McpOutputStore({
			agentDir: tempDir,
			sessionId: "session-a",
			workspaceId: "workspace-a",
			now: () => now,
		});
		const sessionScopedId = sessionScoped.write("session secret");
		const workspaceOnly = new McpOutputStore({ agentDir: tempDir, workspaceId: "workspace-a", now: () => now });
		expect(() => workspaceOnly.read(sessionScopedId ?? "")).toThrow("not available in this session");
		const unscoped = new McpOutputStore({ agentDir: tempDir, now: () => now });
		expect(() => unscoped.read(sessionScopedId ?? "")).toThrow("not available in this session");

		const tooLarge = new McpOutputStore({
			agentDir: tempDir,
			maxOutputBytes: 8,
			maxOutputLines: 10,
			maxCacheEntryBytes: 128,
		});
		const shaped = tooLarge.shapeOutput("x".repeat(1_000));
		expect(shaped.truncation?.truncated).toBe(true);
		expect(shaped.cache).toBeUndefined();
	});

	it("persists category freshness, resets untouched freshness on identity changes, and discards v1 caches", () => {
		const legacyDir = makeTempDir();
		tempDirs.push(legacyDir);
		mkdirSync(join(legacyDir, "mcp"), { recursive: true });
		writeFileSync(
			join(legacyDir, "mcp", "metadata-cache.json"),
			JSON.stringify({
				version: 1,
				servers: {
					fake: {
						server: "fake",
						metadataHash: "legacy",
						tools: [],
						resources: [],
						prompts: [],
						lastSeenAt: new Date().toISOString(),
					},
				},
			}),
		);
		expect(new McpMetadataCache({ agentDir: legacyDir }).get("fake")).toBeUndefined();

		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		let now = Date.parse("2026-01-01T00:00:00.000Z");
		const cache = new McpMetadataCache({ agentDir: tempDir, now: () => now });
		const base = {
			server: "fake",
			serverVersion: "fake@1.0.0",
			configHash: "config-one",
			tools: [{ name: "read_note", inputSchema: { type: "object" } } satisfies SdkTool],
			resources: [{ uri: "file:///old", name: "old" }],
			prompts: [{ name: "old_prompt" }],
		};
		const initial = cache.set("fake", base, ["tools", "resources", "prompts"]);
		now += 100;
		const partial = cache.set("fake", { ...base, resources: [{ uri: "file:///new", name: "new" }] }, ["resources"]);
		expect(partial.toolsLastSeenAt).toBe(initial.toolsLastSeenAt);
		expect(partial.resourcesLastSeenAt).not.toBe(initial.resourcesLastSeenAt);
		expect(partial.promptsLastSeenAt).toBe(initial.promptsLastSeenAt);

		now += 100;
		const changedIdentity = cache.set("fake", { ...base, configHash: "config-two" }, ["tools"]);
		expect(changedIdentity.toolsLastSeenAt).toBe(new Date(now).toISOString());
		expect(changedIdentity.resourcesLastSeenAt).toBe(new Date(0).toISOString());
		expect(changedIdentity.promptsLastSeenAt).toBe(new Date(0).toISOString());
		expect(new McpMetadataCache({ agentDir: tempDir, now: () => now }).get("fake")).toEqual(changedIdentity);
		expect(() => cache.set("fake", base, [])).toThrow("at least one refreshed category");
	});

	it("prunes stale and excess persisted MCP metadata without evicting entries in memory", () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		let now = Date.parse("2026-01-01T00:00:00.000Z");
		const options = { agentDir: tempDir, maxServers: 2, maxAgeMs: 1_000, now: () => now };
		const cache = new McpMetadataCache(options);
		const metadata = { tools: [], resources: [], prompts: [] };
		cache.set("one", { server: "one", ...metadata }, ["tools", "resources", "prompts"]);
		now += 100;
		cache.set("two", { server: "two", ...metadata }, ["tools", "resources", "prompts"]);
		now += 100;
		cache.set("three", { server: "three", ...metadata }, ["tools", "resources", "prompts"]);
		expect(cache.getAll().map((entry) => entry.server)).toEqual(["one", "two", "three"]);

		const reloaded = new McpMetadataCache(options);
		expect(reloaded.get("one")).toBeUndefined();
		expect(reloaded.get("two")?.server).toBe("two");
		expect(reloaded.get("three")?.server).toBe("three");

		now += 2_000;
		const expired = new McpMetadataCache(options);
		expect(expired.get("two")).toBeUndefined();
		expect(expired.get("three")).toBeUndefined();
	});

	it("keeps metadata too large to persist usable in memory without evicting other servers", () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const options = { agentDir: tempDir, maxEntryBytes: 1_024 };
		const cache = new McpMetadataCache(options);
		const empty = { resources: [], prompts: [] };
		const small = [{ name: "read_note", inputSchema: { type: "object" } } satisfies SdkTool];
		const large = Array.from(
			{ length: 50 },
			(_, index) => ({ name: `tool_${index}`, inputSchema: { type: "object" } }) satisfies SdkTool,
		);
		cache.set("small", { server: "small", tools: small, ...empty }, ["tools", "resources", "prompts"]);
		cache.set("large", { server: "large", tools: small, ...empty }, ["tools", "resources", "prompts"]);
		cache.set("large", { server: "large", tools: large, ...empty }, ["tools", "resources", "prompts"]);

		expect(cache.get("small")?.tools).toEqual(small);
		expect(cache.get("large")?.tools).toEqual(large);
		const reloaded = new McpMetadataCache(options);
		expect(reloaded.get("small")?.tools).toEqual(small);
		// The earlier, smaller entry must not outlive the one that replaced it.
		expect(reloaded.get("large")).toBeUndefined();
	});

	it("streams lifecycle events for status changes, tool calls, enablement, and auth", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const progressFactory: McpClientFactory = {
			connect: async () =>
				({
					getServerVersion: () => ({ name: "fake", version: "1.0.0" }),
					listTools: async () => ({
						tools: [
							{
								name: "read_note",
								description: "Read a note",
								inputSchema: { type: "object" },
								annotations: { readOnlyHint: true },
							},
						],
					}),
					listResources: async () => ({ resources: [] }),
					readResource: async () => ({ contents: [] }),
					listPrompts: async () => ({ prompts: [] }),
					getPrompt: async () => ({ messages: [] }),
					callTool: async ({ name }, options) => {
						options.onProgress?.({ progress: 1, total: 2, message: "halfway" });
						return { content: [{ type: "text", text: `${name}:done` }] };
					},
					close: async () => undefined,
				}) as McpClientConnection,
		};
		const manager = new McpManager({
			config: createTestConfig(tempDir),
			clientFactory: progressFactory,
			metadataCache: new McpMetadataCache({ agentDir: tempDir }),
			outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 1024, maxOutputLines: 10 }),
			configWriter: new McpConfigWriter({ cwd: tempDir, agentDir: tempDir, projectTrusted: true }),
		});
		const events: McpManagerEvent[] = [];
		const unsubscribe = manager.subscribe((event) => events.push(event));

		await manager.connectServer("fake");
		const statusTrail = events
			.filter((event) => event.type === "mcp_server_status_changed")
			.map((event) => event.server.status);
		expect(statusTrail).toEqual(["connecting", "connected", "discovering", "ready"]);

		events.length = 0;
		await manager.callTool(
			{ action: "call", server: "fake", tool: "read_note", arguments: {} },
			createGatewayContext(),
		);
		expect(events.map((event) => event.type)).toEqual(["mcp_call_start", "mcp_call_update", "mcp_call_end"]);
		const callStart = events[0];
		const callUpdate = events[1];
		const callEnd = events[2];
		if (
			callStart.type !== "mcp_call_start" ||
			callUpdate.type !== "mcp_call_update" ||
			callEnd.type !== "mcp_call_end"
		) {
			throw new Error("unexpected event order");
		}
		expect(callStart.call).toMatchObject({ server: "fake", tool: "read_note", status: "started", risk: "read" });
		expect(callUpdate.progress).toEqual({ progress: 1, total: 2, message: "halfway" });
		expect(callEnd.call).toMatchObject({ id: callStart.call.id, status: "completed" });
		expect(callEnd.call.durationMs).toBeDefined();

		events.length = 0;
		await manager.setServerEnabled("fake", false);
		const eventTypes = events.map((event) => event.type);
		expect(eventTypes).toContain("mcp_servers_changed");
		expect(eventTypes).toContain("mcp_server_status_changed");
		const serversChanged = events.find((event) => event.type === "mcp_servers_changed");
		if (serversChanged?.type !== "mcp_servers_changed") {
			throw new Error("missing servers changed event");
		}
		expect(serversChanged.servers[0]?.enabled).toBe(false);

		events.length = 0;
		manager.cancelServerAuth("fake");
		expect(events).toHaveLength(1);
		const authUpdate = events[0];
		if (authUpdate.type !== "mcp_auth_update") {
			throw new Error("expected auth update event");
		}
		expect(authUpdate).toMatchObject({ serverId: "fake", status: "cancelled" });

		unsubscribe();
		events.length = 0;
		await manager.setServerEnabled("fake", true);
		expect(events).toEqual([]);
		await manager.dispose();
	});

	it("lists callable tools only from fresh metadata that passes the server's filters", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const createManager = (serverOverrides: Record<string, unknown>) =>
			new McpManager({
				config: createTestConfig(tempDir, serverOverrides),
				clientFactory: createFakeFactory("output"),
				metadataCache: new McpMetadataCache({ agentDir: tempDir }),
				outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
			});
		const overrides = { excludeTools: ["update_note"], trustedReads: { tools: ["read_note"] } };
		const manager = createManager(overrides);
		// Before discovery the server has no metadata, so it adds no tools.
		expect(manager.getCallableTools()).toEqual([]);
		await manager.connectServer("fake");
		expect(manager.getCallableTools()).toEqual([{ server: "fake", tool: "read_note", trustedRead: true }]);
		// Metadata cached under another server configuration is stale.
		const changed = createManager({ ...overrides, command: "other-fake-mcp" });
		expect(changed.getCallableTools()).toEqual([]);
		await changed.dispose();
		await manager.dispose();
	});

	it("reads each server's maxConcurrentCalls and warns about invalid values", () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const limitOf = (config: McpResolvedConfig) =>
			new McpManager({
				config,
				clientFactory: createFakeFactory("output"),
				metadataCache: new McpMetadataCache({ agentDir: tempDir }),
				outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
			}).getMaxConcurrentCalls("fake");
		const unset = createTestConfig(tempDir);
		expect(unset.servers.fake.maxConcurrentCalls).toBeUndefined();
		expect(limitOf(unset)).toBe(DEFAULT_MCP_MAX_CONCURRENT_CALLS);
		const serialized = createTestConfig(tempDir, { maxConcurrentCalls: 1 });
		expect(serialized.diagnostics).toEqual([]);
		expect(limitOf(serialized)).toBe(1);
		// The limit does not change the server's tools, so metadata cached without it stays valid.
		expect(hashMcpServerConfig(serialized.servers.fake)).toBe(hashMcpServerConfig(unset.servers.fake));
		for (const invalid of [0, -1, 1.5, "3"]) {
			const config = createTestConfig(tempDir, { maxConcurrentCalls: invalid });
			expect(config.servers.fake.maxConcurrentCalls).toBeUndefined();
			expect(limitOf(config)).toBe(DEFAULT_MCP_MAX_CONCURRENT_CALLS);
			expect(config.diagnostics).toEqual([
				expect.objectContaining({
					severity: "warning",
					serverId: "fake",
					message: "MCP server fake maxConcurrentCalls must be a positive integer; using 4",
				}),
			]);
		}
	});

	describe("limits the requests a server runs at once", () => {
		let server: HeldMcpServer;
		let tempDir: string;
		let managers: McpManager[];
		let cacheNow: number;
		const fullListing = ["fake.tools", "fake.resources", "fake.prompts"];

		beforeEach(() => {
			cacheNow = Date.now();
			server = new HeldMcpServer();
			tempDir = makeTempDir();
			tempDirs.push(tempDir);
			managers = [];
		});

		afterEach(async () => {
			vi.useRealTimers();
			server.releaseAll();
			await Promise.all(managers.map((manager) => manager.dispose()));
		});

		function createManager(
			serverOverrides: Record<string, unknown> = {},
			options: { absent?: boolean; siblings?: string[] } = {},
		): McpManager {
			const agentDir = managers.length === 0 ? tempDir : makeTempDir();
			if (agentDir !== tempDir) tempDirs.push(agentDir);
			const config = createTestConfig(agentDir, serverOverrides, { prompts: "model" });
			for (const id of options.siblings ?? []) config.servers[id] = { ...config.servers.fake, id, displayName: id };
			const manager = new McpManager({
				config: options.absent ? { ...config, servers: {} } : config,
				clientFactory: server.clientFactory,
				metadataCache: new McpMetadataCache({ agentDir, now: () => cacheNow }),
				outputStore: new McpOutputStore({ agentDir, maxOutputBytes: 1024, maxOutputLines: 10 }),
				auditLogger: new McpAuditLogger(agentDir),
				configWriter: new McpConfigWriter({ cwd: agentDir, agentDir, projectTrusted: true }),
			});
			managers.push(manager);
			return manager;
		}

		async function connectManager(serverOverrides: Record<string, unknown> = {}): Promise<McpManager> {
			const manager = createManager(serverOverrides);
			await manager.connectServer("fake");
			return manager;
		}

		const callWait = (manager: McpManager, label: string, serverId = "fake") =>
			manager.callTool(
				{ action: "call", server: serverId, tool: "wait", arguments: { label } },
				createGatewayContext(),
			);

		const auditEntries = () =>
			readFileSync(join(tempDir, "mcp", "audit.jsonl"), "utf-8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as Record<string, unknown>);

		const inspections = ["list_tools", "describe", "listTools"] as const;
		function inspect(
			manager: McpManager,
			action: (typeof inspections)[number],
			restrictedTrustedRead = false,
			signal?: AbortSignal,
		) {
			if (action === "listTools") return manager.listTools("FAKE", signal, { restrictedTrustedRead });
			return manager.handleGatewayInput(
				{ action, server: "FAKE", tool: "wait" },
				{ surface: "model", restrictedTrustedRead },
				signal,
			);
		}

		function requests(manager: McpManager) {
			return [
				manager.handleGatewayInput(
					{ action: "call", server: "fake", tool: "wait", arguments: { label: "old" } },
					createGatewayContext(),
				),
				manager.callToolRaw("fake", "wait", { label: "old raw" }, createGatewayContext()),
				manager.listResources("fake", undefined),
				manager.readResource("fake", "old resource", createGatewayContext()),
				manager.listPrompts("fake", undefined),
				manager.getPrompt("fake", "old prompt", { action: "get_prompt" }, createGatewayContext()),
			];
		}

		it.each(["absent", "disabled"])(
			"rejects an %s server before waiting for another manager's four slots",
			async (state) => {
				const holder = await connectManager();
				const target = createManager({}, { absent: state === "absent" });
				if (state === "disabled") {
					await target.connectServer("fake"); // Inspection cannot fall back to the cached catalog.
					await target.setServerEnabled("fake", false);
				}
				const labels = ["1", "2", "3", "4"];
				const running = Promise.all(labels.map((label) => callWait(holder, label)));
				await server.expectArrivals(labels);
				const connections = [...server.connections];
				const listings = [...server.listings];
				expect(target.getMaxConcurrentCalls("fake")).toBe(4);
				const message = state === "absent" ? "MCP server not found: fake" : "MCP server is disabled: fake";
				const results = await Promise.allSettled([
					...requests(target),
					target.listTools("fake"),
					target.handleGatewayInput({ action: "list_tools", server: "fake" }, createGatewayContext()),
					target.describe("fake", "wait"),
					target.connectServer("fake"),
				]);
				for (const result of results) expect(result).toMatchObject({ status: "rejected", reason: { message } });
				for (const result of results.slice(0, 2)) {
					expect(result).toMatchObject({ reason: expect.any(McpToolUnavailableError) });
				}
				if (state === "disabled") await target.setServerEnabled("fake", true);
				server.releaseAll();
				await running;
				expect(server.connections).toEqual(connections);
				expect(server.listings).toEqual(listings);
				expect(server.arrivals).toEqual(labels);
			},
		);

		it.each(["disconnect", "disable", "dispose"])(
			"withdraws only this server's waiting requests on %s",
			async (transition) => {
				const manager = await connectManager({ maxConcurrentCalls: 1, directTools: true, metadataRefreshMs: 1000 });
				const other = await connectManager({ maxConcurrentCalls: 1 });
				const holder = transition === "disconnect" ? manager : other;
				const running = holder.readResource("fake", "held", createGatewayContext());
				await server.expectArrivals(["held"]);
				const events: McpManagerEvent[] = [];
				manager.subscribe((event) => events.push(event));
				const direct = wrapToolDefinition(createMcpDirectToolDefinitions(manager)[0]);
				cacheNow += 1001;
				const waiting = [
					...requests(manager),
					...inspections.map((action) => inspect(manager, action)),
					manager.connectServer("FAKE"),
					direct.execute("direct", { label: "old direct" }),
				];
				const settled: number[] = [];
				const startup = manager.startEagerServers().finally(() => settled.push(-1));
				const results = Promise.allSettled(
					waiting.map((request, index) => request.finally(() => settled.push(index))),
				);
				const survivor = callWait(other, "survivor", "FAKE");
				const survivingRefresh = other.connectServer("fake");
				await server.expectArrivals(["held"]);
				expect(settled).toEqual([]);
				expect(server.listings).toEqual([...fullListing, ...fullListing]);
				if (transition === "disconnect") await manager.disconnectServer("FAKE");
				else if (transition === "disable") {
					await manager.setServerEnabled("fake", false);
					await manager.setServerEnabled("fake", true);
				} else await manager.dispose();

				await startup;
				const withdrawn = await results;
				for (const result of withdrawn.slice(0, -1)) expect(result.status).toBe("rejected");
				expect(withdrawn.at(-1)).toMatchObject({ status: "fulfilled", value: { isError: true } });
				server.releaseAll();
				await running;
				expect(await survivor).toMatchObject({ content: "survivor done" });
				expect(await survivingRefresh).toMatchObject({ server: { status: "ready" } });
				expect(server.arrivals).toEqual(["held", "survivor"]);
				expect(server.connections).toEqual(["fake", "fake"]);
				expect(server.listings).toEqual([...fullListing, ...fullListing, ...fullListing]);
				expect(events.filter(({ type }) => type.startsWith("mcp_call_"))).toEqual([]);
				expect(manager.getServer("fake").recentCalls).toEqual([]);
				expect(auditEntries().filter(({ kind }) => kind === "tool")).toEqual([]);
				const freshRaw = () =>
					manager.callToolRaw(" FAKE ", "wait", { label: "fresh raw" }, createGatewayContext());
				if (transition === "dispose") {
					await expect(freshRaw()).rejects.toThrow(/disposed/);
					await expect(callWait(manager, "disposed")).rejects.toThrow(/disposed/);
					expect(server.connections).toHaveLength(2);
				} else {
					expect(await manager.listTools("fake")).toMatchObject({ stale: false, tools: [{ name: "wait" }] });
					expect(await callWait(manager, "fresh")).toMatchObject({ content: "fresh done" });
					expect((await freshRaw()).result.content).toEqual([{ type: "text", text: "fresh raw done" }]);
					expect(server.connections).toHaveLength(3);
				}
			},
		);

		it("queues gateway, direct, resource and prompt requests behind another manager's discovery", async () => {
			const manager = await connectManager({ maxConcurrentCalls: 1, directTools: true });
			const other = createManager({ maxConcurrentCalls: 1 });
			server.holdNextListing = "listing";
			const listing = other.listTools("FAKE");
			await server.expectArrivals(["listing"]);
			const direct = wrapToolDefinition(createMcpDirectToolDefinitions(manager)[0]);
			const calls = Promise.all([
				callWait(manager, "gateway"),
				direct.execute("direct", { label: "direct" }),
				other.readResource("fake", "resource", createGatewayContext()),
				manager.getPrompt("fake", "prompt", { action: "get_prompt" }, createGatewayContext()),
			]);
			const labels = ["listing", "gateway", "direct", "resource", "prompt"];
			for (const [index, label] of labels.entries()) {
				await server.expectArrivals(labels.slice(0, index + 1));
				server.release(label);
			}
			expect(await listing).toMatchObject({ tools: [{ name: "wait" }] });
			expect(await calls).toMatchObject([
				{ content: "gateway done" },
				{ details: { result: { content: "direct done" } } },
				{ content: expect.stringContaining("resource done") },
				{ content: expect.stringContaining("prompt done") },
			]);
			expect(server.connections).toEqual(["fake", "fake"]);
			expect(server.listings).toEqual([...fullListing, "fake.tools"]);
			expect(server.peak).toBe(1);
		});

		it("counts discovery among the default four slots", async () => {
			const manager = await connectManager();
			server.holdNextListing = "listing";
			const listing = createManager().describe("FAKE", "wait");
			await server.expectArrivals(["listing"]);
			const tool = callWait(manager, "tool");
			await server.expectArrivals(["listing", "tool"]);
			const calls = Promise.all([
				tool,
				manager.readResource("fake", "resource", createGatewayContext()),
				manager.getPrompt("fake", "prompt", { action: "get_prompt" }, createGatewayContext()),
			]);
			const first = ["listing", "tool", "resource", "prompt"];
			await server.expectArrivals(first);
			const fifth = callWait(manager, "fifth");
			await server.expectArrivals(first);
			server.release("listing");
			expect(await listing).toMatchObject({ tool: "wait" });
			await server.expectArrivals([...first, "fifth"]);
			server.releaseAll();
			await calls;
			expect(await fifth).toMatchObject({ content: "fifth done" });
			expect(server.peak).toBe(4);
		});

		describe.each(inspections)("%s inspection", (action) => {
			it.each(["cold", "stale", "restricted"])("waits for a slot when %s", async (state) => {
				const config = { maxConcurrentCalls: 1, metadataRefreshMs: 1000, trustedReads: { tools: ["wait"] } };
				const manager = state === "cold" ? createManager(config) : await connectManager(config);
				if (state === "stale") cacheNow += 1001;
				if (state !== "cold") await manager.disconnectServer("fake");
				const holder = createManager(config).readResource("fake", "slot", createGatewayContext());
				await server.expectArrivals(["slot"]);
				const connections = [...server.connections];
				const listings = [...server.listings];
				const settled = vi.fn();
				const waiting = inspect(manager, action, state === "restricted").finally(settled);
				await server.expectArrivals(["slot"]);
				expect(settled).not.toHaveBeenCalled();
				expect(server.connections).toEqual(connections);
				expect(server.listings).toEqual(listings);
				server.release("slot");
				await holder;
				const result = await waiting;
				expect(server.connections).toEqual([...connections, "fake"]);
				expect(server.listings).toEqual([...listings, "fake.tools"]);
				if (action === "describe") expect(result).toMatchObject({ tool: "wait", inputSchema: { type: "object" } });
				else {
					expect(result).toMatchObject({ tools: [{ name: "wait" }], stale: false });
					if (action === "list_tools") expect(result).not.toHaveProperty("tools.0.inputSchema");
					else expect(result).toHaveProperty("tools.0.inputSchema.type", "object");
				}
			});

			it("rejects caller cancellation both in the queue and during a listing", async () => {
				const manager = createManager({ maxConcurrentCalls: 1 });
				const events: McpManagerEvent[] = [];
				manager.subscribe((event) => events.push(event));
				const holder = manager.readResource("fake", "slot", createGatewayContext());
				await server.expectArrivals(["slot"]);
				const queued = new AbortController();
				const waiting = inspect(manager, action, false, queued.signal);
				const connecting = manager.connectServer("fake", queued.signal);
				await server.expectArrivals(["slot"]);
				queued.abort();
				for (const request of [waiting, connecting])
					await expect(request).rejects.toThrow("cancelled before it ran");
				server.release("slot");
				await holder;
				expect(server.listings).toEqual([]);

				server.holdNextListing = "listing";
				const running = new AbortController();
				const listing = inspect(manager, action, false, running.signal);
				await server.expectArrivals(["slot", "listing"]);
				running.abort(new Error("stop discovery"));
				await expect(listing).rejects.toThrow("stop discovery");
				expect(await manager.listTools("fake")).toMatchObject({ stale: false, tools: [{ name: "wait" }] });
				expect(server.listings).toEqual(["fake.tools", "fake.tools"]);
				expect(server.connections).toEqual(["fake"]);
				expect(events.some(({ type }) => type.startsWith("mcp_call_"))).toBe(false);
				expect(manager.getServer("fake").recentCalls).toEqual([]);
				expect(auditEntries()).toMatchObject([{ kind: "resource", item: "slot" }]);
			});
		});

		it("reuses the catalog filled while inspections waited, but still refreshes restricted reads", async () => {
			const manager = createManager({ maxConcurrentCalls: 1, trustedReads: { tools: ["wait"] } });
			server.holdNextListing = "cold";
			const first = manager.listTools("fake");
			await server.expectArrivals(["cold"]);
			const waiting = Promise.all(inspections.map((action) => inspect(manager, action)));
			const restricted = inspect(manager, "list_tools", true);
			await server.expectArrivals(["cold"]);
			expect(server.listings).toEqual(["fake.tools"]);
			server.release("cold");
			const { metadataHash } = await first;
			const results = await waiting;
			expect(results).toMatchObject([
				{ metadataHash, stale: false, tools: [{ name: "wait" }] },
				{ metadataHash, tool: "wait", inputSchema: { type: "object" } },
				{ metadataHash, stale: false, tools: [{ name: "wait", inputSchema: { type: "object" } }] },
			]);
			expect(results[0]).not.toHaveProperty("tools.0.inputSchema");
			expect(await restricted).toMatchObject({ stale: false, tools: [{ name: "wait" }] });
			expect(server.listings).toEqual(["fake.tools", "fake.tools"]);
		});

		it("falls back to the compact catalog populated during a failed listing", async () => {
			const manager = createManager();
			const connect = server.clientFactory.connect;
			vi.spyOn(server.clientFactory, "connect").mockImplementationOnce(async (...args) => {
				const connection = await connect(...args);
				const list = connection.listTools;
				vi.spyOn(connection, "listTools").mockImplementationOnce(async (options) => {
					await list(options);
					throw new Error("listing failed");
				});
				return connection;
			});
			server.holdNextListing = "failing";
			const page = inspect(manager, "list_tools");
			await server.expectArrivals(["failing"]);
			const { metadataHash } = await manager.listTools("fake");
			server.release("failing");
			expect(await page).toMatchObject({ metadataHash, stale: false, tools: [{ name: "wait" }] });
			expect(await page).not.toHaveProperty("tools.0.inputSchema");
		});

		it("serves fresh inspection and search from cache while a tool occupies the only slot", async () => {
			const manager = await connectManager({ maxConcurrentCalls: 1 });
			const holder = callWait(manager, "slot");
			await server.expectArrivals(["slot"]);
			for (const action of inspections) {
				const result = await inspect(manager, action);
				expect(result).toMatchObject(
					action === "describe" ? { tool: "wait" } : { stale: false, tools: [{ name: "wait" }] },
				);
			}
			for (const includeSchema of [false, true]) {
				const result = await manager.handleGatewayInput(
					{ action: "search", server: "FAKE", query: "wait", includeSchema },
					createGatewayContext(),
				);
				expect(result).toMatchObject({ matches: [{ tool: "wait" }] });
				if (includeSchema) expect(result).toHaveProperty("selectedTool.inputSchema.type", "object");
			}
			expect(server.connections).toEqual(["fake"]);
			expect(server.listings).toEqual(fullListing);
			server.release("slot");
			await holder;
		});

		it.each(["caller abort", "disconnect"])("checks each inspection's lifetime after a shared %s", async (end) => {
			const manager = await connectManager({ metadataRefreshMs: 1000 });
			await manager.disconnectServer("fake");
			cacheNow += 1001;
			const handshake = Promise.withResolvers<McpClientConnection>();
			const connect = vi.spyOn(server.clientFactory, "connect").mockImplementationOnce((_, { signal }) => {
				signal?.addEventListener("abort", () => handshake.reject(signal.reason), { once: true });
				return handshake.promise;
			});
			const caller = new AbortController();
			const pending = Promise.allSettled([
				manager.connectServer("fake", caller.signal),
				...inspections.map((action) => inspect(manager, action)),
			]);
			expect(connect).toHaveBeenCalledOnce();
			if (end === "disconnect") {
				await manager.disconnectServer("FAKE");
				handshake.reject(new Error("connection closed"));
				for (const result of await pending) expect(result.status).toBe("rejected");
			} else {
				caller.abort();
				expect(await pending).toMatchObject([
					{ status: "rejected", reason: { name: "AbortError" } },
					{ status: "fulfilled", value: { stale: true, tools: [{ name: "wait" }] } },
					{ status: "fulfilled", value: { tool: "wait", inputSchema: { type: "object" } } },
					{
						status: "fulfilled",
						value: { stale: true, tools: [{ name: "wait", inputSchema: { type: "object" } }] },
					},
				]);
			}
			expect(server.listings).toEqual(fullListing);
			expect(await manager.listTools("fake")).toMatchObject({ stale: false, tools: [{ name: "wait" }] });
		});

		it.each(["empty", "stale"])(
			"falls back to an %s catalog only for unrestricted discovery failures",
			async (state) => {
				const manager = createManager({ trustedReads: { tools: ["wait"] }, metadataRefreshMs: 1000 });
				if (state === "stale") {
					await manager.connectServer("fake");
					await manager.disconnectServer("fake");
					cacheNow += 1001;
				}
				const offline = vi.spyOn(server.clientFactory, "connect").mockRejectedValue(new Error("offline"));
				for (const action of inspections) {
					const result = await inspect(manager, action);
					if (action === "describe") {
						expect(result).toMatchObject(
							state === "empty" ? { status: "metadata_missing" } : { inputSchema: { type: "object" } },
						);
					} else expect(result).toMatchObject({ stale: true, tools: state === "empty" ? [] : [{ name: "wait" }] });
					await expect(inspect(manager, action, true)).rejects.toThrow("offline");
				}
				expect(offline).toHaveBeenCalledTimes(6);
			},
		);

		it.each([
			{ tools: ["wait"], resources: false, expected: ["fake.tools"] },
			{ tools: [], resources: true, expected: ["fake.resources"] },
			{ tools: ["wait"], resources: true, expected: ["fake.tools", "fake.resources"] },
			{ tools: [], resources: false, expected: [] },
		])(
			"admits only authorized categories with trusted tools $tools and resources $resources",
			async ({ tools, resources, expected }) => {
				const manager = createManager({ maxConcurrentCalls: 1, trustedReads: { tools, resources } });
				const holder = createManager({ maxConcurrentCalls: 1 }).readResource(
					"fake",
					"slot",
					createGatewayContext(),
				);
				await server.expectArrivals(["slot"]);
				const startup = manager.startEagerServers(undefined, { trustedReadsOnly: true });
				const connecting = manager.handleGatewayInput(
					{ action: "connect", server: "FAKE" },
					{ surface: "model", restrictedTrustedRead: true },
				);
				if (expected.length === 0) {
					await expect(connecting).rejects.toThrow("no configured trusted reads");
					await startup;
				}
				if (!tools.length) {
					for (const action of inspections)
						await expect(inspect(manager, action, true)).rejects.toThrow("no configured trusted tool reads");
				}
				await server.expectArrivals(["slot"]);
				expect(server.connections).toEqual(["fake"]);
				expect(server.listings).toEqual([]);
				server.release("slot");
				await holder;
				if (expected.length > 0) await Promise.all([startup, connecting]);
				expect(server.listings).toEqual([...expected, ...expected]);
				expect(server.connections).toEqual(expected.length ? ["fake", "fake"] : ["fake"]);
			},
		);

		it.each(["eager", "keep-alive"])(
			"queues warm %s startup and explicit connect until release",
			async (lifecycle) => {
				const manager = await connectManager({ maxConcurrentCalls: 1, lifecycle, connectTimeoutMs: 2000 });
				const holder = callWait(manager, "slot");
				await server.expectArrivals(["slot"]);
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
				const settled = vi.fn();
				const startup = manager.startEagerServers().finally(settled);
				const connecting = manager.connectServer("FAKE").finally(settled);
				await vi.advanceTimersByTimeAsync(1999);
				expect(settled).not.toHaveBeenCalled();
				expect(server.listings).toEqual(fullListing);
				server.release("slot");
				await holder;
				await startup;
				expect(await connecting).toMatchObject({ server: { status: "ready" } });
				expect(server.listings).toEqual([...fullListing, ...fullListing, ...fullListing]);
			},
		);

		it("rejects a late slot handoff even before the admission timer can run", async () => {
			server.holdNextListing = "catalog";
			const holder = createManager({ maxConcurrentCalls: 1 }).listTools("fake");
			await server.expectArrivals(["catalog"]);
			const manager = createManager({ maxConcurrentCalls: 1, connectTimeoutMs: 2000 });
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const clock = vi.spyOn(performance, "now").mockReturnValue(100);
			try {
				const connecting = manager.connectServer("FAKE");
				const startup = manager.startEagerServers();
				// Synchronous catalog processing can use up the wait before Node runs timers.
				clock.mockReturnValue(2100);
				server.release("catalog");
				await expect(connecting).rejects.toThrow("Timed out after 2000 ms waiting for a slot on MCP server fake");
				await Promise.all([holder, startup]);
				expect(server.connections).toEqual(["fake"]);
				expect(server.listings).toEqual(["fake.tools"]);
				await manager.connectServer("fake");
				expect(server.listings).toEqual(["fake.tools", ...fullListing]);
			} finally {
				clock.mockRestore();
			}
		});

		it.each(["eager", "keep-alive"])("bounds %s startup alongside healthy and offline servers", async (lifecycle) => {
			const holder = createManager({ maxConcurrentCalls: 1 }).readResource("fake", "slot", createGatewayContext());
			await server.expectArrivals(["slot"]);
			const manager = createManager(
				{ maxConcurrentCalls: 1, lifecycle, connectTimeoutMs: 2000 },
				{ siblings: ["offline", "healthy"] },
			);
			const connect = server.clientFactory.connect;
			vi.spyOn(server.clientFactory, "connect").mockImplementation((config, options) => {
				if (config.id === "offline") return Promise.reject(new Error("offline"));
				return connect(config, options);
			});
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
			const settled = vi.fn();
			const startup = manager.startEagerServers().finally(settled);
			await vi.advanceTimersByTimeAsync(1999);
			expect(settled).not.toHaveBeenCalled();
			expect(manager.getServer("healthy").status).toBe("ready");
			expect(manager.getServer("offline").status).toBe("error");
			await vi.advanceTimersByTimeAsync(1);
			await expect(startup).resolves.toBeUndefined();
			server.release("slot");
			await holder;
			expect(server.connections).toEqual(["fake", "healthy"]);
			const healthy = ["healthy.tools", "healthy.resources", "healthy.prompts"];
			expect(server.listings).toEqual(healthy);
			await manager.connectServer("fake");
			expect(server.connections).toEqual(["fake", "healthy", "fake"]);
			expect(server.listings).toEqual([...healthy, ...fullListing]);
		});

		it("uses one slot for a cold call and revalidates a queued trusted read after admission", async () => {
			server.readOnlyHint = true;
			const manager = createManager({ maxConcurrentCalls: 1, trustedReads: { tools: ["wait"] } });
			const cold = callWait(manager, "cold");
			await server.expectArrivals(["cold"]);
			expect(manager.isTrustedToolRead("fake", "wait")).toBe(true);
			const restricted = manager.callTool(
				{ action: "call", server: "FAKE", tool: "wait", arguments: { label: "restricted" } },
				{ surface: "model", restrictedTrustedRead: true },
			);
			await server.expectArrivals(["cold"]);
			expect(server.listings).toEqual(["fake.tools"]);
			server.readOnlyHint = false;
			server.releaseAll();
			expect(await cold).toMatchObject({ content: "cold done" });
			await expect(restricted).rejects.toThrow("not an effectively trusted read");
			expect(server.listings).toEqual(["fake.tools", "fake.tools"]);
			expect(server.arrivals).toEqual(["cold"]);
		});

		describe.each([1, 2, undefined])("maxConcurrentCalls: %s", (maxConcurrentCalls) => {
			it.each(["cold", "warm"])(
				"shares slots across raw, gateway and direct calls with %s SDK metadata",
				async (state) => {
					const config = maxConcurrentCalls === undefined ? {} : { maxConcurrentCalls };
					const limit = maxConcurrentCalls ?? 4;
					const tools = await connectManager({ ...config, directTools: true });
					const sdk = state === "cold" ? createManager(config) : await connectManager(config);
					const gateway = createMcpTool({ manager: tools });
					const direct = wrapToolDefinition(createMcpDirectToolDefinitions(tools)[0]);
					const holders = Array.from({ length: limit }, (_, i) => `holder ${i}`);
					const running = Promise.all(holders.map((label) => callWait(tools, label)));
					await server.expectArrivals(holders);

					const raw = Array.from({ length: limit + 1 }, (_, i) => `raw ${i}`);
					const calls = Promise.all(
						raw.map((label, i) =>
							sdk.callToolRaw(i % 2 ? "FAKE" : " fake ", "wait", { label }, createGatewayContext()),
						),
					);
					const viaGateway = gateway.execute("gateway", {
						action: "call",
						server: "FAKE",
						tool: "wait",
						arguments: { label: "gateway" },
					});
					const viaDirect = direct.execute("direct", { label: "direct" });
					await server.expectArrivals(holders);
					expect(server.connections).toHaveLength(state === "cold" ? 1 : 2);
					expect(server.listings).toEqual(state === "cold" ? fullListing : [...fullListing, ...fullListing]);

					// Hand off one slot at a time, including a full batch of raw calls blocking the tools.
					const labels = [...holders, ...raw, "gateway", "direct"];
					for (const [index, label] of labels.entries()) {
						await server.expectArrivals(labels.slice(0, index + limit));
						server.release(label);
					}
					expect((await running).map(({ content }) => content)).toEqual(holders.map((label) => `${label} done`));
					expect((await calls).map(({ result }) => result.content)).toEqual(
						raw.map((label) => [{ type: "text", text: `${label} done` }]),
					);
					expect(await viaGateway).toMatchObject({ details: { result: { content: "gateway done" } } });
					expect(await viaDirect).toMatchObject({ details: { result: { content: "direct done" } } });
					expect(server.arrivals).toEqual(labels);
					expect(server.peak).toBe(limit);
					expect(server.listings).toEqual([...fullListing, ...(state === "cold" ? ["fake.tools"] : fullListing)]);
				},
			);
		});

		it("runs at most 4 calls at once when the server sets no limit", async () => {
			const manager = await connectManager();
			const labels = ["1", "2", "3", "4", "5", "6"];
			const calls = Promise.all(labels.map((label) => callWait(manager, label)));

			await server.expectArrivals(["1", "2", "3", "4"]);
			server.release("2");
			await server.expectArrivals(["1", "2", "3", "4", "5"]);
			server.releaseAll();

			expect((await calls).map((result) => result.content)).toEqual(labels.map((label) => `${label} done`));
			expect(server.arrivals).toEqual(labels);
			expect(server.peak).toBe(4);
		});

		it("counts calls, resource reads, and prompt reads of every session toward one limit", async () => {
			const first = await connectManager({ maxConcurrentCalls: 1 });
			const second = await connectManager({ maxConcurrentCalls: 1 });
			const requests = Promise.all([
				callWait(first, "call"),
				// The same server, as the manager looks it up.
				callWait(second, "other spelling", "FAKE"),
				first.readResource("fake", "file:///note", createGatewayContext()),
				second.getPrompt("fake", "summarize", { action: "get_prompt" }, createGatewayContext()),
			]);

			const labels = ["call", "other spelling", "file:///note", "summarize"];
			for (const [index, label] of labels.entries()) {
				await server.expectArrivals(labels.slice(0, index + 1));
				server.release(label);
			}

			expect(await requests).toMatchObject([
				{ content: "call done" },
				{ content: "other spelling done" },
				{ content: expect.stringContaining("file:///note done") },
				{ content: expect.stringContaining("summarize done") },
			]);
			expect(server.peak).toBe(1);
		});

		it("counts resource and prompt listings toward the limit", async () => {
			const manager = await connectManager({ maxConcurrentCalls: 1 });
			const running = callWait(manager, "running");
			await server.expectArrivals(["running"]);

			const settled: string[] = [];
			const listings = Promise.all([
				manager.listResources("fake", undefined).finally(() => settled.push("resources")),
				manager.listPrompts("fake", undefined).finally(() => settled.push("prompts")),
			]);
			// The server answers a listing at once, so one that reached it would have settled by the next turn.
			await server.expectArrivals(["running"]);
			expect(settled).toEqual([]);

			server.release("running");
			await running;
			expect(await listings).toEqual([
				{ action: "list_resources", server: "fake", resources: [] },
				{ action: "list_prompts", server: "fake", prompts: [] },
			]);
		});

		it("never sends or records a call cancelled while it waits, and keeps its slot free for later calls", async () => {
			const manager = await connectManager({ maxConcurrentCalls: 1 });
			const other = await connectManager({ maxConcurrentCalls: 1 });
			const events: McpManagerEvent[] = [];
			manager.subscribe((event) => events.push(event));
			const running = callWait(manager, "running");
			await server.expectArrivals(["running"]);

			const controller = new AbortController();
			const waiting = createMcpTool({ manager }).execute(
				"waiting",
				{ action: "call", server: "fake", tool: "wait", arguments: { label: "waiting" } },
				controller.signal,
			);
			const raw = manager.callToolRaw(
				"FAKE",
				"wait",
				{ label: "cancelled" },
				createGatewayContext(),
				controller.signal,
			);
			const survivor = callWait(other, "survivor");
			await server.expectArrivals(["running"]);
			controller.abort();
			await expect(waiting).rejects.toThrow("Operation aborted");
			await expect(raw).rejects.toThrow("cancelled before it ran");

			server.release("running");
			await running;
			const later = callWait(manager, "later");
			await server.expectArrivals(["running", "survivor"]);
			server.release("survivor");
			expect(await survivor).toMatchObject({ status: "completed", content: "survivor done" });
			await server.expectArrivals(["running", "survivor", "later"]);
			server.release("later");
			expect(await later).toMatchObject({ status: "completed", content: "later done" });

			expect(events.map((event) => event.type)).toEqual([
				"mcp_call_start",
				"mcp_call_end",
				"mcp_call_start",
				"mcp_call_end",
			]);
			expect(manager.getServer("fake").recentCalls).toHaveLength(2);
			expect(auditEntries().map((entry) => entry.arguments)).toEqual([{ label: "running" }, { label: "later" }]);

			const fresh = manager.callToolRaw("fake", "wait", { label: "fresh" }, createGatewayContext());
			await server.expectArrivals(["running", "survivor", "later", "fresh"]);
			server.release("fresh");
			expect((await fresh).result.content).toEqual([{ type: "text", text: "fresh done" }]);
		});

		it("never sends a resource read cancelled while it waits, and audits it as cancelled", async () => {
			const manager = await connectManager({ maxConcurrentCalls: 1 });
			const running = callWait(manager, "running");
			await server.expectArrivals(["running"]);

			const controller = new AbortController();
			const waiting = manager.readResource("fake", "file:///note", createGatewayContext(), controller.signal);
			await server.expectArrivals(["running"]);
			controller.abort();
			await expect(waiting).rejects.toThrow("The call was cancelled before it ran");
			expect(auditEntries()).toEqual([
				expect.objectContaining({ kind: "resource", item: "file:///note", status: "cancelled" }),
			]);

			server.release("running");
			await running;
			expect(server.arrivals).toEqual(["running"]);
		});
	});

	it("names the run_code call in the audit entries of a script's calls, completed or failed, and only theirs", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const manager = new McpManager({
			config: createTestConfig(tempDir),
			clientFactory: {
				connect: async () =>
					({
						getServerVersion: () => ({ name: "fake", version: "1.0.0" }),
						listTools: async () => ({
							tools: [
								{ name: "read_note", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
							],
						}),
						listResources: async () => ({ resources: [] }),
						readResource: async () => ({ contents: [] }),
						listPrompts: async () => ({ prompts: [] }),
						getPrompt: async () => ({ messages: [] }),
						callTool: async (params) => {
							if (params.arguments?.fail === true) throw new Error("server failed");
							return { content: [{ type: "text", text: "note" }] };
						},
						close: async () => undefined,
					}) as McpClientConnection,
			},
			metadataCache: new McpMetadataCache({ agentDir: tempDir }),
			outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 1024, maxOutputLines: 10 }),
			auditLogger: new McpAuditLogger(tempDir),
		});
		const script: McpGatewayExecutionContext = { surface: "model", caller: "model", parentToolCallId: "call-7" };

		await manager.callToolRaw("fake", "read_note", {}, script);
		await expect(manager.callToolRaw("fake", "read_note", { fail: true }, script)).rejects.toThrow("server failed");
		await manager.callTool(
			{ action: "call", server: "fake", tool: "read_note" },
			{ surface: "model", caller: "model" },
		);

		const audit = readFileSync(join(tempDir, "mcp", "audit.jsonl"), "utf-8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(audit).toMatchObject([
			{ callerSurface: "model", parentToolCallId: "call-7", item: "read_note", status: "completed" },
			{ callerSurface: "model", parentToolCallId: "call-7", item: "read_note", status: "failed" },
			{ callerSurface: "model", item: "read_note", status: "completed" },
		]);
		expect(audit[2]).not.toHaveProperty("parentToolCallId");
		await manager.dispose();
	});

	it("calls a tool for a script with callTool's checks, events, record, and audit, and returns the raw result", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const raw: CallToolResult = {
			content: [
				{ type: "text", text: "x".repeat(4000) },
				{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
			],
			structuredContent: { rows: [1, 2, 3] },
		};
		const manager = new McpManager({
			config: createTestConfig(tempDir),
			clientFactory: {
				connect: async () =>
					({
						getServerVersion: () => ({ name: "fake", version: "1.0.0" }),
						listTools: async () => ({
							tools: [
								{
									name: "read_note",
									inputSchema: { type: "object" },
									annotations: { readOnlyHint: true },
								},
							],
						}),
						listResources: async () => ({ resources: [] }),
						readResource: async () => ({ contents: [] }),
						listPrompts: async () => ({ prompts: [] }),
						getPrompt: async () => ({ messages: [] }),
						callTool: async (_params, options) => {
							options.onProgress?.({ progress: 1, total: 2 });
							return structuredClone(raw);
						},
						close: async () => undefined,
					}) as McpClientConnection,
			},
			metadataCache: new McpMetadataCache({ agentDir: tempDir }),
			outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 1024, maxOutputLines: 10 }),
			auditLogger: new McpAuditLogger(tempDir),
		});
		const { metadataHash } = await manager.listTools("fake");
		const events: McpManagerEvent[] = [];
		manager.subscribe((event) => events.push(event));
		const outputDir = join(tempDir, "mcp", "output");
		const cacheFiles = () => (existsSync(outputDir) ? readdirSync(outputDir) : []);

		const called = await manager.callToolRaw(
			"fake",
			"read_note",
			{ value: 1 },
			{ surface: "model", caller: "model" },
		);
		expect(called).toStrictEqual({ result: raw, risk: "read", metadataHash });
		expect(events.map((event) => event.type)).toEqual(["mcp_call_start", "mcp_call_update", "mcp_call_end"]);
		const callEnd = events[2];
		if (callEnd.type !== "mcp_call_end") throw new Error("expected the call to end last");
		// The whole result is the caller's: nothing is truncated or cached.
		expect(callEnd).not.toHaveProperty("cacheId");
		expect(callEnd.call).toMatchObject({
			server: "fake",
			tool: "read_note",
			status: "completed",
			outputBytes: Buffer.byteLength(callToolResultToText(raw)),
			truncated: false,
		});
		expect(manager.getServer("fake").recentCalls[0]).toStrictEqual(callEnd.call);
		const audit = readFileSync(join(tempDir, "mcp", "audit.jsonl"), "utf-8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(audit).toEqual([
			expect.objectContaining({
				callerSurface: "model",
				server: "fake",
				item: "read_note",
				kind: "tool",
				risk: "read",
				status: "completed",
				arguments: { value: 1 },
			}),
		]);
		expect(audit[0]).not.toHaveProperty("cacheId");
		expect(cacheFiles()).toEqual([]);

		// The gateway's call path caches the same result, which the model sees truncated.
		const gateway = await manager.callTool(
			{ action: "call", server: "fake", tool: "read_note", arguments: { value: 1 } },
			{ surface: "model", caller: "model" },
		);
		expect(gateway.cache).toBeDefined();
		expect(cacheFiles()).toHaveLength(1);
		await manager.dispose();
	});

	it("fails a script's call as unavailable before sending it to a filtered tool, a disabled server, or a server that needs authentication", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		let sent = 0;
		let reachable = true;
		const factory = createFakeFactory("output");
		const countingFactory: McpClientFactory = {
			connect: async (server, options) => {
				if (!reachable) throw new Error("connection refused");
				const connection = await factory.connect(server, options);
				return {
					...connection,
					callTool: (params, requestOptions) => {
						sent += 1;
						return connection.callTool(params, requestOptions);
					},
				};
			},
		};
		const createManager = (serverOverrides: Record<string, unknown>) =>
			new McpManager({
				config: createTestConfig(tempDir, serverOverrides),
				clientFactory: countingFactory,
				metadataCache: new McpMetadataCache({ agentDir: tempDir }),
				outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
				configWriter: new McpConfigWriter({ cwd: tempDir, agentDir: tempDir, projectTrusted: true }),
				oauthStore: McpOAuthStore.fromStorage(new InMemoryAuthStorageBackend()),
			});
		const context: McpGatewayExecutionContext = { surface: "model", caller: "model" };
		const failure = (promise: Promise<unknown>) =>
			promise.then(
				() => undefined,
				(error: unknown) => error,
			);
		const expectUnavailable = async (promise: Promise<unknown>, message: string) => {
			const error = await failure(promise);
			expect(error).toBeInstanceOf(McpToolUnavailableError);
			expect((error as Error).message).toBe(message);
		};

		const filtered = createManager({ excludeTools: ["update_note"] });
		await expectUnavailable(
			filtered.callToolRaw("fake", "update_note", {}, context),
			"MCP tool not available: fake.update_note",
		);
		await expectUnavailable(
			filtered.callToolRaw("missing", "read_note", {}, context),
			"MCP server not found: missing",
		);
		await filtered.dispose();

		const disabled = createManager({});
		await disabled.connectServer("fake");
		await disabled.setServerEnabled("fake", false);
		await expectUnavailable(disabled.callToolRaw("fake", "read_note", {}, context), "MCP server is disabled: fake");
		await disabled.dispose();

		// Fresh metadata lets the call start; the server it would be sent to cannot be reached.
		const unreachable = createManager({});
		await unreachable.connectServer("fake");
		await unreachable.disconnectServer("fake");
		reachable = false;
		await expectUnavailable(unreachable.callToolRaw("fake", "read_note", {}, context), "connection refused");
		expect(unreachable.getServer("fake").recentCalls[0]).toMatchObject({ tool: "read_note", status: "failed" });
		reachable = true;
		await unreachable.dispose();

		const oauth = createManager({
			transport: "streamable-http",
			url: "https://api.example/mcp",
			auth: { type: "oauth", flow: "device", clientId: "volt-test" },
		});
		await expectUnavailable(
			oauth.callToolRaw("fake", "read_note", {}, context),
			"MCP server needs authentication: fake. Sign in with `volt mcp auth fake`.",
		);
		// The gateway's message is unchanged.
		const gatewayFailure = await failure(
			oauth.callTool({ action: "call", server: "fake", tool: "read_note" }, context),
		);
		expect((gatewayFailure as Error).message).toBe("MCP server needs authentication: fake");
		await oauth.dispose();

		const environment = createManager({ auth: { type: "env", env: "VOLT_TEST_UNSET_MCP_TOKEN" } });
		await expectUnavailable(
			environment.callToolRaw("fake", "read_note", {}, context),
			"MCP server needs authentication: fake. Set the credentials its configuration reads from the environment.",
		);
		await environment.dispose();
		expect(sent).toBe(0);
	});

	it("persists enablement overlays and exposes configured direct tools", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const config = createTestConfig(tempDir, { directTools: ["read_note"] });
		const manager = new McpManager({
			config,
			clientFactory: createFakeFactory("direct-output"),
			metadataCache: new McpMetadataCache({ agentDir: tempDir }),
			outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
			configWriter: new McpConfigWriter({ cwd: tempDir, agentDir: tempDir, projectTrusted: true }),
		});
		await manager.connectServer("fake");

		const tools = await manager.listTools("fake");
		expect(tools.tools.find((tool) => tool.name === "read_note")?.direct).toBe(true);
		const directTools = createMcpDirectToolDefinitions(manager);
		expect(directTools.map((tool) => tool.name)).toEqual(["mcp__fake__read_note"]);
		const directResult = await directTools[0].execute(
			"direct-1",
			{ value: 2 },
			undefined,
			undefined,
			undefined as unknown as Parameters<(typeof directTools)[0]["execute"]>[4],
		);
		const directText = directResult.content[0];
		expect(directText?.type).toBe("text");
		expect(directText?.type === "text" ? directText.text : "").toContain("read_note");

		const changedConfigManager = new McpManager({
			config: createTestConfig(tempDir, { command: "other-fake-mcp", directTools: ["read_note"] }),
			clientFactory: createFakeFactory("direct-output"),
			metadataCache: new McpMetadataCache({ agentDir: tempDir }),
			outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
		});
		expect(createMcpDirectToolDefinitions(changedConfigManager)).toEqual([]);
		expect(changedConfigManager.search("note").matches).toEqual([]);
		await changedConfigManager.dispose();

		const disabled = await manager.setServerEnabled("fake", false);
		expect(disabled.server.enabled).toBe(false);
		const persistedConfig = JSON.parse(readFileSync(join(tempDir, "mcp.json"), "utf-8")) as {
			servers?: Record<string, { enabled?: boolean }>;
		};
		expect(persistedConfig.servers?.fake?.enabled).toBe(false);
	});

	it("atomically persists MCP config", () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const config = createTestConfig(tempDir);
		const writer = new McpConfigWriter({ cwd: tempDir, agentDir: tempDir, projectTrusted: true });
		const configPath = writer.setServerEnabled(config.servers.fake, false).path;
		const firstInode = statSync(configPath, { bigint: true }).ino;
		writer.setServerDirectTools(config.servers.fake, ["read_note"]);
		const persisted = JSON.parse(readFileSync(configPath, "utf8")) as {
			servers?: Record<string, { enabled?: boolean; directTools?: string[] }>;
		};
		expect(persisted.servers?.fake).toEqual({ enabled: false, directTools: ["read_note"] });
		expect(statSync(configPath, { bigint: true }).ino).not.toBe(firstInode);
	});

	it("uses an owner-only POSIX mode for MCP config", (context) => {
		if (process.platform === "win32") {
			context.skip("POSIX permission bits are not supported on Windows");
		}
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const config = createTestConfig(tempDir);
		const writer = new McpConfigWriter({ cwd: tempDir, agentDir: tempDir, projectTrusted: true });
		const configPath = writer.setServerEnabled(config.servers.fake, false).path;

		expect(statSync(configPath).mode & 0o777).toBe(0o600);
	});

	it("refuses non-regular MCP config targets without modifying symlink referents", () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const config = createTestConfig(tempDir);
		const writer = new McpConfigWriter({ cwd: tempDir, agentDir: tempDir, projectTrusted: true });
		const configPath = writer.setServerEnabled(config.servers.fake, false).path;
		rmSync(configPath);
		const referent = join(tempDir, "referent.json");
		writeFileSync(referent, '{"doNotOverwrite":true}');
		if (!tryCreateFileSymlinkSync(referent, configPath)) {
			mkdirSync(configPath);
		}
		expect(() => writer.setServerEnabled(config.servers.fake, true)).toThrow("non-regular private file");
		expect(readFileSync(referent, "utf8")).toBe('{"doNotOverwrite":true}');
	});

	it("completes OAuth device-code auth without exposing device secrets", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const config = createTestConfig(tempDir, {
			transport: "streamable-http",
			url: "https://api.example/mcp",
			auth: {
				type: "oauth",
				flow: "device",
				clientId: "volt-test",
				issuer: "https://auth.example",
				scope: "repo",
			},
		});
		const server = config.servers.fake;
		const oauthStore = McpOAuthStore.fromStorage(new InMemoryAuthStorageBackend());
		let tokenPolls = 0;
		const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			expect(init?.redirect).toBe("error");
			const url = String(input);
			if (url.includes("oauth-protected-resource")) {
				return new Response(
					JSON.stringify({
						resource: "https://api.example/mcp",
						authorization_servers: ["https://auth.example"],
						scopes_supported: ["repo"],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.includes("oauth-authorization-server")) {
				return new Response(
					JSON.stringify({
						issuer: "https://auth.example",
						authorization_endpoint: "https://auth.example/authorize",
						token_endpoint: "https://auth.example/token",
						device_authorization_endpoint: "https://auth.example/device",
						response_types_supported: ["code"],
						grant_types_supported: [
							"authorization_code",
							"refresh_token",
							"urn:ietf:params:oauth:grant-type:device_code",
						],
						code_challenge_methods_supported: ["S256"],
						token_endpoint_auth_methods_supported: ["none"],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body ?? ""));
			if (url === "https://auth.example/device") {
				expect(body.get("client_id")).toBe("volt-test");
				expect(body.get("resource")).toBe("https://api.example/mcp");
				return new Response(
					JSON.stringify({
						device_code: "secret-device-code",
						user_code: "ABCD-EFGH",
						verification_uri: "https://auth.example/activate",
						verification_uri_complete: "https://auth.example/activate?user_code=ABCD-EFGH",
						expires_in: 600,
						interval: 1,
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url === "https://auth.example/token") {
				tokenPolls++;
				expect(body.get("device_code")).toBe("secret-device-code");
				if (tokenPolls === 1) {
					return new Response(JSON.stringify({ error: "authorization_pending" }), {
						status: 400,
						headers: { "content-type": "application/json" },
					});
				}
				return new Response(
					JSON.stringify({
						access_token: "access-token",
						refresh_token: "refresh-token",
						token_type: "Bearer",
						expires_in: 3600,
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			throw new Error(`Unexpected fetch URL: ${url}`);
		};

		const started = await startMcpOAuthDeviceAuth({ server, store: oauthStore, fetchFn });
		expect(started.result.userCode).toBe("ABCD-EFGH");
		expectJsonData(started.result, "Device start result");
		expect(JSON.stringify(started.result)).not.toContain("secret-device-code");
		expect(getMcpServerAuthState(server, process.env, oauthStore)).toBe("required");

		started.pending.nextPollAtMs = Date.now();
		const pending = await pollMcpOAuthDeviceAuth({ server, store: oauthStore, pending: started.pending, fetchFn });
		expect(pending.result.status).toBe("pending");
		expectJsonData(pending.result, "Device poll result while pending");
		expect(pending.pending).toBeDefined();
		const nextPending = pending.pending;
		expect(nextPending).toBeDefined();
		nextPending!.nextPollAtMs = Date.now();
		const completed = await pollMcpOAuthDeviceAuth({ server, store: oauthStore, pending: nextPending!, fetchFn });
		expect(completed.result.status).toBe("authenticated");
		expectJsonData(completed.result, "Device poll result once authenticated");
		expect(oauthStore.getRecord(server)?.tokens?.access_token).toBe("access-token");
		expect(getMcpServerAuthState(server, process.env, oauthStore)).toBe("authenticated");
	});

	it("rejects non-loopback OAuth browser redirects before discovery", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const server = createTestConfig(tempDir, {
			transport: "streamable-http",
			url: "https://api.example/mcp",
			auth: { type: "oauth", clientId: "volt-test" },
		}).servers.fake;
		let fetched = false;

		await expect(
			startMcpOAuthBrowserAuth({
				server,
				store: McpOAuthStore.fromStorage(new InMemoryAuthStorageBackend()),
				redirectUrl: "https://attacker.example/callback",
				fetchFn: async () => {
					fetched = true;
					throw new Error("unexpected fetch");
				},
			}),
		).rejects.toThrow("numeric loopback");
		expect(fetched).toBe(false);
	});

	it("rejects OAuth network redirects during discovery", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const server = createTestConfig(tempDir, {
			transport: "streamable-http",
			url: "https://api.example/mcp",
			auth: { type: "oauth", flow: "device", clientId: "volt-test" },
		}).servers.fake;
		let redirectMode: RequestInit["redirect"];

		await expect(
			startMcpOAuthDeviceAuth({
				server,
				store: McpOAuthStore.fromStorage(new InMemoryAuthStorageBackend()),
				fetchFn: async (_input, init) => {
					redirectMode = init?.redirect;
					return new Response(undefined, {
						status: 307,
						headers: { location: "http://attacker.example/downgrade" },
					});
				},
			}),
		).rejects.toThrow("network redirects are not allowed");
		expect(redirectMode).toBe("error");
	});

	it("requires a stored nonempty exact OAuth browser state before exchanging a code", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const server = createTestConfig(tempDir, {
			transport: "streamable-http",
			url: "https://api.example/mcp",
			auth: { type: "oauth", clientId: "volt-test" },
		}).servers.fake;
		const store = McpOAuthStore.fromStorage(new InMemoryAuthStorageBackend());
		let fetched = false;

		await expect(
			completeMcpOAuthBrowserAuth({
				server,
				store,
				redirectUrl: "http://127.0.0.1:4321/mcp/oauth/callback",
				code: "attacker-code",
				state: "attacker-state",
				fetchFn: async () => {
					fetched = true;
					throw new Error("unexpected fetch");
				},
			}),
		).rejects.toThrow("state mismatch");
		expect(fetched).toBe(false);

		store.patchRecord(server, { state: "expected-state" });
		await expect(
			completeMcpOAuthBrowserAuth({
				server,
				store,
				redirectUrl: "http://127.0.0.1:4321/mcp/oauth/callback",
				code: "attacker-code",
				state: "wrong-state",
				fetchFn: async () => {
					fetched = true;
					throw new Error("unexpected fetch");
				},
			}),
		).rejects.toThrow("state mismatch");
		expect(fetched).toBe(false);
	});

	it("rejects unsafe device verification URLs", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const server = createTestConfig(tempDir, {
			transport: "streamable-http",
			url: "https://api.example/mcp",
			auth: { type: "oauth", flow: "device", clientId: "volt-test", issuer: "https://auth.example" },
		}).servers.fake;
		const fetchFn = async (input: string | URL | Request): Promise<Response> => {
			const url = String(input);
			if (url.includes("oauth-protected-resource")) {
				return Response.json({
					resource: "https://api.example/mcp",
					authorization_servers: ["https://auth.example"],
				});
			}
			if (url.includes("oauth-authorization-server")) {
				return Response.json({
					issuer: "https://auth.example",
					authorization_endpoint: "https://auth.example/authorize",
					token_endpoint: "https://auth.example/token",
					device_authorization_endpoint: "https://auth.example/device",
					response_types_supported: ["code"],
					grant_types_supported: ["urn:ietf:params:oauth:grant-type:device_code"],
					token_endpoint_auth_methods_supported: ["none"],
				});
			}
			if (url === "https://auth.example/device") {
				return Response.json({
					device_code: "secret-device-code",
					user_code: "ABCD-EFGH",
					verification_uri: "file:///tmp/fake-login.html",
					expires_in: 600,
				});
			}
			throw new Error(`Unexpected fetch URL: ${url}`);
		};

		await expect(
			startMcpOAuthDeviceAuth({
				server,
				store: McpOAuthStore.fromStorage(new InMemoryAuthStorageBackend()),
				fetchFn,
			}),
		).rejects.toThrow("verification URL must use HTTPS");
	});

	it("classifies risks and redacts secret-looking arguments", () => {
		const config = createTestConfig(makeTempDir());
		const server = config.servers.fake;
		expect(server).toBeDefined();
		tempDirs.push(server.source.baseDir);

		expect(classifyMcpToolRisk({ name: "delete_file", description: "", annotations: {} })).toBe("destructive");
		expect(classifyMcpToolRisk({ name: "bulkDeleteRecords", description: "", annotations: {} })).toBe("destructive");
		expect(classifyMcpToolRisk({ name: "UpdateAccount", description: "", annotations: {} })).toBe("write");
		expect(classifyMcpToolRisk({ name: "HTTPPostRequest", description: "", annotations: {} })).toBe("write");
		expect(classifyMcpToolRisk({ name: "read_file", description: "", annotations: {} })).toBe("read");
		const conflictingTrustedReads: Array<[string, "write" | "destructive"]> = [
			["closeIssue", "write"],
			["closingIssue", "write"],
			["approvePullRequest", "write"],
			["approvedPullRequest", "write"],
			["archiveProject", "destructive"],
			["archivingProject", "destructive"],
			["executeCommand", "write"],
			["executedCommand", "write"],
		];
		for (const [name, risk] of conflictingTrustedReads) {
			const tool = { name, description: "", annotations: { readOnlyHint: true } };
			expect(classifyMcpToolRisk(tool)).toBe(risk);
			expect(isMcpToolTrustedReadCandidate(tool)).toBe(false);
		}
		expect(sanitizeMcpArguments({ apiKey: "secret", nested: { password: "p", keep: "visible" } })).toEqual({
			apiKey: "[redacted]",
			nested: { password: "[redacted]", keep: "visible" },
		});
	});

	// Tool results are persisted as JSON data, which has no undefined: producers must omit optional
	// properties. The fake server omits every optional field, as real servers do.
	it("returns JSON-admissible results, shown whole, from every gateway action", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const connection = {
			getServerVersion: () => ({ name: "fake", version: "1.0.0" }),
			listTools: async () => ({ tools: [{ name: "read_note", inputSchema: { type: "object" } }] }),
			listResources: async () => ({ resources: [{ uri: "file:///note", name: "note" }] }),
			readResource: async () => ({ contents: [{ uri: "file:///note", text: "hello" }] }),
			listPrompts: async () => ({ prompts: [{ name: "summarize" }] }),
			getPrompt: async () => ({ messages: [{ role: "user", content: { type: "text", text: "hi" } }] }),
			callTool: async () => ({
				content: [{ type: "text", text: "note" }],
				structuredContent: { rows: [{ id: 1 }] },
			}),
			close: async () => undefined,
		} as McpClientConnection;
		const { manager, run, presented } = createContractGateway(tempDir, { connect: async () => connection });

		// Before the server has connected, no metadata is cached.
		for (const input of [
			{ action: "status" },
			{ action: "list_servers" },
			{ action: "search", query: "note" },
			{ action: "describe", server: "fake", tool: "read_note" },
			{ action: "disconnect", server: "fake" },
		] satisfies McpGatewayToolInput[]) {
			await run(input);
		}

		await run({ action: "connect", server: "fake" });
		await run({ action: "set_enabled", server: "fake", enabled: true });
		for (const input of [
			{ action: "status" },
			{ action: "list_servers" },
			{ action: "search", query: "note", includeSchema: true },
			{ action: "describe", server: "fake", tool: "read_note" },
			{ action: "list_tools", server: "fake" },
			{ action: "list_resources", server: "fake" },
			{ action: "read_resource", server: "fake", resourceUri: "file:///note" },
			{ action: "list_prompts", server: "fake" },
			{ action: "get_prompt", server: "fake", prompt: "summarize" },
		] satisfies McpGatewayToolInput[]) {
			await run(input);
		}

		const called = await run({ action: "call", server: "fake", tool: "read_note" });
		const cacheId = (called.cache as { id: string }).id;
		await run({ action: "read_cache", cacheId });
		await run({ action: "read_cache", cacheId, pointer: "/rows" });
		await run({ action: "disconnect", server: "fake" });
		const actions = createMcpToolDefinition({ manager }).parameters.properties.action.anyOf;
		expect([...presented].sort()).toEqual(actions.map((action) => action.const).sort());
		await manager.dispose();
	});

	it("returns JSON-admissible results for a server that cannot connect", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const { manager, run } = createContractGateway(tempDir, {
			connect: async () => {
				throw new Error("connection refused");
			},
		});

		for (const input of [
			{ action: "status" },
			{ action: "list_servers" },
			{ action: "search", query: "note" },
			{ action: "describe", server: "fake", tool: "read_note" },
			{ action: "list_tools", server: "fake" },
			{ action: "status" },
		] satisfies McpGatewayToolInput[]) {
			await run(input);
		}
		await manager.dispose();
	});

	// Real manager results: a field it renames or drops must not silently leave the summary without its fact.
	it("records what each discovery result left out, and what a call said", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const connection = await createFakeFactory("unused").connect(createTestConfig(tempDir).servers.fake, {});
		connection.listTools = async () => ({
			tools: ["alpha", "beta", "gamma"].map((name) => ({
				name: `read_${name}_${"x".repeat(60)}`,
				description: `Read a note. ${"Long description. ".repeat(20)}`,
				inputSchema: { type: "object" },
			})),
		});
		connection.callTool = async () => ({
			content: [
				{ type: "text", text: '{"rows":[]}' },
				{ type: "text", text: "Read 3 notes\nDone" },
			],
		});
		const { manager, gateway } = createContractGateway(tempDir, { connect: async () => connection });
		const facts = async (input: McpGatewayToolInput) => (await gateway.execute("facts", input)).details.summary;

		expect(await facts({ action: "search", query: "note" })).toEqual({
			count: 0,
			incomplete: true,
			label: "Reconnect to search servers with missing or outdated tool catalogs: fake.",
		});
		await gateway.execute("connect", { action: "connect", server: "fake" });
		expect(await facts({ action: "search", query: "note" })).toEqual({ count: 3 });
		expect(await facts({ action: "search", query: "note", maxBytes: 1200 })).toEqual({ count: 1, more: true });
		expect(await facts({ action: "search", query: "note", maxBytes: 1200, includeSchema: true })).toEqual({
			count: 1,
			more: true,
			incomplete: true,
			label: "Use describe: the complete tool description exceeds the discovery budget.",
		});
		expect(await facts({ action: "list_tools", server: "fake", limit: 1 })).toEqual({ count: 3, more: true });
		expect(await facts({ action: "list_tools", server: "fake", maxBytes: 512 })).toEqual({
			count: 3,
			more: true,
			incomplete: true,
			label: "Tool entry was too large to return.",
			truncated: { cacheId: expect.stringMatching(/^mcpout_/) },
		});
		const tool = `read_alpha_${"x".repeat(60)}`;
		expect(await facts({ action: "call", server: "fake", tool })).toEqual({ label: "Read 3 notes", risk: "read" });
		await manager.dispose();
	});

	it("records of a direct tool's call what the gateway does of the same call", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const config = createTestConfig(tempDir, { directTools: ["read_note"] });
		const connection = await createFakeFactory("unused").connect(config.servers.fake, {});
		const manager = new McpManager({
			config,
			clientFactory: { connect: async () => connection },
			metadataCache: new McpMetadataCache({ agentDir: tempDir }),
			outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 1024, maxOutputLines: 100 }),
		});
		await manager.connectServer("fake");
		const gateway = createMcpTool({ manager });
		const [definition] = createMcpDirectToolDefinitions(manager);
		const direct = wrapToolDefinition(definition);
		const target = { server: "fake", tool: "read_note" };
		const answer = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], isError });
		const cacheId = expect.stringMatching(/^mcpout_/);
		for (const { callTool, isError, summary } of [
			{ callTool: async () => answer("Read 3 notes\nDone"), summary: { label: "Read 3 notes", risk: "read" } },
			{
				callTool: async () => answer("No such note", true),
				isError: true,
				summary: { label: "No such note", risk: "read" },
			},
			{
				callTool: async () => answer(`First\n${"x".repeat(4000)}`),
				summary: { label: "First", risk: "read", truncated: { cacheId } },
			},
			{
				callTool: async () => {
					throw new Error("Connection lost\nat transport");
				},
				isError: true,
				summary: { label: "Connection lost" },
			},
		]) {
			connection.callTool = callTool;
			const viaGateway = await gateway.execute("gateway", { action: "call", ...target });
			const viaDirect = await direct.execute("direct", { path: "a.md" });
			expect(viaGateway.details.summary).toEqual(summary);
			expect(viaDirect.details).toMatchObject({ ...target, summary });
			expect(viaDirect.details.summary).toEqual(summary);
			expect(viaDirect.isError === true).toBe(isError === true);
			// What the model reads names the server tool, also when the call threw.
			const [block] = viaDirect.content;
			expect(JSON.parse(block.type === "text" ? block.text : "")).toMatchObject({ action: "call", ...target });
			// The card holds all of the result, whichever tool made the call.
			const card = mcpCard({ path: "a.md" }, viaDirect, undefined, definition.present as HostToolPresenter);
			expectCompleteBody(card, block.type === "text" ? block.text : "");
			expect(plainText(card.title)).toBe(isError ? "Failed: Read note" : "Read note · fake");
		}
		await manager.dispose();
	});

	it("names the gateway or direct tool call on the events of its server call, and no call on those of others", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const config = createTestConfig(tempDir, { directTools: ["read_note"] });
		const connection = await createFakeFactory("unused").connect(config.servers.fake, {});
		connection.callTool = async (params, options) => {
			options.onProgress?.({ progress: 1, total: 2, message: "halfway" });
			if (params.arguments?.fail === true) throw new Error("server failed");
			return { content: [{ type: "text", text: "note" }] };
		};
		const manager = new McpManager({
			config,
			clientFactory: { connect: async () => connection },
			metadataCache: new McpMetadataCache({ agentDir: tempDir }),
			outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 1024, maxOutputLines: 100 }),
		});
		await manager.connectServer("fake");
		const gateway = createMcpTool({ manager });
		const direct = wrapToolDefinition(createMcpDirectToolDefinitions(manager)[0]);
		const target = { server: "fake", tool: "read_note" };
		const script: McpGatewayExecutionContext = { surface: "model", caller: "model", parentToolCallId: "run-1" };
		const events: McpManagerEvent[] = [];
		manager.subscribe((event) => events.push(event));

		for (const fail of [false, true]) {
			const args = { fail };
			for (const { toolCallId, call } of [
				{
					toolCallId: "gateway-1",
					call: () => gateway.execute("gateway-1", { action: "call", ...target, arguments: args }),
				},
				{ toolCallId: "direct-1", call: () => direct.execute("direct-1", args) },
				{ call: () => manager.callToolRaw(target.server, target.tool, args, script) },
				{ call: () => manager.callTool({ action: "call", ...target, arguments: args }, createGatewayContext()) },
			]) {
				events.length = 0;
				// The tools return a failure as their result; the manager's own callers get it thrown.
				if (fail && toolCallId === undefined) await expect(call()).rejects.toThrow("server failed");
				else await call();
				expect(events).toMatchObject([
					{ type: "mcp_call_start", call: { ...target, status: "started" } },
					{ type: "mcp_call_update", call: target, progress: { message: "halfway" } },
					{ type: "mcp_call_end", call: { ...target, status: fail ? "failed" : "completed" } },
				]);
				for (const event of events) {
					if (toolCallId === undefined) expect(event).not.toHaveProperty("toolCallId");
					else expect(event).toHaveProperty("toolCallId", toolCallId);
					expect(event).not.toHaveProperty("call.toolCallId");
					expectJsonData(event, `${event.type} event`);
				}
			}
		}
		// The record of recent calls, which phones receive, stays as it is.
		const { recentCalls } = manager.getServer("fake");
		expect(recentCalls).toHaveLength(8);
		for (const recent of recentCalls) expect(recent).not.toHaveProperty("toolCallId");
		await manager.dispose();
	});

	it("tells a server whose tools could not be loaded from one that has none", async () => {
		const args = { action: "list_tools", server: "fake" } as const;
		const list = async (clientFactory: McpClientFactory) => {
			const tempDir = makeTempDir();
			tempDirs.push(tempDir);
			const { manager, gateway } = createContractGateway(tempDir, clientFactory);
			const result = await gateway.execute("list", args);
			await manager.dispose();
			return { summary: result.details.summary, title: plainText(mcpCard(args, result).title) };
		};
		const configDir = makeTempDir();
		tempDirs.push(configDir);
		const connection = await createFakeFactory("unused").connect(createTestConfig(configDir).servers.fake, {});
		connection.listTools = async () => ({ tools: [] });

		expect(await list({ connect: async () => connection })).toEqual({
			summary: { count: 0 },
			title: "Found 0 tools from fake",
		});
		const unreachable = async () => {
			throw new Error("spawn fake-mcp ENOENT");
		};
		expect(await list({ connect: unreachable })).toEqual({
			summary: {
				incomplete: true,
				label: "This server's tool catalog is unavailable. Connect to the server to load it.",
			},
			title: "Tool list unavailable for fake",
		});
	});

	it("says that more follows a cache read the output limit shortened", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		// Within the limit as text, but not once JSON escapes its quotes and line feeds.
		const output = '"a"\n'.repeat(12_000);
		const connection = await createFakeFactory("unused").connect(createTestConfig(tempDir).servers.fake, {});
		connection.callTool = async () => ({ content: [{ type: "text", text: output }] });
		const { manager, gateway, run } = createContractGateway(tempDir, { connect: async () => connection }, 50 * 1024);
		const called = await run({ action: "call", server: "fake", tool: "read_note" });
		const read = { action: "read_cache", cacheId: (called.cache as { id: string }).id } as const;

		const first = await gateway.execute("first", read);
		const { nextCursor } = first.details.result as { nextCursor: string };
		expect(Number(nextCursor)).toBeLessThan(output.length);
		expect(first.details.summary).toEqual({ more: true });
		expect(plainText(mcpCard(read, first).title)).toBe("Read cached MCP output (more available)");

		const last = await gateway.execute("last", { ...read, cursor: nextCursor });
		expect(last.details.result).not.toHaveProperty("nextCursor");
		expect(last.details.summary).toEqual({});
		await manager.dispose();
	});

	it("returns JSON-admissible auth results and events for a server that has not connected", async () => {
		const tempDir = makeTempDir();
		tempDirs.push(tempDir);
		const manager = new McpManager({
			config: createTestConfig(tempDir, {
				transport: "streamable-http",
				url: "https://api.example/mcp",
				auth: { type: "oauth", flow: "device", clientId: "volt-test" },
			}),
			clientFactory: createFakeFactory("unused"),
			metadataCache: new McpMetadataCache({ agentDir: tempDir }),
			outputStore: new McpOutputStore({ agentDir: tempDir, maxOutputBytes: 1024, maxOutputLines: 10 }),
			oauthStore: McpOAuthStore.fromStorage(new InMemoryAuthStorageBackend()),
		});
		const events: McpManagerEvent[] = [];
		manager.subscribe((event) => events.push(event));

		expectJsonData(manager.cancelServerAuth("fake"), "Cancel result");
		const loggedOut = await manager.logoutServer("fake");
		expectJsonData(loggedOut, "Logout result");
		expect(loggedOut.serverSummary).toMatchObject({ id: "fake", authState: "required" });

		const authStatuses = events.flatMap((event) => (event.type === "mcp_auth_update" ? [event.status] : []));
		expect(authStatuses).toEqual(["cancelled", "logged_out"]);
		for (const event of events) expectJsonData(event, `${event.type} event`);
		await manager.dispose();
	});
});
