import {
	type CallToolResult,
	Client,
	type GetPromptResult,
	type ListPromptsResult,
	type ListResourcesResult,
	type ListToolsResult,
	ProtocolError,
	type ReadResourceResult,
	SdkError,
	SdkErrorCode,
	SSEClientTransport,
	StreamableHTTPClientTransport,
	type Transport,
} from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { VERSION } from "../../config.ts";
import { programNotFoundError, windowsLaunch } from "../../utils/child-process.ts";
import { conversationEnvironment } from "../../utils/conversation-environment.ts";
import { resolvePath } from "../../utils/paths.ts";
import { buildMcpAuthorizationHeaders, resolveMcpStringRecordTemplates } from "./auth.ts";
import { hashMcpServerConfig } from "./config.ts";
import { createSafeMcpOAuthFetch } from "./oauth-flow.ts";
import { VoltMcpOAuthProvider } from "./oauth-provider.ts";
import type { McpOAuthStore } from "./oauth-store.ts";
import { mcpSdkLogger } from "./safety.ts";
import {
	MAX_MCP_LIST_PAGES,
	McpCatalogTooLargeError,
	type McpClientConnection,
	type McpClientFactory,
	type McpRequestOptions,
	type McpResolvedServerConfig,
	resolveMcpStdioCwd,
} from "./types.ts";

type McpSdkTransport = Transport & {
	terminateSession?: () => Promise<void>;
};

export interface DefaultMcpClientFactoryOptions {
	cwd: string;
	clientName?: string;
	clientVersion?: string;
	env?: NodeJS.ProcessEnv;
	oauthStore?: McpOAuthStore;
}

/**
 * Starts a server's process once. For its own stdio transport the SDK checks the protocol version on a second copy of
 * the server, started and stopped before the real one on every connect; it checks a subclass in place.
 */
class SingleProcessStdioTransport extends StdioClientTransport {}

/**
 * Volt's metadata cache decides when a server is asked again, so nothing here is answered from the SDK's own cache of
 * list and read results, which 2026-07-28 servers can set lifetimes for.
 */
class SdkMcpClientConnection implements McpClientConnection {
	private server: string;
	private client: Client;
	private transport: McpSdkTransport;

	constructor(server: string, client: Client, transport: McpSdkTransport) {
		this.server = server;
		this.client = client;
		this.transport = transport;
	}

	async listTools(options: McpRequestOptions): Promise<ListToolsResult> {
		try {
			// Stored by the SDK too: `callTool` reads output schemas and `Mcp-Param-*` headers from the listing.
			return await this.client.listTools(undefined, { ...options, cacheMode: "refresh" });
		} catch (error) {
			if (error instanceof SdkError && error.code === SdkErrorCode.ListPaginationExceeded) {
				throw new McpCatalogTooLargeError(this.server, "tools");
			}
			throw error;
		}
	}

	async listResources(
		params: { cursor?: string } | undefined,
		options: McpRequestOptions,
	): Promise<ListResourcesResult> {
		if (!this.client.getServerCapabilities()?.resources) {
			return { resources: [] };
		}
		// `Client.listResources` without a cursor reads every page; callers here ask for one.
		return this.client.request({ method: "resources/list", params }, options);
	}

	async readResource(params: { uri: string }, options: McpRequestOptions): Promise<ReadResourceResult> {
		return this.client.readResource(params, { ...options, cacheMode: "bypass" });
	}

	async listPrompts(params: { cursor?: string } | undefined, options: McpRequestOptions): Promise<ListPromptsResult> {
		if (!this.client.getServerCapabilities()?.prompts) {
			return { prompts: [] };
		}
		// One page, as for resources.
		return this.client.request({ method: "prompts/list", params }, options);
	}

	async getPrompt(
		params: { name: string; arguments?: Record<string, unknown> },
		options: McpRequestOptions,
	): Promise<GetPromptResult> {
		return this.client.getPrompt(
			{ name: params.name, arguments: stringifyPromptArguments(params.arguments) },
			options,
		);
	}

	async callTool(
		params: { name: string; arguments?: Record<string, unknown> },
		options: McpRequestOptions,
	): Promise<CallToolResult> {
		const { onProgress, ...sdkOptions } = options;
		return this.client.callTool(params, {
			...sdkOptions,
			...(onProgress
				? {
						onprogress: (progress: { progress: number; total?: number; message?: string }) =>
							onProgress({
								progress: progress.progress,
								...(progress.total !== undefined ? { total: progress.total } : {}),
								...(progress.message !== undefined ? { message: progress.message } : {}),
							}),
					}
				: {}),
		});
	}

	/** Whether the connection uses the `initialize` handshake of protocol versions before 2026-07-28. */
	get usesInitialize(): boolean {
		return this.client.getProtocolEra() === "legacy";
	}

	getServerVersion(): { name: string; version: string } | undefined {
		return this.client.getServerVersion();
	}

	async close(): Promise<void> {
		try {
			// Does nothing without a session: a 2026-07-28 connection has none.
			await this.transport.terminateSession?.();
		} catch {
			// Some servers reject session termination; close the transport regardless.
		}
		await this.client.close();
	}
}

function stringifyPromptArguments(args: Record<string, unknown> | undefined): Record<string, string> | undefined {
	if (!args) {
		return undefined;
	}
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(args)) {
		result[key] = typeof value === "string" ? value : JSON.stringify(value);
	}
	return result;
}

function buildStdioEnvironment(server: McpResolvedServerConfig, env: NodeJS.ProcessEnv): Record<string, string> {
	const result: Record<string, string> = getDefaultEnvironment();
	for (const key of server.envAllowlist) {
		const value = env[key];
		if (value !== undefined) {
			result[key] = value;
		}
	}
	return { ...result, ...resolveMcpStringRecordTemplates(server.env, env) };
}

function isLoopbackHostname(hostname: string): boolean {
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

function assertSafeAuthenticatedUrl(server: McpResolvedServerConfig, url: URL, headers: Record<string, string>): void {
	if (Object.keys(headers).length === 0 && server.auth?.type !== "oauth") {
		return;
	}
	if (url.protocol === "https:") {
		return;
	}
	if (url.protocol === "http:" && isLoopbackHostname(url.hostname)) {
		return;
	}
	throw new Error(`MCP server ${server.id} uses authenticated HTTP over an insecure URL`);
}

function createRequestInit(server: McpResolvedServerConfig, env: NodeJS.ProcessEnv, url: URL): RequestInit | undefined {
	const headers = buildMcpAuthorizationHeaders(server, env);
	assertSafeAuthenticatedUrl(server, url, headers);
	if (Object.keys(headers).length === 0) {
		return undefined;
	}
	return { headers };
}

type HeaderInput = ConstructorParameters<typeof Headers>[0];

function mergeHeaders(base: HeaderInput | undefined, extra: HeaderInput | undefined): Headers {
	const headers = new Headers(base);
	const extraHeaders = new Headers(extra);
	for (const [key, value] of extraHeaders.entries()) {
		if (!headers.has(key)) {
			headers.set(key, value);
		}
	}
	return headers;
}

function createExactResourceFetch(serverUrl: URL, requestInit: RequestInit | undefined): typeof fetch {
	const expected = serverUrl.toString();
	const oauthFetch = createSafeMcpOAuthFetch();
	return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const requestUrl = input instanceof Request ? input.url : String(input);
		if (requestUrl !== expected || !requestInit?.headers) {
			return oauthFetch(input, init);
		}
		return oauthFetch(input, { ...init, headers: mergeHeaders(init?.headers, requestInit.headers) });
	};
}

export class DefaultMcpClientFactory implements McpClientFactory {
	private cwd: string;
	private clientName: string;
	private clientVersion: string;
	private env: NodeJS.ProcessEnv;
	private oauthStore: McpOAuthStore | undefined;
	/** Config hashes of the stdio servers that needed the `initialize` handshake; a reconnect skips the version check. */
	private initializeOnlyServers = new Set<string>();

	constructor(options: DefaultMcpClientFactoryOptions) {
		this.cwd = resolvePath(options.cwd);
		this.clientName = options.clientName ?? "volt";
		this.clientVersion = options.clientVersion ?? VERSION;
		this.env = options.env ?? conversationEnvironment();
		this.oauthStore = options.oauthStore;
	}

	/**
	 * Asks the server for protocol 2026-07-28 and uses the `initialize` handshake of earlier versions with a server that
	 * does not offer it. Legacy SSE predates 2026-07-28, so it always uses that handshake.
	 */
	async connect(server: McpResolvedServerConfig, options: McpRequestOptions): Promise<McpClientConnection> {
		if (server.transport === "sse") {
			return this.open(server, options, "initialize");
		}
		const configHash = hashMcpServerConfig(server);
		if (this.initializeOnlyServers.has(configHash)) {
			try {
				return await this.open(server, options, "initialize");
			} catch (error) {
				this.initializeOnlyServers.delete(configHash);
				throw error;
			}
		}
		let connection: SdkMcpClientConnection;
		try {
			connection = await this.open(server, options, "negotiate");
		} catch (error) {
			// A server from before 2026-07-28 may exit, answer with a server error, or refuse the handshake after a
			// request it does not know. Connected without that request, it either works or fails for its own reason.
			const mayBeInitializeOnly =
				error instanceof ProtocolError ||
				(error instanceof SdkError && error.code === SdkErrorCode.EraNegotiationFailed);
			if (!mayBeInitializeOnly) {
				throw error;
			}
			connection = await this.open(server, options, "initialize");
		}
		if (server.transport === "stdio" && connection.usesInitialize) {
			this.initializeOnlyServers.add(configHash);
		}
		return connection;
	}

	private async open(
		server: McpResolvedServerConfig,
		options: McpRequestOptions,
		handshake: "negotiate" | "initialize",
	): Promise<SdkMcpClientConnection> {
		const { signal, timeout } = options;
		signal?.throwIfAborted();
		const client = new Client(
			{ name: this.clientName, version: this.clientVersion },
			{
				capabilities: {},
				listMaxPages: MAX_MCP_LIST_PAGES,
				logger: mcpSdkLogger,
				versionNegotiation: {
					mode: "auto",
					// A stdio server that ignores the question is taken for an older one when the time is up. Half the
					// connect timeout leaves a slow start time to answer without spending twice the timeout.
					...(server.transport === "stdio" && timeout !== undefined ? { probe: { timeoutMs: timeout / 2 } } : {}),
				},
			},
		);
		const transport = this.createTransport(server);
		// The SDK's version check does not watch the signal. Closing the transport ends it.
		const close = () => void transport.close().catch(() => undefined);
		signal?.addEventListener("abort", close, { once: true });
		try {
			await client.connect(transport, {
				...options,
				...(handshake === "initialize" ? { prior: { kind: "legacy" } } : {}),
			});
			return new SdkMcpClientConnection(server.id, client, transport);
		} catch (error) {
			await transport.close().catch(() => undefined);
			signal?.throwIfAborted();
			throw error;
		} finally {
			signal?.removeEventListener("abort", close);
		}
	}

	[resolveMcpStdioCwd](server: McpResolvedServerConfig): string {
		return resolvePath(server.cwd ?? this.cwd, this.cwd);
	}

	private createTransport(server: McpResolvedServerConfig): McpSdkTransport {
		if (server.transport === "stdio") {
			if (!server.command) {
				throw new Error(`MCP stdio server ${server.id} is missing command`);
			}
			const cwd = this[resolveMcpStdioCwd](server);
			const env = buildStdioEnvironment(server, this.env);
			// The SDK starts it with cross-spawn, which on Windows would take a file of `cwd` for a bare name.
			const program =
				process.platform === "win32"
					? windowsLaunch(server.command, server.args, { cwd, env })
					: { command: server.command, args: server.args };
			if (!program) throw programNotFoundError(server.command, server.args, "spawn");
			return new SingleProcessStdioTransport({ ...program, cwd, env, stderr: "ignore" });
		}
		if (!server.url) {
			throw new Error(`MCP HTTP server ${server.id} is missing URL`);
		}
		const url = new URL(server.url);
		const requestInit = createRequestInit(server, this.env, url);
		// No redirectUrl: a connection presents the client that browser or device sign-in
		// stored, whichever loopback URL it was registered for, so a token refresh uses the
		// client that was issued the refresh token.
		const authProvider =
			server.auth?.type === "oauth" && this.oauthStore
				? new VoltMcpOAuthProvider({
						server,
						store: this.oauthStore,
						clientName: this.clientName,
						clientVersion: this.clientVersion,
					})
				: undefined;
		const scopedFetch = authProvider ? createExactResourceFetch(url, requestInit) : undefined;
		const transportRequestInit = authProvider ? undefined : requestInit;
		if (server.transport === "sse") {
			return new SSEClientTransport(url, {
				requestInit: transportRequestInit,
				authProvider,
				...(scopedFetch ? { fetch: scopedFetch } : {}),
			});
		}
		return new StreamableHTTPClientTransport(url, {
			requestInit: transportRequestInit,
			authProvider,
			// A connection cannot open a browser, so it reports the missing scope instead of starting a sign-in there,
			// which would replace the state of one the user has open.
			onInsufficientScope: "throw",
			...(scopedFetch ? { fetch: scopedFetch } : {}),
		});
	}
}
