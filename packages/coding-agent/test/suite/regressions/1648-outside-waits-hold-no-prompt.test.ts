/**
 * #1648: a query or MCP sign-in intent that waits for something outside Volt
 * (an MCP server, a provider, a code host, a sign-in service, an extension's
 * completions) held back everything its client sent after it, prompts
 * included. Each still starts in its turn, but nothing sent after it waits for
 * its answer.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type HostFrame, type QueryName, type QueryParams, REMOTE_CAPABILITIES } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoopbackClient } from "../../../src/client/protocol-client.ts";
import { InMemoryAuthStorageBackend } from "../../../src/core/auth-storage.ts";
import type { HostedConversation } from "../../../src/core/host/hosted-conversation.ts";
import { DefaultMcpClientFactory } from "../../../src/core/mcp/client-factory.ts";
import {
	createEmptyMcpMergedConfig,
	finalizeMcpConfig,
	mergeMcpConfigFile,
	sourceForMcpConfigPath,
} from "../../../src/core/mcp/config.ts";
import { McpManager } from "../../../src/core/mcp/manager.ts";
import { McpMetadataCache } from "../../../src/core/mcp/metadata-cache.ts";
import { McpOAuthStore } from "../../../src/core/mcp/oauth-store.ts";
import { McpOutputStore } from "../../../src/core/mcp/output-store.ts";
import type { McpClientFactory, McpManagerEvent } from "../../../src/core/mcp/types.ts";
import type { IntentServices } from "../../../src/core/protocol/intents/types.ts";
import { localProfile, type Profile, remoteProfile } from "../../../src/core/protocol/profiles.ts";
import { serveConnection } from "../../../src/core/protocol/server/connection.ts";
import { createLoopbackRpcTransportPair } from "../../../src/core/protocol/transport/loopback-transport.ts";
import { SubscriptionUsageService } from "../../../src/core/subscription-usage.ts";
import { HeldMcpServer } from "../../utilities/held-mcp-server.ts";
import { createHostHarness, type HostHarness, type HostHarnessOptions } from "../host-harness.ts";

const MCP_URL = "https://api.example/mcp";
const ISSUER = "https://auth.example";
const REDIRECT_URL = "http://127.0.0.1:4321/mcp/oauth/callback";
const SIGNED_SERVER = {
	remote: {
		transport: "streamable-http",
		url: MCP_URL,
		auth: { type: "oauth", flow: "device", clientId: "volt", issuer: ISSUER },
	},
};
const DEPLOY = "extension.command.test-extension.deploy";

interface Fixture {
	readonly harness: HostHarness;
	readonly conversation: HostedConversation;
}

describe("a frame that waits for something outside Volt", () => {
	const cleanups: Array<() => Promise<unknown> | unknown> = [];
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	/** A wait the test ends; cleanup ends it too, before what waits is closed. */
	function gate(): { readonly opened: Promise<void>; open(): void } {
		const { promise, resolve } = Promise.withResolvers<void>();
		cleanups.push(() => resolve());
		return { opened: promise, open: () => resolve() };
	}

	async function setup(options: HostHarnessOptions = {}): Promise<Fixture> {
		const harness = await createHostHarness(options);
		cleanups.push(() => harness.cleanup());
		return { harness, conversation: await harness.openStartup() };
	}

	async function connect({ harness, conversation }: Fixture, services?: IntentServices): Promise<LoopbackClient> {
		const pair = createLoopbackRpcTransportPair();
		const connection = serveConnection(pair.server, localProfile, {
			host: harness.host,
			conversation,
			...(services === undefined ? {} : { services: () => services }),
		});
		const client = new LoopbackClient({}, connection.closed);
		cleanups.push(() => client.stop());
		await client.connect(pair.client);
		return client;
	}

	/** A client end that sends any frame, and keeps what the host answers. */
	async function connectRaw({ harness, conversation }: Fixture, profile: Profile = localProfile) {
		const pair = createLoopbackRpcTransportPair();
		const connection = serveConnection(pair.server, profile, { host: harness.host, conversation });
		cleanups.push(() => connection.close());
		const frames: HostFrame[] = [];
		pair.client.onValue?.((value) => {
			frames.push(value as HostFrame);
		});
		const send = (frame: object): void => void pair.client.write(frame);
		send({ type: "hello", protocol: 1, client: { name: "test", version: "1" }, accepts: { hostRequests: [] } });
		await connection.ready;
		return {
			frames,
			send,
			query: (queryId: string, query: string, params?: object) => send({ type: "query", queryId, query, params }),
			answers: (id: string) =>
				frames.filter(
					(frame) =>
						("queryId" in frame && frame.queryId === id) || ("intentId" in frame && frame.intentId === id),
				),
		};
	}

	/** The conversation's MCP servers, reached through `clientFactory`. */
	function useMcpServers(
		{ harness, conversation }: Fixture,
		servers: Record<string, unknown>,
		clientFactory: McpClientFactory,
		settings: Record<string, unknown> = {},
	): McpManager {
		const agentDir = harness.tempDir;
		const merged = createEmptyMcpMergedConfig();
		mergeMcpConfigFile(
			merged,
			{ servers, settings },
			sourceForMcpConfigPath(join(agentDir, "mcp.json"), {
				scope: "user",
				label: "test",
				precedence: 1,
				shared: false,
			}),
		);
		const manager = new McpManager({
			config: finalizeMcpConfig(merged),
			clientFactory,
			metadataCache: new McpMetadataCache({ agentDir }),
			outputStore: new McpOutputStore({ agentDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
			oauthStore: McpOAuthStore.fromStorage(new InMemoryAuthStorageBackend()),
		});
		vi.spyOn(conversation.session, "getMcpManager").mockReturnValue(manager);
		cleanups.push(() => manager.dispose());
		return manager;
	}

	/** Connects to a server that does not answer, not even the connect, until `opened`. */
	function connectAfter(opened: Promise<void>): McpClientFactory["connect"] {
		return async (...request) => {
			await opened;
			return {
				...(await new HeldMcpServer().clientFactory.connect(...request)),
				listResources: async () => ({ resources: [{ uri: "file:///notes", name: "notes" }] }),
			};
		};
	}

	/** Servers that run one call at a time; a read of the resource `slot` holds the first one's until the test releases it. */
	async function holdSlot(fixture: Fixture, servers: string[], connectTimeoutMs?: number): Promise<HeldMcpServer> {
		const held = new HeldMcpServer();
		const manager = useMcpServers(
			fixture,
			Object.fromEntries(
				servers.map((id) => [id, { command: "fake-mcp", maxConcurrentCalls: 1, connectTimeoutMs }]),
			),
			held.clientFactory,
			{ connectTimeoutMs: 3000 },
		);
		cleanups.push(() => held.releaseAll());
		void manager.readResource(servers[0]!, "slot", { surface: "local" });
		await held.expectArrivals(["slot"]);
		return held;
	}

	/** The sign-in service of `SIGNED_SERVER` in place of the network. While held, it answers nothing. */
	function signInService() {
		const asked: string[] = [];
		let held: ReturnType<typeof gate> | undefined;
		vi.stubGlobal("fetch", async (input: string | URL | Request): Promise<Response> => {
			const { pathname } = new URL(input instanceof Request ? input.url : String(input));
			asked.push(pathname);
			await held?.opened;
			if (pathname.includes("oauth-protected-resource")) {
				return Response.json({ resource: MCP_URL, authorization_servers: [ISSUER] });
			}
			if (pathname.includes("oauth-authorization-server")) {
				return Response.json({
					issuer: ISSUER,
					authorization_endpoint: `${ISSUER}/authorize`,
					token_endpoint: `${ISSUER}/token`,
					device_authorization_endpoint: `${ISSUER}/device`,
					response_types_supported: ["code"],
					code_challenge_methods_supported: ["S256"],
					token_endpoint_auth_methods_supported: ["none"],
				});
			}
			if (pathname === "/device") {
				return Response.json({
					device_code: "device-code",
					user_code: "ABCD-EFGH",
					verification_uri: `${ISSUER}/activate`,
					expires_in: 600,
					interval: 5,
				});
			}
			if (pathname === "/token") return Response.json({ access_token: "access", token_type: "Bearer" });
			throw new Error(`Unexpected request: ${pathname}`);
		});
		cleanups.push(() => vi.unstubAllGlobals());
		return {
			asked,
			hold: () => {
				held = gate();
			},
			release: () => held?.open(),
		};
	}

	/** A settings query and a prompt sent after `waiting` are both answered while it still waits. */
	async function expectNothingHeld(client: LoopbackClient, waiting: Promise<unknown>): Promise<void> {
		let answered = false;
		const answer = (): void => {
			answered = true;
		};
		waiting.then(answer, answer);
		await expect(client.query("settings")).resolves.toMatchObject({ autoCompaction: expect.any(Boolean) });
		await client.prompt("sent while it waits");
		expect(answered).toBe(false);
	}

	const inspections: { query: QueryName; params: object; answer: object }[] = [
		{ query: "mcp.tools", params: {}, answer: { tools: [{ name: "wait", inputSchema: { type: "object" } }] } },
		{
			query: "mcp.tool",
			params: { tool: "wait" },
			answer: { tool: { name: "wait", inputSchema: { type: "object" } } },
		},
	];

	it.each<{ query: QueryName; params: object; request?: string; answer: object }>([
		...inspections,
		{ query: "mcp.resources", params: {}, answer: { action: "list_resources", resources: [] } },
		{
			query: "mcp.resource",
			params: { resourceUri: "wanted" },
			request: "wanted",
			answer: { result: { action: "read_resource", content: expect.stringContaining("wanted done") } },
		},
		{ query: "mcp.prompts", params: {}, answer: { action: "list_prompts", prompts: [] } },
		{
			query: "mcp.prompt",
			params: { prompt: "wanted" },
			request: "wanted",
			answer: { result: { action: "get_prompt", content: expect.stringContaining("wanted done") } },
		},
	])("$query at the server's limit holds nothing back, and is answered once the slot frees", async (testCase) => {
		const fixture = await setup();
		const server = await holdSlot(fixture, ["busy", "idle"]);
		const client = await connect(fixture);

		const waiting = client.query(testCase.query, { server: "busy", ...testCase.params } as QueryParams<QueryName>);
		await expectNothingHeld(client, waiting);
		await expect(client.query("mcp.tools", { server: "idle" })).resolves.toMatchObject({ tools: [{ name: "wait" }] });
		await server.expectArrivals(["slot"]);
		expect(server.listings).toEqual(["idle.tools"]);

		server.release("slot");
		if (testCase.request !== undefined) {
			await server.expectArrivals(["slot", testCase.request]);
			server.release(testCase.request);
		}
		await expect(waiting).resolves.toMatchObject(testCase.answer);
		if (testCase.query === "mcp.tools" || testCase.query === "mcp.tool") {
			expect(server.listings).toEqual(["idle.tools", "busy.tools"]);
		}
		expect(server.peak).toBe(1);
	});

	it.each(["mcp.disconnect", "mcp.set_enabled", "reload", "eager reload"])(
		"%s can overtake a waiting read and inspection without letting them reconnect",
		async (intent) => {
			const server = new HeldMcpServer();
			const factory = vi
				.spyOn(DefaultMcpClientFactory.prototype, "connect")
				.mockImplementation(server.clientFactory.connect);
			cleanups.push(() => factory.mockRestore());
			const lazy = { command: "fake-mcp", lifecycle: "lazy", maxConcurrentCalls: 1 };
			cleanups.push(() => vi.unstubAllEnvs());
			const fixture = await setup({
				beforeCreate: (session) => {
					const home = session.getCwd();
					vi.stubEnv("HOME", home);
					vi.stubEnv("USERPROFILE", home);
					writeFileSync(join(home, "mcp.json"), JSON.stringify({ servers: { busy: lazy, idle: lazy } }));
				},
			});
			const client = await connect(fixture);
			const manager = fixture.conversation.session.getMcpManager()!;
			const holder = manager.readResource("busy", "slot", { surface: "local" });
			cleanups.push(async () => {
				server.releaseAll();
				await holder;
			});
			await server.expectArrivals(["slot"]);
			const errors: HostFrame[] = [];
			client.onFrame((frame) => {
				if (frame.type === "query_error") errors.push(frame);
			});
			const waiting = client.query("mcp.resource", { server: "busy", resourceUri: "obsolete" });
			const inspection = client.query("mcp.tools", { server: "busy" });
			const withdrawn = Promise.allSettled([waiting, inspection]);
			await expectNothingHeld(client, waiting);
			await client.waitForIdle();
			await expect(client.query("mcp.resources", { server: "idle" })).resolves.toMatchObject({ server: "idle" });
			await server.expectArrivals(["slot"]);
			expect(server.listings).toEqual(["idle.resources"]);
			if (intent === "reload" || intent === "eager reload") {
				if (intent === "eager reload") {
					const busy = { ...lazy, lifecycle: "eager", connectTimeoutMs: 2000 };
					writeFileSync(
						join(fixture.harness.tempDir, "mcp.json"),
						JSON.stringify({ servers: { busy, idle: lazy } }),
					);
					const startup = vi.spyOn(McpManager.prototype, "startEagerServers");
					cleanups.push(() => startup.mockRestore());
					vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
					cleanups.push(() => vi.useRealTimers());
					const reload = client.intent("reload");
					await vi.waitFor(() => expect(startup).toHaveBeenCalled());
					expect(fixture.conversation.session.getMcpManager()).toBe(manager);
					await vi.advanceTimersByTimeAsync(2000);
					await reload;
				} else await client.intent("reload");
				expect(fixture.conversation.session.getMcpManager()).not.toBe(manager);
			} else if (intent === "mcp.set_enabled") {
				await client.intent(intent, { server: "busy", enabled: false });
				await client.intent(intent, { server: "busy", enabled: true });
			} else await client.intent(intent, { server: "busy" });
			for (const result of await withdrawn) {
				expect(result).toMatchObject({
					status: "rejected",
					reason: { message: expect.stringContaining("cancelled before it ran") },
				});
			}
			expect(errors).toHaveLength(2);
			server.releaseAll();
			await holder;
			await server.expectArrivals(["slot"]);
			expect(server.connections).toEqual(["busy", "idle"]);
			expect(server.listings).toEqual(["idle.resources"]);
			await expect(client.query("mcp.tools", { server: "busy" })).resolves.toMatchObject({
				tools: [{ name: "wait" }],
			});
			expect(server.listings).toEqual(["idle.resources", "busy.tools"]);
			await expect(client.query("mcp.resource", { server: "busy", resourceUri: "fresh" })).resolves.toMatchObject({
				result: { content: expect.stringContaining("fresh done") },
			});
			expect(server.connections).toEqual(["busy", "idle", "busy"]);
			expect(server.arrivals).toEqual(["slot", "fresh"]);
			expect(errors).toHaveLength(2);
		},
	);

	it.each(inspections)(
		"$query of a server that does not answer holds nothing back",
		async ({ query, params, answer }) => {
			const fixture = await setup();
			const answers = gate();
			useMcpServers(fixture, { silent: { command: "fake-mcp" } }, { connect: connectAfter(answers.opened) });
			const client = await connect(fixture);

			const waiting = client.query(query, { server: "silent", ...params } as QueryParams<QueryName>);
			await expectNothingHeld(client, waiting);

			answers.open();
			await expect(waiting).resolves.toMatchObject(answer);
		},
	);

	it("subscription_usage of a provider that does not answer holds nothing back", async () => {
		const answers = gate();
		const usage = vi.spyOn(SubscriptionUsageService.prototype, "fetch").mockImplementation(async () => {
			await answers.opened;
			return { status: "no_subscription" };
		});
		cleanups.push(() => usage.mockRestore());
		const client = await connect(await setup());

		const waiting = client.query("subscription_usage");
		await expectNothingHeld(client, waiting);

		answers.open();
		await expect(waiting).resolves.toEqual({ status: "no_subscription" });
	});

	it.each<{ query: QueryName; operation: string; params: object }>([
		{ query: "pull_requests", operation: "listPullRequests", params: {} },
		{ query: "issues", operation: "listIssues", params: {} },
		{ query: "pr_review", operation: "resolvePrReview", params: { number: "42" } },
	])("$query of a code host that does not answer holds nothing back", async ({ query, operation, params }) => {
		const answers = gate();
		const answer = { workspaceName: "volt" };
		const workspace = {
			name: "volt",
			[operation]: async () => {
				await answers.opened;
				return answer;
			},
		};
		const client = await connect(await setup(), { workspace });

		const waiting = client.query(query, params as QueryParams<QueryName>);
		await expectNothingHeld(client, waiting);

		answers.open();
		await expect(waiting).resolves.toEqual(answer);
	});

	it("intent_completions of an extension that does not answer holds nothing back", async () => {
		const answers = gate();
		const fixture = await setup({
			extension: (volt) => {
				volt.registerCommand("deploy", {
					getArgumentCompletions: async () => {
						await answers.opened;
						return [{ value: "production", label: "production" }];
					},
					handler: async () => {},
				});
			},
		});
		const client = await connect(fixture);

		const waiting = client.query("intent_completions", { intent: DEPLOY, field: "arguments", prefix: "pr" });
		await expectNothingHeld(client, waiting);

		answers.open();
		await expect(waiting).resolves.toMatchObject({ completions: [{ value: "production" }] });
	});

	it("does not hold back the same query for another MCP server", async () => {
		const fixture = await setup();
		const server = await holdSlot(fixture, ["busy", "idle"]);
		const client = await connect(fixture);

		const waiting = client.query("mcp.resources", { server: "busy" });
		const answered = vi.fn();
		void waiting.then(answered, answered);
		await expect(client.query("mcp.resources", { server: "idle" })).resolves.toMatchObject({ server: "idle" });
		await client.intent("mcp.disconnect", { server: "idle" });
		expect(answered).not.toHaveBeenCalled();

		server.release("slot");
		await expect(waiting).resolves.toMatchObject({ server: "busy" });
	});

	describe.each([
		{ intent: "mcp.connect", override: 1500, deadline: 1500 },
		{ intent: "mcp.refresh", override: undefined, deadline: 3000 },
	])("ordered $intent", ({ intent, override, deadline }) => {
		async function queueRefresh() {
			const fixture = await setup();
			const server = await holdSlot(fixture, ["busy"], override);
			const client = await connectRaw(fixture);
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
			cleanups.push(() => vi.useRealTimers());
			const send = (intentId: string) => client.send({ type: intent, intentId, input: { server: "BUSY" } });
			const answers = () => client.frames.filter((frame) => "intentId" in frame || "queryId" in frame);
			send("first");
			client.query("after", "settings");
			await vi.advanceTimersByTimeAsync(deadline - 1);
			expect(answers()).toEqual([]);
			expect(server.connections).toEqual(["busy"]);
			expect(server.listings).toEqual([]);
			return { server, send, answers };
		}

		it("withdraws an expired wait, answers the following query and permits a retry", async () => {
			const { server, send, answers } = await queueRefresh();
			await vi.advanceTimersByTimeAsync(1);
			expect(answers()).toMatchObject([
				{
					type: "rejected",
					intentId: "first",
					reason: { message: `Timed out after ${deadline} ms waiting for a slot on MCP server busy` },
				},
				{ type: "result", queryId: "after" },
			]);
			server.release("slot");
			await vi.advanceTimersByTimeAsync(0);
			expect(server.connections).toEqual(["busy"]);
			expect(server.listings).toEqual([]);
			send("retry");
			await vi.advanceTimersByTimeAsync(0);
			expect(answers()).toHaveLength(3);
			expect(answers().at(-1)).toMatchObject({
				type: "accepted",
				intentId: "retry",
				result: { server: { status: "ready" } },
			});
			expect(server.listings).toEqual(["busy.tools", "busy.resources", "busy.prompts"]);
		});

		it("keeps an admitted listing running past the deadline and answers in order", async () => {
			const { server, answers } = await queueRefresh();
			server.holdNextListing = "listing";
			server.release("slot");
			await vi.advanceTimersByTimeAsync(0);
			expect(server.arrivals).toEqual(["slot", "listing"]);
			await vi.advanceTimersByTimeAsync(deadline);
			expect(answers()).toEqual([]);
			server.release("listing");
			await vi.advanceTimersByTimeAsync(0);
			expect(answers()).toMatchObject([
				{ type: "accepted", intentId: "first", result: { server: { status: "ready" } } },
				{ type: "result", queryId: "after" },
			]);
			expect(server.listings).toEqual(["busy.tools", "busy.resources", "busy.prompts"]);
		});
	});

	it("still starts after an mcp.connect sent before it", async () => {
		const fixture = await setup();
		const connected = gate();
		const connectServer = vi.fn(connectAfter(connected.opened));
		useMcpServers(fixture, { slow: { command: "fake-mcp" } }, { connect: connectServer });
		const client = await connect(fixture);
		const answers: string[] = [];
		client.onFrame((frame) => {
			if (frame.type === "accepted" || frame.type === "result") answers.push(frame.type);
		});

		const connecting = client.intent("mcp.connect", { server: "slow" });
		const listing = client.query("mcp.resources", { server: "slow" });
		connected.open();

		await expect(connecting).resolves.toMatchObject({ result: { server: { status: "ready" } } });
		await expect(listing).resolves.toMatchObject({ resources: [{ uri: "file:///notes" }] });
		expect(answers).toEqual(["accepted", "result"]);
		expect(connectServer).toHaveBeenCalledOnce();
	});

	it("counts toward the 256 pending frames until it is answered", async () => {
		const answers = gate();
		let asked = 0;
		const fixture = await setup({
			extension: (volt) => {
				volt.registerCommand("deploy", {
					getArgumentCompletions: async () => {
						asked++;
						await answers.opened;
						return [];
					},
					handler: async () => {},
				});
			},
		});
		const client = await connectRaw(fixture);
		const complete = (id: string): void =>
			client.query(id, "intent_completions", { intent: DEPLOY, field: "arguments", prefix: "" });

		for (let index = 0; index < 255; index++) complete(`waiting-${index}`);
		client.query("settings", "settings");
		await vi.waitFor(() => expect(client.answers("settings")).toMatchObject([{ type: "result" }]));
		expect(asked).toBe(255);

		complete("waiting-255");
		client.query("one too many", "settings");
		await vi.waitFor(() =>
			expect(client.frames.at(-1)).toEqual({
				type: "fatal",
				code: "invalid_frame",
				message: "More than 256 frames are pending",
			}),
		);
	});

	it("takes its read from the connection's budget as it starts", async () => {
		const fixture = await setup();
		const answers = gate();
		useMcpServers(fixture, { silent: { command: "fake-mcp" } }, { connect: connectAfter(answers.opened) });
		const phone = await connectRaw(
			fixture,
			remoteProfile({
				grant: { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] },
				redaction: { workspacePath: fixture.conversation.cwd },
				bound: fixture.conversation.id,
				limits: { readBurst: 1, readRefillMs: 3_600_000 },
			}),
		);

		phone.query("first", "mcp.tools", { server: "silent" });
		phone.query("second", "mcp.tools", { server: "silent" });
		await vi.waitFor(() =>
			expect(phone.answers("second")).toMatchObject([
				{ type: "query_error", reason: { code: "unavailable", retryAfterMs: expect.any(Number) } },
			]),
		);
		expect(phone.answers("first")).toEqual([]);

		answers.open();
		await vi.waitFor(() => expect(phone.answers("first")).toMatchObject([{ type: "result" }]));
	});

	describe("during an MCP sign-in", () => {
		const noServer: McpClientFactory = { connect: () => Promise.reject(new Error("Not part of this test")) };

		it.each<{ intent: string; prepare?: (client: LoopbackClient) => Promise<object>; answer: object }>([
			{ intent: "mcp.auth_start_device", answer: { flow: "device", status: "pending", userCode: "ABCD-EFGH" } },
			{
				intent: "mcp.auth_start_browser",
				prepare: async () => ({ redirectUrl: REDIRECT_URL }),
				answer: { flow: "browser", status: "pending" },
			},
			{
				intent: "mcp.auth_complete",
				prepare: async (client) => {
					const input = { server: "remote", redirectUrl: REDIRECT_URL };
					const { result } = await client.intent("mcp.auth_start_browser", input);
					if (!result || !("state" in result)) throw new Error("The browser sign-in did not start");
					return { redirectUrl: REDIRECT_URL, code: "code", state: result.state };
				},
				answer: { flow: "browser", status: "authenticated" },
			},
			{
				intent: "mcp.auth_poll",
				prepare: async (client) => {
					vi.useFakeTimers({ toFake: ["Date"] });
					cleanups.push(() => vi.useRealTimers());
					await client.intent("mcp.auth_start_device", { server: "remote" });
					// A poll before the service's interval passed answers without asking it.
					vi.setSystemTime(Date.now() + 6_000);
					return {};
				},
				answer: { flow: "device", status: "authenticated" },
			},
		])("$intent holds nothing back while the service does not answer", async ({ intent, prepare, answer }) => {
			const fixture = await setup();
			useMcpServers(fixture, SIGNED_SERVER, noServer);
			const service = signInService();
			const client = await connect(fixture);
			const input = { server: "remote", ...(await prepare?.(client)) };
			const before = service.asked.length;
			service.hold();

			const waiting = client.intent(intent, input);
			await vi.waitFor(() => expect(service.asked).toHaveLength(before + 1));
			await expectNothingHeld(client, waiting);

			service.release();
			await expect(waiting).resolves.toMatchObject({ result: answer });
		});

		it("a retried intent holds nothing back either, and does not run twice", async () => {
			const fixture = await setup();
			useMcpServers(fixture, SIGNED_SERVER, noServer);
			const service = signInService();
			service.hold();
			const client = await connectRaw(fixture);
			const start = { type: "mcp.auth_start_device", intentId: "sign-in", input: { server: "remote" } };

			client.send(start);
			client.send(start);
			client.query("settings", "settings");
			await vi.waitFor(() => expect(client.answers("settings")).toMatchObject([{ type: "result" }]));
			expect(client.answers("sign-in")).toEqual([]);

			service.release();
			await vi.waitFor(() => expect(client.answers("sign-in")).toHaveLength(2));
			const [first, retried] = client.answers("sign-in");
			expect(first).toMatchObject({ type: "accepted", result: { userCode: "ABCD-EFGH" } });
			expect(retried).toEqual(first);
			expect(service.asked.filter((path) => path === "/device")).toHaveLength(1);
		});

		it.each(["mcp.auth_cancel", "mcp.logout"])("%s ends a device sign-in that still starts", async (ending) => {
			const fixture = await setup();
			const manager = useMcpServers(fixture, SIGNED_SERVER, noServer);
			const events: McpManagerEvent["type"][] = [];
			manager.subscribe((event) => events.push(event.type));
			const service = signInService();
			service.hold();
			const client = await connect(fixture);

			const starting = client.intent("mcp.auth_start_device", { server: "remote" });
			const started = expect(starting).rejects.toThrow("MCP OAuth flow cancelled.");
			await client.intent(ending, { server: "remote" });
			service.release();

			await started;
			expect(events).not.toContain("mcp_auth_request");
			await expect(client.intent("mcp.auth_poll", { server: "remote" })).rejects.toThrow("No pending MCP OAuth");
		});

		it("mcp.auth_poll is answered while a shell command of the client runs", async () => {
			const ended = gate();
			const fixture = await setup({
				extension: (volt) => {
					volt.on("user_bash", async () => {
						await ended.opened;
						return { result: { output: "done", exitCode: 0, cancelled: false, truncated: false } };
					});
				},
			});
			useMcpServers(fixture, SIGNED_SERVER, noServer);
			signInService();
			const client = await connect(fixture);
			await client.intent("mcp.auth_start_device", { server: "remote" });

			const command = client.intent("bash", { command: "long" });
			const answered = vi.fn();
			void command.then(answered, answered);
			await expect(client.intent("mcp.auth_poll", { server: "remote" })).resolves.toMatchObject({
				result: { status: "pending" },
			});
			expect(answered).not.toHaveBeenCalled();

			ended.open();
			await expect(command).resolves.toMatchObject({ result: { output: "done" } });
		});
	});
});
