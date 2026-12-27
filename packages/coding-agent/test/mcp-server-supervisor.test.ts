import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createEmptyMcpMergedConfig,
	finalizeMcpConfig,
	mergeMcpConfigFile,
	sourceForMcpConfigPath,
} from "../src/core/mcp/config.ts";
import { McpMetadataCache } from "../src/core/mcp/metadata-cache.ts";
import { McpServerSupervisor } from "../src/core/mcp/server-supervisor.ts";
import type {
	McpClientConnection,
	McpClientFactory,
	McpLifecycle,
	McpMetadataCategory,
	McpRequestOptions,
	McpServerMetadata,
} from "../src/core/mcp/types.ts";
import { HeldMcpServer } from "./utilities/held-mcp-server.ts";

function createFixture(lifecycle: McpLifecycle = "lazy") {
	vi.useFakeTimers();
	const directory = mkdtempSync(join(tmpdir(), "volt-mcp-idle-"));
	const merged = createEmptyMcpMergedConfig();
	mergeMcpConfigFile(
		merged,
		{
			settings: { metadataTimeoutMs: 20_000 },
			servers: { fake: { command: "unused", lifecycle, idleTimeoutMs: 1_000, callTimeoutMs: 60_000 } },
		},
		sourceForMcpConfigPath(join(directory, "mcp.json"), {
			scope: "user",
			label: "test",
			precedence: 1,
			shared: false,
		}),
	);
	const config = finalizeMcpConfig(merged);
	const started = Promise.withResolvers<McpRequestOptions>();
	const pending = Promise.withResolvers<void>();
	const wait = async (options: McpRequestOptions) => {
		started.resolve(options);
		await pending.promise;
	};
	const close = vi.fn<McpClientConnection["close"]>(async () => undefined);
	const connection: McpClientConnection = {
		getServerVersion: () => ({ name: "fake", version: "1" }),
		listTools: async (options) => {
			await wait(options);
			return { tools: [] };
		},
		listResources: async (_params, options) => {
			await wait(options);
			return { resources: [] };
		},
		readResource: async (_params, options) => {
			await wait(options);
			return { contents: [] };
		},
		listPrompts: async (_params, options) => {
			await wait(options);
			return { prompts: [] };
		},
		getPrompt: async (_params, options) => {
			await wait(options);
			return { messages: [] };
		},
		callTool: async (_params, options) => {
			await wait(options);
			return { content: [] };
		},
		close,
	};
	const connect = vi.fn<McpClientFactory["connect"]>(async () => connection);
	const supervisor = new McpServerSupervisor({
		server: config.servers.fake,
		settings: config.settings,
		clientFactory: { connect },
		metadataCache: new McpMetadataCache({ agentDir: directory }),
	});
	return { directory, supervisor, connection, connect, close, started, pending, wait };
}

const fixtures: ReturnType<typeof createFixture>[] = [];
afterEach(async () => {
	for (const fixture of fixtures.splice(0)) {
		fixture.pending.resolve();
		await fixture.supervisor.disconnect();
		rmSync(fixture.directory, { recursive: true, force: true });
	}
	vi.useRealTimers();
});

const operations: Array<{
	name: string;
	timeout: number;
	run: (supervisor: McpServerSupervisor) => Promise<unknown>;
}> = [
	{ name: "tool call", timeout: 60_000, run: (supervisor) => supervisor.callTool("read_note", {}) },
	{ name: "resource read", timeout: 60_000, run: (supervisor) => supervisor.readResource("file:///note") },
	{ name: "prompt read", timeout: 60_000, run: (supervisor) => supervisor.getPrompt("note", undefined) },
	{ name: "resource listing", timeout: 20_000, run: (supervisor) => supervisor.listResources(undefined) },
	{ name: "prompt listing", timeout: 20_000, run: (supervisor) => supervisor.listPrompts(undefined) },
	{ name: "metadata refresh", timeout: 20_000, run: (supervisor) => supervisor.refreshMetadata() },
];

describe("MCP idle disconnects", () => {
	it.each(operations)("waits for an active $name before starting the idle window", async ({ run, timeout }) => {
		const fixture = createFixture();
		fixtures.push(fixture);
		const request = run(fixture.supervisor);
		const options = await fixture.started.promise;
		expect(options).toMatchObject({ timeout, resetTimeoutOnProgress: true });

		await vi.advanceTimersByTimeAsync(2_000);
		expect(fixture.close).not.toHaveBeenCalled();
		expect(fixture.supervisor.isConnected).toBe(true);

		fixture.pending.resolve();
		await request;
		await vi.advanceTimersByTimeAsync(999);
		expect(fixture.close).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(fixture.close).toHaveBeenCalledTimes(1);
		expect(fixture.supervisor.isConnected).toBe(false);
	});

	it("keeps overlapping requests alive when one finishes and another sends progress", async () => {
		const fixture = createFixture();
		fixtures.push(fixture);
		const progress = vi.fn();
		const request = fixture.supervisor.callTool("read_note", {}, undefined, progress);
		const options = await fixture.started.promise;
		fixture.connection.listResources = async () => ({ resources: [] });
		await fixture.supervisor.listResources(undefined);
		options.onProgress?.({ progress: 1, total: 2 });
		expect(progress).toHaveBeenCalledWith({ progress: 1, total: 2 });

		await vi.advanceTimersByTimeAsync(2_000);
		expect(fixture.close).not.toHaveBeenCalled();
		fixture.pending.resolve();
		await request;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(fixture.close).toHaveBeenCalledTimes(1);
	});

	it.each(["failed", "aborted"] as const)("restarts the idle window after a request is %s", async (outcome) => {
		const fixture = createFixture();
		fixtures.push(fixture);
		const controller = new AbortController();
		const request = fixture.supervisor.callTool("read_note", {}, controller.signal);
		const options = await fixture.started.promise;
		expect(options.signal).toBe(controller.signal);
		await vi.advanceTimersByTimeAsync(500);
		const rejected = expect(request).rejects.toThrow(outcome);
		const error = new Error(outcome);
		if (outcome === "aborted") {
			error.name = "AbortError";
			controller.abort(error);
		}
		fixture.pending.reject(error);
		await rejected;

		await vi.advanceTimersByTimeAsync(999);
		expect(fixture.close).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(fixture.close).toHaveBeenCalledTimes(1);
	});

	it("still allows explicit disconnect during an active request", async () => {
		const fixture = createFixture();
		fixtures.push(fixture);
		const request = fixture.supervisor.callTool("read_note", {});
		await fixture.started.promise;
		await fixture.supervisor.disconnect();
		expect(fixture.close).toHaveBeenCalledTimes(1);
		fixture.pending.resolve();
		await request;
		expect(vi.getTimerCount()).toBe(0);
		expect(fixture.supervisor.isConnected).toBe(false);
	});

	it("does not schedule idle disconnects for keep-alive servers", async () => {
		const fixture = createFixture("keep-alive");
		fixtures.push(fixture);
		const request = fixture.supervisor.callTool("read_note", {});
		await fixture.started.promise;
		fixture.pending.resolve();
		await request;
		expect(vi.getTimerCount()).toBe(0);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(fixture.close).not.toHaveBeenCalled();
	});
});

describe("MCP disconnects while a request waits", () => {
	it.each(["fails", "answers late"] as const)(
		"keeps the newer connection when the connect it replaced %s",
		async (outcome) => {
			const fixture = createFixture();
			fixtures.push(fixture);
			const { supervisor } = fixture;
			const first = Promise.withResolvers<McpClientConnection>();
			const firstClose = vi.fn<McpClientConnection["close"]>(async () => undefined);
			fixture.connect.mockReturnValueOnce(first.promise);
			const overtaken = supervisor.connect();
			await supervisor.disconnect();
			await supervisor.connect();
			expect(supervisor.status).toBe("connected");
			const stateChanged = vi.fn();
			supervisor.setStateChangedListener(stateChanged);

			const rejected = expect(overtaken).rejects.toThrow(
				outcome === "fails" ? "connect failed" : "MCP connection cancelled: fake",
			);
			if (outcome === "fails") first.reject(new Error("connect failed"));
			else first.resolve({ ...fixture.connection, close: firstClose });
			await rejected;

			expect(firstClose).toHaveBeenCalledTimes(outcome === "fails" ? 0 : 1);
			expect(supervisor.status).toBe("connected");
			expect(stateChanged).not.toHaveBeenCalled();
			expect(supervisor.lastError).toBeUndefined();
			expect(supervisor.isConnected).toBe(true);
			expect(fixture.close).not.toHaveBeenCalled();
			await supervisor.disconnect();
			expect(fixture.close).toHaveBeenCalledTimes(1);
			expect(fixture.connect).toHaveBeenCalledTimes(2);
		},
	);

	it("reports no error for a tool listing that a disconnect ended", async () => {
		const fixture = createFixture();
		fixtures.push(fixture);
		fixture.close.mockImplementation(async () => fixture.pending.reject(new Error("Connection closed")));
		const rejected = expect(fixture.supervisor.refreshMetadata()).rejects.toThrow("Connection closed");
		await fixture.started.promise;
		await fixture.supervisor.disconnect();
		await rejected;
		expect(fixture.supervisor.status).toBe("disconnected");
		expect(fixture.supervisor.lastError).toBeUndefined();
	});

	it("reports the error of a tool listing that failed by itself", async () => {
		const fixture = createFixture();
		fixtures.push(fixture);
		const rejected = expect(fixture.supervisor.refreshMetadata()).rejects.toThrow("listing failed");
		await fixture.started.promise;
		fixture.pending.reject(new Error("listing failed"));
		await rejected;
		expect(fixture.supervisor.status).toBe("error");
		expect(fixture.supervisor.lastError).toBe("listing failed");
	});
});

function createDiscoveryFixture() {
	const fixture = createFixture();
	fixtures.push(fixture);
	const { connection, supervisor, wait } = fixture;
	const listings: McpMetadataCategory[] = [];
	// Replace the replies on the same connection object without changing an already pending reply.
	function serve(names: string[], held?: McpMetadataCategory) {
		connection.listTools = async (options) => {
			listings.push("tools");
			if (held === "tools") await wait(options);
			return { tools: names.map((name) => ({ name, inputSchema: { type: "object" as const } })) };
		};
		connection.listResources = async (_params, options) => {
			listings.push("resources");
			if (held === "resources") await wait(options);
			return { resources: names.map((name) => ({ name, uri: `fake://${name}` })) };
		};
		connection.listPrompts = async (_params, options) => {
			listings.push("prompts");
			if (held === "prompts") await wait(options);
			return { prompts: names.map((name) => ({ name })) };
		};
	}
	function expectCatalog(expected: McpServerMetadata | undefined) {
		expect(supervisor.cachedMetadata).toEqual(expected);
		expect(new McpMetadataCache({ agentDir: fixture.directory }).get("fake")).toEqual(expected);
	}
	async function expectSuperseded(
		refresh: Promise<McpServerMetadata>,
		outcome: string,
		expected: McpServerMetadata | undefined,
	) {
		const summary = supervisor.getSummary();
		const changed = vi.fn();
		supervisor.setStateChangedListener(changed);
		listings.length = 0;
		if (outcome === "fails") fixture.pending.reject(new Error("Connection closed"));
		else fixture.pending.resolve();
		await expect(refresh).rejects.toThrow();
		expect(listings).toEqual([]);
		expect(changed).not.toHaveBeenCalled();
		expect(supervisor.lastError).toBeUndefined();
		expect(supervisor.getSummary()).toEqual(summary);
		expectCatalog(expected);
	}
	return { ...fixture, listings, serve, expectCatalog, expectSuperseded };
}

describe("MCP metadata refresh validity", () => {
	for (const category of ["resources", "prompts"] as const) {
		for (const outcome of ["fails", "answers late"]) {
			it.each([
				{ action: "disconnect", seeded: true },
				{ action: "disconnect", seeded: false },
				{ action: "disable", seeded: true },
				{ action: "disable", seeded: false },
			])(
				`preserves the catalog after $action when the ${category} listing ${outcome} (seeded: $seeded)`,
				async ({ action, seeded }) => {
					const { supervisor, serve, started, expectSuperseded } = createDiscoveryFixture();
					serve(["seed"]);
					const before = seeded ? await supervisor.refreshMetadata() : undefined;
					const { toolCounts, resourceCount, promptCount } = supervisor.getSummary();
					vi.advanceTimersByTime(100);
					serve(["old", "extra"], category);
					const refresh = supervisor.refreshMetadata();
					await started.promise;
					if (action === "disconnect") await supervisor.disconnect();
					else await supervisor.setEnabled(false);
					const after = supervisor.getSummary();
					expect(after.status).toBe(action === "disconnect" ? "disconnected" : "disabled");
					if (action === "disable") {
						expect(after.toolCounts).toEqual({ cached: 0, enabled: 0 });
						expect(after).not.toHaveProperty("resourceCount");
						expect(after).not.toHaveProperty("promptCount");
						expect(supervisor.findCachedTool("seed")).toBeUndefined();
					}
					await expectSuperseded(refresh, outcome, before);
					if (action === "disable") await supervisor.setEnabled(true);
					const visible = supervisor.getSummary();
					expect(visible.toolCounts).toEqual(toolCounts);
					expect(visible.resourceCount).toBe(resourceCount);
					expect(visible.promptCount).toBe(promptCount);
					expect(supervisor.findCachedTool("seed")).toEqual(before?.tools[0]);
				},
			);

			it(`preserves the disposed manager's state when the ${category} listing ${outcome}`, async () => {
				const directory = mkdtempSync(join(tmpdir(), "volt-mcp-dispose-"));
				const server = new HeldMcpServer();
				try {
					const manager = await server.connectManager(directory);
					const before = new McpMetadataCache({ agentDir: directory }).get("fake");
					server.readOnlyHint = true;
					const listing = server.holdNextListingPage(category);
					const refresh = manager.connectServer("fake");
					await listing.started;
					await manager.dispose();
					const after = manager.getServer("fake");
					expect(after.status).toBe("disconnected");
					const changed = vi.fn();
					manager.subscribe(changed);
					server.listings.length = 0;
					if (outcome === "fails") listing.reject(new Error("Connection closed"));
					else listing.resolve({ nextCursor: "more" });
					await expect(refresh).rejects.toThrow();
					expect(server.listings).toEqual([]);
					expect(changed).not.toHaveBeenCalled();
					expect(manager.getServer("fake")).toEqual(after);
					expect(manager.getDirectToolCandidates()[0].metadataHash).toBe(before?.metadataHash);
					expect(new McpMetadataCache({ agentDir: directory }).get("fake")).toEqual(before);
				} finally {
					server.releaseAll();
					rmSync(directory, { recursive: true, force: true });
				}
			});
		}

		it.each([false, true])(`handles a genuine ${category} failure (strict: %s)`, async (strict) => {
			const { supervisor, serve, started, pending, expectCatalog } = createDiscoveryFixture();
			serve(["current"], category);
			const refresh = supervisor.refreshMetadata(undefined, { strict });
			await started.promise;
			pending.reject(new Error("listing failed"));
			if (strict) {
				await expect(refresh).rejects.toThrow("listing failed");
				expect(supervisor.lastError).toBe("listing failed");
				expect(supervisor.status).toBe("error");
				expectCatalog(undefined);
			} else {
				const metadata = await refresh;
				expect(metadata).toMatchObject({
					tools: [{ name: "current" }],
					resources: category === "resources" ? [] : [{ name: "current" }],
					prompts: category === "prompts" ? [] : [{ name: "current" }],
				});
				expect(supervisor.lastError).toBeUndefined();
				expect(supervisor.status).toBe("ready");
				expectCatalog(metadata);
			}
		});
	}

	for (const outcome of ["fails", "answers late"]) {
		it.each([
			{ category: "resources", options: {} },
			{ category: "prompts", options: {} },
			{ category: "tools", options: { strict: true, resources: false, prompts: false } },
			{ category: "resources", options: { strict: true, tools: false, prompts: false } },
		] as const)(
			`keeps a newer connection's catalog when the $category listing ${outcome} ($options)`,
			async ({ category, options }) => {
				const { supervisor, serve, started, expectSuperseded } = createDiscoveryFixture();
				serve(["old", "extra"], category);
				const refresh = supervisor.refreshMetadata(undefined, options);
				await started.promise;
				await supervisor.setEnabled(false);
				await supervisor.setEnabled(true);
				serve(["fresh"]);
				const fresh = await supervisor.refreshMetadata();
				const after = supervisor.getSummary();
				expect(after).toMatchObject({
					status: "ready",
					toolCounts: { live: 1, cached: 1 },
					resourceCount: 1,
					promptCount: 1,
				});
				vi.advanceTimersByTime(100);
				await expectSuperseded(refresh, outcome, fresh);
			},
		);
	}

	it("does not start discovery if a reconnect reuses the connection during handoff", async () => {
		const { supervisor, serve, listings, expectCatalog } = createDiscoveryFixture();
		serve(["old"]);
		const connected = Promise.withResolvers<void>();
		const states: string[] = [];
		supervisor.setStateChangedListener(({ status }) => {
			states.push(status);
			if (status === "connected") connected.resolve();
		});
		const refresh = supervisor.refreshMetadata();
		await connected.promise;
		await supervisor.disconnect();
		await supervisor.connect();
		await expect(refresh).rejects.toThrow();
		expect(states).toEqual(["connecting", "connected", "disconnecting", "disconnected", "connecting", "connected"]);
		expect(listings).toEqual([]);
		expectCatalog(undefined);
	});

	it("rejects cancellation before the queued commit even with an older generation still listing", async () => {
		const { supervisor, connection, serve, started, expectSuperseded } = createDiscoveryFixture();
		serve(["old"], "resources");
		const obsolete = supervisor.refreshMetadata();
		await started.promise;
		await supervisor.disconnect();

		const controller = new AbortController();
		serve(["current"]);
		connection.getServerVersion = () => {
			void Promise.resolve().then(() => controller.abort());
			return { name: "fake", version: "1" };
		};
		await expect(supervisor.refreshMetadata(controller.signal)).rejects.toThrow();
		expect(supervisor.getSummary().toolCounts).toEqual({ cached: 0, enabled: 0 });
		expect(supervisor.status).toBe("connected");
		expect(supervisor.lastError).toBeUndefined();
		await expectSuperseded(obsolete, "answers late", undefined);
	});

	it("keeps discovering when one of two active refreshes cancels", async () => {
		const { supervisor, connect, expectCatalog } = createDiscoveryFixture();
		const server = new HeldMcpServer();
		connect.mockImplementation(server.clientFactory.connect);
		await supervisor.connect();
		const states: string[] = [];
		supervisor.setStateChangedListener(({ status }) => states.push(status));
		const controller = new AbortController();
		const first = server.holdNextListingPage("resources");
		const cancelled = supervisor.refreshMetadata(controller.signal);
		await first.started;
		const second = server.holdNextListingPage("resources");
		const remaining = supervisor.refreshMetadata();
		await second.started;

		controller.abort();
		first.resolve({});
		await expect(cancelled).rejects.toThrow();
		expect(states).toEqual(["discovering"]);
		expect(supervisor.status).toBe("discovering");
		expect(supervisor.getSummary().toolCounts).toEqual({ cached: 0, enabled: 0 });
		expectCatalog(undefined);

		server.releaseAll();
		const metadata = await remaining;
		expect(states).toEqual(["discovering", "ready"]);
		expect(supervisor.getSummary().toolCounts).toEqual({ cached: 1, enabled: 1, live: 1 });
		expectCatalog(metadata);
	});

	it("does not undo a concurrent refresh when an older caller cancels", async () => {
		const { supervisor, serve, started, expectSuperseded } = createDiscoveryFixture();
		const controller = new AbortController();
		serve(["old", "extra"], "resources");
		const refresh = supervisor.refreshMetadata(controller.signal);
		await started.promise;
		serve(["current"]);
		const current = await supervisor.refreshMetadata();
		expect(supervisor.status).toBe("ready");
		controller.abort();
		await expectSuperseded(refresh, "answers late", current);
	});
});
