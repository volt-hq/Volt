import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { type QueryName, type QueryParams, type QueryResult, REMOTE_CAPABILITIES } from "@hansjm10/volt-protocol";
import type { Tool } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { codeModeCallExpression, computeCodeModeBindings } from "../../../src/core/code-mode/bindings.ts";
import { hashMcpMetadata, hashMcpServerConfig } from "../../../src/core/mcp/config.ts";
import { loadMcpConfig } from "../../../src/core/mcp/config-loader.ts";
import { createMcpTool, type McpGatewayToolInput } from "../../../src/core/mcp/gateway-tool.ts";
import { McpManager } from "../../../src/core/mcp/manager.ts";
import { McpMetadataCache } from "../../../src/core/mcp/metadata-cache.ts";
import { McpOutputStore } from "../../../src/core/mcp/output-store.ts";
import type { McpClientFactory, McpServerConfig } from "../../../src/core/mcp/types.ts";
import type { IntentContext, IntentTarget } from "../../../src/core/protocol/intents/types.ts";
import { remoteProfile } from "../../../src/core/protocol/profiles.ts";
import { queryRegistry } from "../../../src/core/protocol/queries/index.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

const server = "notes";
const previous: Tool = {
	name: "archive_note",
	description: "Read unpublished manuscripts",
	inputSchema: { type: "object", properties: { folioNumber: { type: "number" } } },
};
const current: Tool = {
	name: "public_note",
	description: "Read public notes",
	inputSchema: { type: "object", properties: { slug: { type: "string" } } },
};
const resources = [{ name: "current", uri: "notes:current" }];
const reset = new Date(0).toISOString();
const changes = ["project", "command", "trust", "includeTools", "excludeTools"] as const;
type Change = (typeof changes)[number];
type Failure = "connect" | "tools";

const directories: string[] = [];
const harnesses: Harness[] = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fixture(options: { resourcesOnly?: boolean; metadataRefreshMs?: number } = {}) {
	const root = mkdtempSync(join(tmpdir(), "volt-1975-"));
	directories.push(root);
	vi.stubEnv("HOME", root);
	vi.stubEnv("USERPROFILE", root);
	const agentDir = join(root, "agent");
	const project = join(root, "first");
	function configure(dir: string, overrides: Partial<McpServerConfig> = {}) {
		mkdirSync(dir, { recursive: true });
		const notes = {
			command: "notes-server",
			directTools: true,
			trustedReads: { resources: true, tools: options.resourcesOnly ? [] : [previous.name] },
			metadataRefreshMs: options.metadataRefreshMs ?? 1_000,
			...overrides,
		};
		writeFileSync(join(dir, "mcp.json"), JSON.stringify({ servers: { notes } }));
	}
	configure(agentDir);
	configure(join(project, ".volt"));
	const requests: string[] = [];
	const state = {
		now: Date.now(),
		version: "1",
		tools: [previous],
		resources: [{ name: "old", uri: "notes:old" }],
		failure: undefined as Failure | undefined,
	};
	const clientFactory: McpClientFactory = {
		async connect() {
			requests.push("connect");
			if (state.failure === "connect") throw new Error("connection failed");
			return {
				getServerVersion: () => ({ name: server, version: state.version }),
				async listTools() {
					requests.push("tools");
					if (state.failure === "tools") throw new Error("listing failed");
					return { tools: state.tools };
				},
				async listResources() {
					requests.push("resources");
					return { resources: state.resources };
				},
				async listPrompts() {
					requests.push("prompts");
					return { prompts: [{ name: "old_prompt" }] };
				},
				readResource: async () => ({ contents: [] }),
				getPrompt: async () => ({ messages: [] }),
				callTool: async () => ({ content: [] }),
				close: async () => undefined,
			};
		},
	};
	const cacheOptions = { agentDir, now: () => state.now };
	const source = { agentDir, cwd: project, projectTrusted: true };
	function createManager() {
		const config = loadMcpConfig(source);
		const cache = new McpMetadataCache(cacheOptions);
		const manager = new McpManager({
			config,
			clientFactory,
			metadataCache: cache,
			outputStore: new McpOutputStore({ agentDir }),
		});
		return { manager, cache, configHash: hashMcpServerConfig(config.servers.notes) };
	}
	const seed = createManager();
	try {
		await seed.manager.connectServer(server);
	} finally {
		await seed.manager.dispose();
	}
	const saved = seed.cache.get(server)!;
	requests.length = 0;
	state.tools = [current];
	state.resources = resources;

	function change(kind: Change) {
		if (kind === "project") {
			source.cwd = join(root, "second");
			configure(join(source.cwd, ".volt"));
		} else if (kind === "trust") {
			source.projectTrusted = false;
		} else if (kind === "command") {
			configure(join(project, ".volt"), { command: "another-server" });
		} else {
			configure(
				join(project, ".volt"),
				kind === "includeTools" ? { includeTools: [current.name] } : { excludeTools: [previous.name] },
			);
			// On recovery the upstream still offers the excluded tool.
			state.tools.push(previous);
		}
	}

	async function open() {
		const { manager, cache, configHash } = createManager();
		const gateway = createMcpTool({
			manager,
			codeModeBinding: (id, tool) => codeModeCallExpression(["mcp", id, tool]),
		});
		const harness = await createHarness({ mcpManager: manager, tools: [gateway], cwd: source.cwd, agentDir });
		harnesses.push(harness);
		const profile = remoteProfile({
			grant: { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] },
			redaction: { workspacePath: source.cwd, remoteWorkspacePath: join(sep, "workspace") },
		});
		const context: IntentContext = {
			target: { session: harness.session } as IntentTarget,
			services: {},
			profile: profile.intents,
		};
		const redactor = profile.redactor();
		async function query<N extends QueryName>(name: N, params: QueryParams<N>) {
			const data = await queryRegistry.run(context, name, params);
			const frame = redactor.redact({ type: "result", queryId: "1975", data }, name);
			if (frame?.type !== "result") throw new Error(`Expected result for ${name}`);
			return frame.data as QueryResult<N>;
		}
		async function model(input: McpGatewayToolInput) {
			const result = await gateway.execute("1975", { server, ...input });
			expect(result.isError).not.toBe(true);
			expect(JSON.parse(getMessageText(result))).toEqual(result.details.result);
			return result.details.result;
		}
		return { manager, cache, configHash, query, model, requests, state };
	}
	return { state, requests, saved, change, open, cacheOptions };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Catalog = Awaited<ReturnType<Fixture["open"]>>;

async function cachedViews({ manager, query, model, requests }: Catalog) {
	const count = requests.length;
	const summaries = [manager.getServer(server), (await query("mcp.server", { server })).server];
	const search = await model({ action: "search", query: "note", includeSchema: true });
	const direct = manager.getDirectToolCandidates().map(({ tool }) => tool);
	const mcpTools = manager.getCallableTools();
	const paths = computeCodeModeBindings({
		activeTools: [{ name: "mcp", kind: "builtin", resolver: undefined }],
		grantProfile: undefined,
		mcpTools,
	}).map(({ path }) => path);
	expect(requests).toHaveLength(count);
	return { summaries, search, direct, callable: mcpTools.map(({ tool }) => tool), paths };
}

async function expectUnavailable(catalog: Catalog, failure: Failure, resourceCount?: number) {
	const { query, model, requests, state } = catalog;
	state.failure = failure;
	const before = await cachedViews(catalog);
	const tools = await query("mcp.tools", { server });
	const page = await model({ action: "list_tools" });
	const detail = await model({ action: "describe", tool: previous.name });
	expect(requests.filter((request) => request === failure)).toHaveLength(3);
	expect(tools).toMatchObject({ tools: [], stale: true });
	expect(tools).not.toHaveProperty("metadataHash");
	await expect(query("mcp.tool", { server, tool: previous.name })).rejects.toThrow("MCP tool not found");
	expect(requests.filter((request) => request === failure)).toHaveLength(4);
	expect(page).toEqual({ action: "list_tools", server, tools: [], total: 0, stale: true });
	// The missing response echoes the requested name, but supplies no catalog fields or binding.
	expect(detail).toEqual({
		action: "describe",
		server,
		tool: previous.name,
		status: "metadata_missing",
		message: expect.any(String),
	});
	expect(JSON.stringify([tools, page, detail])).not.toMatch(/unpublished manuscripts|folioNumber/);
	for (const views of [before, await cachedViews(catalog)]) {
		for (const summary of views.summaries) {
			expect(summary.toolCounts).toEqual({ cached: 0, enabled: 0 });
			expect(summary.resourceCount).toBe(resourceCount);
			expect(summary).not.toHaveProperty("promptCount");
		}
		expect(views.search).toMatchObject({ matches: [] });
		expect(views.search).not.toHaveProperty("selectedTool");
		expect(views).toMatchObject({ direct: [], callable: [], paths: [] });
	}
}

async function expectRecovered(catalog: Catalog) {
	const { query, model } = catalog;
	expect(await query("mcp.tools", { server })).toMatchObject({ stale: false, tools: [current] });
	expect((await query("mcp.tool", { server, tool: current.name })).tool).toMatchObject(current);
	await expect(query("mcp.tool", { server, tool: previous.name })).rejects.toThrow("MCP tool not found");
	expect(await model({ action: "list_tools" })).toMatchObject({
		stale: false,
		total: 1,
		tools: [{ name: current.name }],
	});
	expect(await model({ action: "describe", tool: current.name })).toMatchObject({
		tool: current.name,
		inputSchema: current.inputSchema,
		codeMode: { call: "tools.mcp.notes.public_note(args)" },
	});
	const views = await cachedViews(catalog);
	expect(views).toMatchObject({
		search: {
			matches: [{ tool: current.name }],
			selectedTool: { tool: current.name, inputSchema: current.inputSchema },
		},
		direct: [current],
		callable: [current.name],
		paths: [["mcp", server, current.name]],
	});
	for (const summary of views.summaries) expect(summary.toolCounts).toMatchObject({ cached: 1, enabled: 1 });
}

async function refreshResources(catalog: Catalog) {
	const { state, manager, requests, cache, configHash } = catalog;
	state.failure = undefined;
	requests.length = 0;
	state.now += 100;
	await manager.connectServer(server, undefined, { restrictedTrustedRead: true });
	expect(requests.filter((request) => request !== "connect")).toEqual(["resources"]);
	const content = { tools: [], resources, prompts: [], configHash, serverVersion: `${server}@${state.version}` };
	expect(cache.get(server)).toEqual({
		server,
		...content,
		metadataHash: hashMcpMetadata(content),
		toolsLastSeenAt: reset,
		resourcesLastSeenAt: new Date(state.now).toISOString(),
		promptsLastSeenAt: reset,
	});
	const summary = manager.getServer(server);
	expect(summary.toolCounts).toEqual({ cached: 0, enabled: 0 });
	expect(summary.resourceCount).toBe(1);
	expect(summary).not.toHaveProperty("promptCount");
}

describe("#1975 MCP catalog ownership", () => {
	for (const failure of ["connect", "tools"] as const) {
		for (const age of ["fresh", "expired"]) {
			it.each(changes)(
				`hides the ${age} catalog after changing %s when ${failure} fails, then recovers`,
				async (kind) => {
					const { state, requests, saved, change, open } = await fixture();
					change(kind);
					if (age === "expired") state.now += 1_001;
					const catalog = await open();
					expect(catalog.cache.get(server)).toEqual(saved);
					expect(catalog.configHash).not.toBe(saved.configHash);
					await expectUnavailable(catalog, failure);
					state.failure = undefined;
					await expectRecovered(catalog);
					requests.length = 0;
					await expectRecovered(await open());
					expect(requests).toEqual([]);
				},
			);

			it(`keeps matching ${age} tools for unrestricted inspection when ${failure} fails`, async () => {
				const { state, requests, saved, open } = await fixture();
				const stale = age === "expired";
				if (stale) state.now += 1_001;
				state.failure = failure;
				const { manager, cache, query, model } = await open();
				const tool = { ...previous, lastSeenAt: saved.toolsLastSeenAt, stale };
				expect(await query("mcp.tools", { server })).toMatchObject({
					tools: [tool],
					stale,
					metadataHash: saved.metadataHash,
				});
				expect((await query("mcp.tool", { server, tool: previous.name })).tool).toMatchObject(tool);
				expect(await model({ action: "describe", tool: previous.name })).toMatchObject({
					inputSchema: previous.inputSchema,
				});
				expect(await model({ action: "list_tools" })).toMatchObject({
					stale,
					tools: [{ name: previous.name }],
					metadataHash: saved.metadataHash,
				});
				expect(requests.filter((request) => request === failure)).toHaveLength(stale ? 4 : 0);
				if (!stale) expect(requests).toEqual([]);
				await expect(manager.listTools(server, undefined, { restrictedTrustedRead: true })).rejects.toThrow(
					/failed/,
				);
				expect(cache.get(server)).toEqual(saved);
			});
		}

		it.each([reset, "invalid"])(`rejects mixed v3 categories stamped %s when ${failure} fails`, async (stamp) => {
			const { saved, open, cacheOptions } = await fixture({
				resourcesOnly: true,
				metadataRefreshMs: Number.MAX_SAFE_INTEGER,
			});
			// Reproduce an existing mixed file independently of the current cache writer.
			const dir = join(cacheOptions.agentDir, "mcp", "metadata");
			const { tools, prompts, serverVersion, configHash } = saved;
			const content = { tools, resources, prompts, serverVersion, configHash };
			const metadata = {
				...saved,
				...content,
				metadataHash: hashMcpMetadata(content),
				toolsLastSeenAt: stamp,
				promptsLastSeenAt: stamp,
			};
			writeFileSync(join(dir, readdirSync(dir)[0]), JSON.stringify({ version: 3, metadata }));
			const catalog = await open();
			expect(catalog.cache.get(server)).toEqual(metadata);
			await expectUnavailable(catalog, failure, 1);
			await refreshResources(catalog);
			expect(new McpMetadataCache(cacheOptions).get(server)).toEqual(catalog.cache.get(server));
		});
	}

	it.each(["configuration", "server version"])("only retains new resources after a change of %s", async (identity) => {
		const { state, change, open, cacheOptions } = await fixture({ resourcesOnly: true });
		if (identity === "configuration") change("command");
		else state.version = "2";
		const catalog = await open();
		await refreshResources(catalog);
		expect(new McpMetadataCache(cacheOptions).get(server)).toEqual(catalog.cache.get(server));
	});

	it("keeps matching expired tools and prompts without renewing them on a resource-only refresh", async () => {
		const { open, state, saved, requests } = await fixture({ resourcesOnly: true });
		state.now += 1_001;
		const { manager } = await open();
		await manager.connectServer(server, undefined, { restrictedTrustedRead: true });
		expect(requests).toEqual(["connect", "resources"]);
		state.failure = "tools";
		const { cache, query } = await open();
		expect(cache.get(server)).toMatchObject({
			tools: saved.tools,
			toolsLastSeenAt: saved.toolsLastSeenAt,
			prompts: saved.prompts,
			promptsLastSeenAt: saved.promptsLastSeenAt,
			resources,
			resourcesLastSeenAt: new Date(state.now).toISOString(),
		});
		expect(await query("mcp.tools", { server })).toMatchObject({ stale: true, tools: [previous] });
		expect(requests).toEqual(["connect", "resources", "connect", "tools"]);
	});

	it("does not load full schemas for compact search, pages or offline fallback", async () => {
		const { open, requests, state } = await fixture();
		const { cache, model } = await open();
		const full = vi.spyOn(cache, "get");
		const selected = vi.spyOn(cache, "getTool");
		expect(await model({ action: "search", query: "note" })).toMatchObject({ matches: [{ tool: previous.name }] });
		expect(await model({ action: "list_tools" })).toMatchObject({ tools: [{ name: previous.name }] });
		expect(requests).toEqual([]);
		state.now += 1_001;
		state.failure = "tools";
		expect(await model({ action: "list_tools" })).toMatchObject({ stale: true, tools: [{ name: previous.name }] });
		expect(requests).toEqual(["connect", "tools"]);
		expect(full).not.toHaveBeenCalled();
		expect(selected).not.toHaveBeenCalled();
	});
});
