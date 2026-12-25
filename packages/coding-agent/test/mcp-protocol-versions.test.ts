import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createMcpHandler,
	McpServer,
	Server,
	WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { InMemoryAuthStorageBackend } from "../src/core/auth-storage.ts";
import { DefaultMcpClientFactory } from "../src/core/mcp/client-factory.ts";
import {
	createEmptyMcpMergedConfig,
	finalizeMcpConfig,
	mergeMcpConfigFile,
	sourceForMcpConfigPath,
} from "../src/core/mcp/config.ts";
import { createMcpToolDefinition, type McpGatewayToolInput } from "../src/core/mcp/gateway-tool.ts";
import { McpManager } from "../src/core/mcp/manager.ts";
import { McpMetadataCache } from "../src/core/mcp/metadata-cache.ts";
import { McpOAuthStore } from "../src/core/mcp/oauth-store.ts";
import { McpOutputStore } from "../src/core/mcp/output-store.ts";
import type { McpResolvedConfig } from "../src/core/mcp/types.ts";
import { createNoteServer, type HttpMcpServer, serveMcpHttp } from "./utilities/mcp-note-server.ts";

const STDIO_SERVER = join(import.meta.dirname, "fixtures", "mcp-stdio-server.ts");

const cleanups: (() => Promise<void> | void)[] = [];
let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
	warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	const warnings = warn.mock.calls.map(String);
	warn.mockRestore();
	expect(warnings).toEqual([]);
});

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "volt-mcp-versions-"));
	cleanups.push(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
	return directory;
}

function configOf(directory: string, notes: Record<string, unknown>): McpResolvedConfig {
	const merged = createEmptyMcpMergedConfig();
	mergeMcpConfigFile(
		merged,
		{ settings: { prompts: "model" }, servers: { notes: { lifecycle: "keep-alive", ...notes } } },
		sourceForMcpConfigPath(join(directory, "mcp.json"), {
			scope: "user",
			label: "test",
			precedence: 1,
			shared: false,
		}),
	);
	return finalizeMcpConfig(merged);
}

function managerOf(
	directory: string,
	notes: Record<string, unknown>,
	env: NodeJS.ProcessEnv = process.env,
): McpManager {
	const manager = new McpManager({
		config: configOf(directory, notes),
		clientFactory: new DefaultMcpClientFactory({ cwd: directory, env }),
		metadataCache: new McpMetadataCache({ agentDir: directory }),
		outputStore: new McpOutputStore({ agentDir: directory, maxOutputBytes: 4096, maxOutputLines: 200 }),
	});
	cleanups.push(() => manager.dispose());
	return manager;
}

/** What the model gets from one gateway call. */
async function gateway(manager: McpManager, input: Omit<McpGatewayToolInput, "server">) {
	const result = await createMcpToolDefinition({ manager }).execute(
		"call",
		{ ...input, server: "notes" },
		undefined,
		undefined,
		undefined as never,
	);
	const [content] = result.content;
	return { isError: result.isError === true, text: content?.type === "text" ? content.text : "" };
}

interface RunningServer {
	config: Record<string, unknown>;
	/** Every process start and message the server saw, in order. */
	seen(): string[];
}

function stdioServer(kind: string): RunningServer {
	const log = join(temporaryDirectory(), "log");
	return {
		config: { command: process.execPath, args: [STDIO_SERVER, kind, log] },
		seen: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
	};
}

async function httpServer(handler: (request: Request) => Promise<Response>): Promise<RunningServer> {
	const server: HttpMcpServer = await serveMcpHttp(handler);
	cleanups.push(() => server.close());
	return { config: { transport: "streamable-http", url: server.url }, seen: () => server.requests };
}

/** The sessions of 2025-era servers: one transport, which refuses what comes before `initialize`. */
async function sessionHandler(): Promise<(request: Request) => Promise<Response>> {
	const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => "session-1" });
	await createNoteServer().connect(transport);
	return (request) => transport.handleRequest(request);
}

const SERVERS: { name: string; start: () => Promise<RunningServer>; initializes: boolean }[] = [
	{ name: "a 2026-07-28 stdio server", start: async () => stdioServer("new"), initializes: false },
	{ name: "a stdio server of both generations", start: async () => stdioServer("both"), initializes: false },
	{ name: "an older stdio server", start: async () => stdioServer("old"), initializes: true },
	{
		name: "a 2026-07-28 HTTP server",
		start: () => httpServer(createMcpHandler(createNoteServer, { legacy: "reject" }).fetch),
		initializes: false,
	},
	{
		name: "an HTTP server of both generations",
		start: () => httpServer(createMcpHandler(createNoteServer).fetch),
		initializes: false,
	},
	{ name: "an older HTTP server", start: async () => httpServer(await sessionHandler()), initializes: true },
];

describe("MCP servers of each protocol generation", () => {
	it.each(SERVERS)("does everything the gateway offers with $name", async ({ start, initializes }) => {
		const server = await start();
		const manager = managerOf(temporaryDirectory(), server.config);

		const listed = await gateway(manager, { action: "list_tools" });
		expect(listed.text).toContain("read_note");
		expect(await gateway(manager, { action: "call", tool: "read_note", arguments: { id: "7" } })).toMatchObject({
			isError: false,
			text: expect.stringContaining("note 7"),
		});
		expect((await gateway(manager, { action: "list_resources" })).text).toContain("note://first");
		expect((await gateway(manager, { action: "read_resource", resourceUri: "note://first" })).text).toContain(
			"first note",
		);
		expect((await gateway(manager, { action: "list_prompts" })).text).toContain("summarize");
		expect(
			(await gateway(manager, { action: "get_prompt", prompt: "summarize", arguments: { id: "7" } })).text,
		).toContain("Summarize note 7");
		expect((await manager.disconnectServer("notes")).server.status).toBe("disconnected");

		const seen = server.seen();
		expect(seen.some((entry) => entry.endsWith("initialize"))).toBe(initializes);
		// The version check runs in the process the session then uses.
		expect(seen.filter((entry) => entry === "start")).toHaveLength("command" in server.config ? 1 : 0);
	});

	it("starts a stdio server again when it exits at the version check, and skips the check from then on", async () => {
		const server = stdioServer("old-exits");
		const manager = managerOf(temporaryDirectory(), server.config);

		await manager.connectServer("notes");
		expect(server.seen().slice(0, 4)).toEqual(["start", "server/discover", "start", "initialize"]);
		await manager.disconnectServer("notes");
		const before = server.seen().length;
		await manager.connectServer("notes");
		expect(server.seen().slice(before, before + 2)).toEqual(["start", "initialize"]);
	});

	it("waits half the connect timeout for a stdio server that ignores the version check", async () => {
		const server = stdioServer("old-silent");
		const manager = managerOf(temporaryDirectory(), { ...server.config, connectTimeoutMs: 3_000 });

		const started = performance.now();
		await manager.connectServer("notes");
		expect(performance.now() - started).toBeGreaterThanOrEqual(1_400);
		expect(server.seen().slice(0, 3)).toEqual(["start", "server/discover", "initialize"]);
	});

	it("connects to an older HTTP server that answers the version check with a server error", async () => {
		const older = await sessionHandler();
		const server = await httpServer(async (request) =>
			request.method === "POST" && (await request.clone().text()).includes('"server/discover"')
				? new Response("unknown method", { status: 500 })
				: older(request),
		);
		const manager = managerOf(temporaryDirectory(), server.config);
		expect((await gateway(manager, { action: "list_tools" })).text).toContain("read_note");
		expect(server.seen().slice(0, 2)).toEqual(["POST server/discover", "POST initialize"]);
	});

	it.each([401, 403])("reports a refused sign-in (HTTP %i) without trying another handshake", async (status) => {
		const server = await httpServer(async () => new Response("no", { status }));
		const manager = managerOf(temporaryDirectory(), server.config);
		await expect(manager.connectServer("notes")).rejects.toThrow(`HTTP ${status}`);
		expect(server.seen()).toEqual(["POST server/discover"]);
	});

	it.each(["stdio", "http"])("stops a %s connection cancelled during the version check", async (transport) => {
		const server =
			transport === "stdio" ? stdioServer("old-silent") : await httpServer(() => new Promise<Response>(() => {}));
		const directory = temporaryDirectory();
		const factory = new DefaultMcpClientFactory({ cwd: directory });
		const cancel = new AbortController();
		const connecting = factory.connect(configOf(directory, server.config).servers.notes, {
			signal: cancel.signal,
			timeout: 60_000,
		});
		const settled = expect(connecting).rejects.toMatchObject({ name: "AbortError" });
		await vi.waitFor(() => expect(server.seen().at(-1)).toMatch(/server\/discover$/), 10_000);
		cancel.abort();
		await settled;
		expect(server.seen().filter((entry) => entry.endsWith("initialize"))).toEqual([]);
	});

	it("gives a stdio server only the default environment and what its configuration names", async () => {
		const server = stdioServer("new");
		const manager = managerOf(
			temporaryDirectory(),
			{ ...server.config, envAllowlist: ["NOTES_REGION"], env: { NOTES_MODE: "test" } },
			{ ...process.env, NOTES_REGION: "eu", UNRELATED_SECRET: "do-not-pass" },
		);
		const { text } = await gateway(manager, { action: "call", tool: "list_environment" });
		expect(text).toContain("NOTES_REGION");
		expect(text).toContain("NOTES_MODE");
		expect(text).not.toContain("UNRELATED_SECRET");
	});
});

describe("results and errors of a 2026-07-28 server", () => {
	it("reports a tool the server refuses as a failed result, with the server's words", async () => {
		let removed = false;
		const server = await httpServer(
			createMcpHandler(() => {
				const notes = new McpServer({ name: "notes", version: "1" });
				const tool = notes.registerTool("read_note", {}, async () => ({ content: [] }));
				if (removed) tool.disable();
				return notes;
			}).fetch,
		);
		const manager = managerOf(temporaryDirectory(), server.config);
		await gateway(manager, { action: "list_tools" });
		removed = true;
		const result = await gateway(manager, { action: "call", tool: "read_note" });
		expect(result.isError).toBe(true);
		expect(result.text).toMatch(/read_note/);
		expect(result.text).not.toContain("MCP error");
		expect(manager.listServers()[0].recentCalls[0]).toMatchObject({ tool: "read_note", status: "failed" });
	});

	it("keeps structured content that is not an object, and pages its rows from the cache", async () => {
		const server = await httpServer(
			createMcpHandler(() => {
				const notes = new McpServer({ name: "notes", version: "1" });
				notes.registerTool("list_ids", {}, async () => ({ content: [], structuredContent: ["a", "b", "c"] }));
				return notes;
			}).fetch,
		);
		const manager = managerOf(temporaryDirectory(), server.config);
		const { text } = await gateway(manager, { action: "call", tool: "list_ids" });
		const { cache } = JSON.parse(text) as { cache: { id: string } };
		const page = await gateway(manager, { action: "read_cache", cacheId: cache.id, pointer: "", offset: 1 });
		expect(JSON.parse(page.text)).toMatchObject({ value: ["b", "c"], totalItems: 3 });
	});

	it("asks the server again on every refresh and resource read, whatever lifetime it gives its answers", async () => {
		let version = 1;
		const server = await httpServer(
			createMcpHandler(() => {
				const cacheHint = { ttlMs: 60 * 60 * 1000, cacheScope: "public" as const };
				const notes = new McpServer(
					{ name: "notes", version: "1" },
					{ cacheHints: { "tools/list": cacheHint, "resources/list": cacheHint, "resources/read": cacheHint } },
				);
				notes.registerTool(`tool_v${version}`, {}, async () => ({ content: [] }));
				notes.registerResource("first", "note://first", {}, async (uri) => ({
					contents: [{ uri: uri.href, text: `text v${version}` }],
				}));
				return notes;
			}).fetch,
		);
		const manager = managerOf(temporaryDirectory(), server.config);
		await manager.connectServer("notes");
		expect((await gateway(manager, { action: "list_tools" })).text).toContain("tool_v1");
		expect((await gateway(manager, { action: "read_resource", resourceUri: "note://first" })).text).toContain(
			"text v1",
		);
		version = 2;
		await manager.connectServer("notes");
		expect((await gateway(manager, { action: "list_tools" })).text).toContain("tool_v2");
		expect((await gateway(manager, { action: "read_resource", resourceUri: "note://first" })).text).toContain(
			"text v2",
		);
	});

	it("connects to a server that does not say who it is", async () => {
		const server = await httpServer(async (request) => {
			const { id, method } = (await request.json()) as { id: number; method: string };
			return Response.json({
				jsonrpc: "2.0",
				id,
				result: {
					resultType: "complete",
					ttlMs: 0,
					cacheScope: "private",
					...(method === "server/discover"
						? { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } }
						: { tools: [{ name: "read_note", inputSchema: { type: "object" } }] }),
				},
			});
		});
		const manager = managerOf(temporaryDirectory(), server.config);
		await manager.connectServer("notes");
		expect(manager.listServers()[0]).toMatchObject({ status: "ready", toolCounts: { live: 1 } });
		expect((await gateway(manager, { action: "list_resources" })).isError).toBe(false);
	});
});

describe("long listings", () => {
	/** A server with `pages` pages of one tool, resource, and prompt each. */
	function pagedServer(pages: number): Server {
		const server = new Server(
			{ name: "notes", version: "1" },
			{ capabilities: { tools: {}, resources: {}, prompts: {} } },
		);
		const page = (cursor: string | undefined) => {
			const number = Number(cursor ?? 1);
			return { number, ...(number < pages ? { nextCursor: String(number + 1) } : {}) };
		};
		server.setRequestHandler("tools/list", ({ params }) => {
			const { number, ...next } = page(params?.cursor);
			return { tools: [{ name: `tool_${number}`, inputSchema: { type: "object" } }], ...next };
		});
		server.setRequestHandler("resources/list", ({ params }) => {
			const { number, ...next } = page(params?.cursor);
			return { resources: [{ uri: `note://${number}`, name: `note ${number}` }], ...next };
		});
		server.setRequestHandler("prompts/list", ({ params }) => {
			const { number, ...next } = page(params?.cursor);
			return { prompts: [{ name: `prompt_${number}` }], ...next };
		});
		return server;
	}

	it("reads every page for the metadata, and one page for a listing action", async () => {
		const server = await httpServer(createMcpHandler(() => pagedServer(80)).fetch);
		const manager = managerOf(temporaryDirectory(), server.config);
		await manager.connectServer("notes");
		expect(manager.listServers()[0]).toMatchObject({ toolCounts: { live: 80 }, resourceCount: 80, promptCount: 80 });

		const before = server.seen().length;
		const first = JSON.parse((await gateway(manager, { action: "list_resources" })).text) as { nextCursor: string };
		expect(first).toMatchObject({ resources: [{ uri: "note://1" }], nextCursor: "2" });
		const next = await gateway(manager, { action: "list_resources", cursor: first.nextCursor });
		expect(JSON.parse(next.text)).toMatchObject({ resources: [{ uri: "note://2" }], nextCursor: "3" });
		expect(server.seen().slice(before)).toEqual(["POST resources/list", "POST resources/list"]);
	});

	it("says so when a server never ends its tool listing", async () => {
		const server = await httpServer(createMcpHandler(() => pagedServer(Number.POSITIVE_INFINITY)).fetch);
		const manager = managerOf(temporaryDirectory(), server.config);
		await expect(manager.connectServer("notes")).rejects.toThrow(
			"MCP server notes lists its tools on more than 1000 pages",
		);
		expect(manager.listServers()[0]).toMatchObject({
			status: "error",
			lastError: expect.stringContaining("more than 1000 pages"),
		});
	});
});

describe("a call that needs a wider OAuth scope", () => {
	it("names the scope and leaves a sign-in that is under way alone", async () => {
		const notes = createMcpHandler(createNoteServer).fetch;
		const server = await httpServer(async (request) =>
			(await request.clone().text()).includes('"tools/call"')
				? new Response(null, {
						status: 403,
						headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="notes:read"' },
					})
				: notes(request),
		);
		const directory = temporaryDirectory();
		const { servers } = configOf(directory, { ...server.config, auth: { type: "oauth" } });
		const store = McpOAuthStore.fromStorage(new InMemoryAuthStorageBackend());
		store.patchRecord(servers.notes, {
			tokens: { access_token: "access", token_type: "Bearer", issuer: "https://auth.example" },
			state: "state-of-the-open-sign-in",
			codeVerifier: "verifier-of-the-open-sign-in",
		});
		const connection = await new DefaultMcpClientFactory({ cwd: directory, oauthStore: store }).connect(
			servers.notes,
			{},
		);
		cleanups.push(() => connection.close());
		await expect(connection.callTool({ name: "read_note", arguments: { id: "1" } }, {})).rejects.toThrow(
			'required "notes:read"',
		);
		expect(store.getRecord(servers.notes)).toMatchObject({
			state: "state-of-the-open-sign-in",
			codeVerifier: "verifier-of-the-open-sign-in",
		});
	});
});
