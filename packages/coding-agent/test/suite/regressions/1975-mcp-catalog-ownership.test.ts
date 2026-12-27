import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { type QueryName, type QueryParams, type QueryResult, REMOTE_CAPABILITIES } from "@hansjm10/volt-protocol";
import type { Tool } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { codeModeCallExpression, computeCodeModeBindings } from "../../../src/core/code-mode/bindings.ts";
import { DefaultMcpClientFactory } from "../../../src/core/mcp/client-factory.ts";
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
import { HeldMcpServer } from "../../utilities/held-mcp-server.ts";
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
	try {
		for (const harness of harnesses.splice(0)) await harness.cleanup();
	} finally {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	}
});

interface FixtureOptions {
	resourcesOnly?: boolean;
	metadataRefreshMs?: number;
}

function setup(options: FixtureOptions) {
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
	const requests: string[] = [];
	const state = {
		now: Date.now(),
		version: "1",
		tools: [previous],
		resources: [{ name: "old", uri: "notes:old" }],
		failure: undefined as Failure | undefined,
	};
	const stub: McpClientFactory = {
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
	function createManager(clientFactory: McpClientFactory) {
		const config = loadMcpConfig(source);
		const cache = new McpMetadataCache(cacheOptions);
		const manager = new McpManager({
			config,
			clientFactory,
			metadataCache: cache,
			outputStore: new McpOutputStore({ agentDir }),
		});
		return { manager, cache, definition: config.servers.notes };
	}
	async function seed(clientFactory = stub) {
		const { manager, cache } = createManager(clientFactory);
		try {
			await manager.connectServer(server);
		} finally {
			await manager.dispose();
		}
		requests.length = 0;
		state.tools = [current];
		state.resources = resources;
		return cache.get(server)!;
	}

	async function open(clientFactory = stub) {
		const { manager, cache, definition } = createManager(clientFactory);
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
		return { manager, cache, definition, query, model, requests, state };
	}
	return { root, source, configure, seed, open, stub, state, requests, cacheOptions };
}

async function fixture(options: FixtureOptions = {}) {
	const { root, source, configure, seed, open, state, requests, cacheOptions } = setup(options);
	const project = source.cwd;
	configure(source.agentDir);
	configure(join(project, ".volt"));
	const saved = await seed();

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

function expectEmptyViews(views: Awaited<ReturnType<typeof cachedViews>>, resourceCount?: number) {
	for (const summary of views.summaries) {
		expect(summary.toolCounts).toEqual({ cached: 0, enabled: 0 });
		expect(summary.resourceCount).toBe(resourceCount);
		expect(summary).not.toHaveProperty("promptCount");
	}
	expect(views.search).toMatchObject({ matches: [] });
	expect(views.search).not.toHaveProperty("selectedTool");
	expect(views).toMatchObject({ direct: [], callable: [], paths: [] });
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
	expectEmptyViews(before, resourceCount);
	expectEmptyViews(await cachedViews(catalog), resourceCount);
}

async function expectRecovered(catalog: Catalog) {
	const { query, model } = catalog;
	const list = await query("mcp.tools", { server });
	const { tool } = await query("mcp.tool", { server, tool: current.name });
	expect(list).toMatchObject({ stale: false, tools: [current] });
	expect(tool).toMatchObject(current);
	await expect(query("mcp.tool", { server, tool: previous.name })).rejects.toThrow("MCP tool not found");
	expect(await model({ action: "list_tools" })).toMatchObject({
		stale: false,
		total: 1,
		tools: [{ name: current.name }],
	});
	const description = await model({ action: "describe", tool: current.name });
	expect(JSON.stringify([list, tool, description])).not.toMatch(/unpublished manuscripts|folioNumber/);
	expect(description).toMatchObject({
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

async function refreshResources(catalog: Catalog, configHash = hashMcpServerConfig(catalog.definition)) {
	const { state, manager, requests, cache } = catalog;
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

async function expectMatching(catalog: Catalog, saved: Fixture["saved"], stale: boolean, failure: Failure) {
	const { manager, cache, query, model, requests, state } = catalog;
	state.failure = failure;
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
	await expect(manager.listTools(server, undefined, { restrictedTrustedRead: true })).rejects.toThrow(/failed/);
	expect(requests.filter((request) => request === failure)).toHaveLength(stale ? 5 : 1);
	expect(cache.get(server)).toEqual(saved);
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
					expect(hashMcpServerConfig(catalog.definition)).not.toBe(saved.configHash);
					await expectUnavailable(catalog, failure);
					state.failure = undefined;
					await expectRecovered(catalog);
					requests.length = 0;
					await expectRecovered(await open());
					expect(requests).toEqual([]);
				},
			);

			it(`keeps matching ${age} tools for unrestricted inspection when ${failure} fails`, async () => {
				const { state, saved, open } = await fixture();
				const stale = age === "expired";
				if (stale) state.now += 1_001;
				await expectMatching(await open(), saved, stale, failure);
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

type UserLocation = "agent" | "shared";

function userProjects(location: UserLocation, options: FixtureOptions & { client?: McpClientFactory | "real" } = {}) {
	const { root, source, configure, seed, open, stub, state, requests, cacheOptions } = setup(options);
	const userDir = location === "agent" ? source.agentDir : join(root, ".config", "mcp");
	const first = source.cwd;
	const second = join(root, "second");
	mkdirSync(first);
	mkdirSync(second);
	function factory(cwd: string) {
		source.cwd = cwd;
		const factory = new DefaultMcpClientFactory({ cwd });
		// Keep the factory's real launch directory even when controlling the server's responses.
		if (options.client !== "real") vi.spyOn(factory, "connect").mockImplementation((options.client ?? stub).connect);
		return factory;
	}
	return {
		first,
		second,
		state,
		requests,
		cacheOptions,
		configure: (overrides: Partial<McpServerConfig>) => configure(userDir, overrides),
		seed: () => seed(factory(first)),
		// An injected factory with no launch resolver writes the original, unresolved configuration hash.
		seedUnscoped: () => seed(stub),
		open: (cwd = second) => open(factory(cwd)),
	};
}

async function realProjects(location: UserLocation, cwd: string | undefined) {
	const { first, second, configure, seed, open } = userProjects(location, { client: "real" });
	const script = join(import.meta.dirname, "..", "..", "fixtures", "mcp-stdio-server.ts");
	const log = "launch.log";
	configure({ command: process.execPath, args: [script, "directory", log], cwd });
	for (const [project, tool] of [
		[first, previous],
		[second, current],
	] as const) {
		const dir = join(project, cwd ?? "");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "tool.json"), JSON.stringify(tool));
	}
	const saved = await seed();
	expect(saved).toMatchObject({
		serverVersion: "notes@1",
		tools: [previous],
		resources: [{ name: previous.name }],
		prompts: [{ name: previous.name }],
	});
	expect(readFileSync(join(first, cwd ?? "", log), "utf8")).toContain("tools/list");
	const path = join(second, cwd ?? "", log);
	const seen = () => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : []);
	return { saved, open, seen };
}

describe("#1984 MCP catalog ownership by launch directory", () => {
	const cases = (["agent", "shared"] as const).flatMap((location) =>
		[undefined, ".", "subdir"].map((cwd) => ({ location, cwd })),
	);

	it.each(cases)(
		"$location cwd=$cwd hides the first catalog until inspection launches the second server",
		async ({ location, cwd }) => {
			const { saved, open, seen } = await realProjects(location, cwd);
			const catalog = await open();
			expect(catalog.definition.source.scope).toBe("user");
			expect(catalog.cache.get(server)).toEqual(saved);
			expectEmptyViews(await cachedViews(catalog));
			expect(seen()).toEqual([]);
			await expectRecovered(catalog);
			expect(catalog.cache.get(server)?.serverVersion).toBe(saved.serverVersion);
			const discovery = seen();
			expect(discovery).toContain("tools/list");
			expect(discovery.filter((method) => method === "start")).toHaveLength(1);
			await catalog.manager.dispose();
			await expectRecovered(await open());
			expect(seen()).toEqual(discovery);
		},
	);

	it.each(cases)(
		"$location cwd=$cwd lets the first call discover a tool unique to the second server",
		async ({ location, cwd }) => {
			const { saved, open, seen } = await realProjects(location, cwd);
			const { cache, model } = await open();
			expect(cache.get(server)).toEqual(saved);
			expect(seen()).toEqual([]);
			expect(await model({ action: "call", tool: current.name, arguments: { slug: "beta" } })).toMatchObject({
				status: "completed",
				content: 'public_note {"slug":"beta"}',
			});
			expect(seen().filter((method) => method.startsWith("tools/"))).toEqual(["tools/list", "tools/call"]);
		},
	);

	for (const failure of ["connect", "tools"] as const) {
		for (const age of ["fresh", "expired"]) {
			it.each(cases)(
				`$location cwd=$cwd rejects ${age} foreign tools when ${failure} fails, then recovers`,
				async ({ location, cwd }) => {
					const { configure, seed, open, state } = userProjects(location);
					configure({ cwd });
					const saved = await seed();
					if (age === "expired") state.now += 1_001;
					const catalog = await open();
					expect(catalog.cache.get(server)).toEqual(saved);
					await expectUnavailable(catalog, failure);
					state.failure = undefined;
					await expectRecovered(catalog);
					expect(catalog.cache.get(server)?.tools).toEqual([current]);
				},
			);
		}
	}

	it.each(cases)("$location cwd=$cwd rejects an older unscoped v3 entry", async ({ location, cwd }) => {
		const { configure, seedUnscoped, open, state, cacheOptions } = userProjects(location);
		configure({ cwd });
		const old = await seedUnscoped();
		const catalog = await open();
		expect(old.configHash).toBe(hashMcpServerConfig(catalog.definition));
		expect(catalog.cache.get(server)).toEqual(old);
		await expectUnavailable(catalog, "connect");
		state.failure = undefined;
		await expectRecovered(catalog);
		expect(catalog.definition.cwd).toBe(cwd);
		const updated = new McpMetadataCache(cacheOptions).get(server);
		expect(updated?.tools).toEqual([current]);
		expect(updated?.configHash).not.toBe(old.configHash);
	});

	it("does not claim a catalog for an invalid file URL", async () => {
		const { configure, seedUnscoped, open } = userProjects("agent");
		configure({ cwd: "file://%" });
		await seedUnscoped();
		await expectUnavailable(await open(), "connect");
	});

	it.each(cases)(
		"$location cwd=$cwd keeps only the second directory's resources across a reopen",
		async ({ location, cwd }) => {
			const { configure, second, seed, open, cacheOptions } = userProjects(location, { resourcesOnly: true });
			configure({ cwd });
			const saved = await seed();
			expect(saved.tools).toEqual([previous]);
			expect(saved.prompts).toEqual([{ name: "old_prompt" }]);
			const catalog = await open();
			await refreshResources(catalog, hashMcpServerConfig({ ...catalog.definition, cwd: join(second, cwd ?? "") }));
			catalog.requests.length = 0;
			const reopened = await open();
			expect(reopened.cache.get(server)).toEqual(catalog.cache.get(server));
			await expectUnavailable(reopened, "connect", 1);
			const dir = join(cacheOptions.agentDir, "mcp", "metadata");
			const files = readdirSync(dir);
			expect(files).toHaveLength(1);
			expect(JSON.parse(readFileSync(join(dir, files[0]), "utf8"))).toEqual({
				version: 3,
				metadata: catalog.cache.get(server),
			});
		},
	);

	it.each(["same project", "equivalent cwd", "absolute", "relative", "streamable-http", "sse"] as const)(
		"reuses matching %s metadata locally and offline but not for restricted reads",
		async (kind) => {
			const { first, second, configure, seed, open, requests, state } = userProjects("agent");
			const shared = join("..", "first");
			if (kind === "streamable-http" || kind === "sse")
				configure({ transport: kind, command: undefined, url: "https://notes.example/mcp" });
			else configure({ cwd: kind === "relative" ? shared : kind === "same project" ? undefined : first });
			const saved = await seed();
			if (kind === "equivalent cwd") configure({ cwd: shared });
			const project = kind === "same project" ? first : second;
			await expectMatching(await open(project), saved, false, "connect");
			requests.length = 0;
			state.now += 1_001;
			await expectMatching(await open(project), saved, true, "tools");
		},
	);

	it("shares the same server ID's call limit across launch directories", async () => {
		const held = new HeldMcpServer();
		const { first, open, configure } = userProjects("agent", { client: held.clientFactory });
		configure({ maxConcurrentCalls: 1 });
		const a = await open(first);
		const b = await open();
		const calls = [a, b].map(({ model }, index) =>
			model({ action: "call", tool: "wait", arguments: { label: String(index) } }),
		);
		try {
			await held.expectArrivals(["0"]);
			held.release("0");
			await held.expectArrivals(["0", "1"]);
			held.release("1");
			await Promise.all(calls);
			expect(held.peak).toBe(1);
		} finally {
			held.releaseAll();
			await Promise.allSettled(calls);
		}
	});
});
