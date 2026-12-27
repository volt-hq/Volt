import type {
	CallToolResult,
	GetPromptResult,
	ListPromptsResult,
	ListResourcesResult,
	Prompt,
	ReadResourceResult,
	Resource,
	Tool as SdkTool,
} from "@modelcontextprotocol/client";
import { conversationEnvironment } from "../../utils/conversation-environment.ts";
import { omitUndefined } from "../../utils/json.ts";
import { getMcpServerAuthState } from "./auth.ts";
import {
	getServerTimeoutMs,
	hashMcpServerConfig,
	mcpLifecycleToDto,
	mcpTransportToDto,
	serverMatchesToolFilters,
} from "./config.ts";
import { type McpMetadataCache, metadataForCategory } from "./metadata-cache.ts";
import type { McpOAuthStore } from "./oauth-store.ts";
import { redactMcpText } from "./safety.ts";
import {
	MAX_MCP_LIST_PAGES,
	type McpAuthState,
	type McpCallProgress,
	McpCatalogTooLargeError,
	type McpClientConnection,
	type McpClientFactory,
	type McpMetadataCategory,
	type McpRecentCallSummary,
	type McpRequestOptions,
	type McpResolvedServerConfig,
	type McpServerMetadata,
	type McpServerStatus,
	type McpServerSummary,
	type McpSettings,
	resolveMcpStdioCwd,
} from "./types.ts";

const MAX_RECENT_CALLS = 25;

export interface McpServerSupervisorOptions {
	server: McpResolvedServerConfig;
	settings: McpSettings;
	clientFactory: McpClientFactory;
	metadataCache: McpMetadataCache;
	oauthStore?: McpOAuthStore;
	/** Fired whenever status or auth state actually changes value. */
	onStateChanged?: (supervisor: McpServerSupervisor) => void;
}

export interface McpMetadataRefreshOptions {
	tools?: boolean;
	resources?: boolean;
	prompts?: boolean;
	strict?: boolean;
}

/** A server that cannot connect until it is authenticated. */
export class McpServerAuthRequiredError extends Error {
	readonly server: string;
	/** Whether the server signs in through OAuth, rather than with credentials read from the environment. */
	readonly oauth: boolean;

	constructor(server: string, oauth: boolean) {
		super(`MCP server needs authentication: ${server}`);
		this.name = "McpServerAuthRequiredError";
		this.server = server;
		this.oauth = oauth;
	}
}

function connectionCancelled(server: string): Error {
	const error = new Error(`MCP connection cancelled: ${server}`);
	error.name = "AbortError";
	return error;
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && (error.name === "AbortError" || /aborted/i.test(error.message));
}

function messageFromError(error: unknown): string {
	return redactMcpText(error instanceof Error ? error.message : String(error));
}

function requestOptions(signal: AbortSignal | undefined, timeout: number): McpRequestOptions {
	return { signal, timeout, resetTimeoutOnProgress: true };
}

function uniqueByName<T extends { name: string }>(items: T[]): T[] {
	const seen = new Set<string>();
	const result: T[] = [];
	for (const item of items) {
		if (seen.has(item.name)) {
			continue;
		}
		seen.add(item.name);
		result.push(item);
	}
	return result;
}

export class McpServerSupervisor {
	private readonly environment = conversationEnvironment();
	readonly server: McpResolvedServerConfig;
	private settings: McpSettings;
	private clientFactory: McpClientFactory;
	private metadataCache: McpMetadataCache;
	private oauthStore: McpOAuthStore | undefined;
	private connection: McpClientConnection | undefined;
	private statusValue: McpServerStatus;
	private authStateValue: McpAuthState;
	private lastErrorValue: string | undefined;
	private lastConnectedAtValue: string | undefined;
	private liveToolCountValue: number | undefined;
	private idleTimer: NodeJS.Timeout | undefined;
	private activeRequests = 0;
	private connecting: Promise<McpClientConnection> | undefined;
	private metadataCommitQueue: Promise<void> = Promise.resolve();
	private connectGeneration = 0;
	private activeDiscoveries = 0;
	private recentCallsValue: McpRecentCallSummary[] = [];
	private onStateChanged: ((supervisor: McpServerSupervisor) => void) | undefined;

	constructor(options: McpServerSupervisorOptions) {
		this.server = options.server;
		this.settings = options.settings;
		this.clientFactory = options.clientFactory;
		this.metadataCache = options.metadataCache;
		this.oauthStore = options.oauthStore;
		this.onStateChanged = options.onStateChanged;
		this.authStateValue = getMcpServerAuthState(this.server, this.environment, this.oauthStore);
		this.statusValue = this.server.enabled ? "cold" : "disabled";
	}

	setStateChangedListener(listener: ((supervisor: McpServerSupervisor) => void) | undefined): void {
		this.onStateChanged = listener;
	}

	private setState(next: { status?: McpServerStatus; authState?: McpAuthState }): void {
		let changed = false;
		if (next.status !== undefined && next.status !== this.statusValue) {
			this.statusValue = next.status;
			changed = true;
		}
		if (next.authState !== undefined && next.authState !== this.authStateValue) {
			this.authStateValue = next.authState;
			changed = true;
		}
		if (changed) {
			this.onStateChanged?.(this);
		}
	}

	get status(): McpServerStatus {
		return this.statusValue;
	}

	get authState(): McpAuthState {
		return this.authStateValue;
	}

	get lastError(): string | undefined {
		return this.lastErrorValue;
	}

	get recentCalls(): McpRecentCallSummary[] {
		return [...this.recentCallsValue];
	}

	/** A user-level stdio definition can launch different programs in different projects. */
	get configHash(): string | undefined {
		if (this.server.transport !== "stdio" || !this.clientFactory[resolveMcpStdioCwd]) {
			return hashMcpServerConfig(this.server);
		}
		let cwd: string;
		try {
			cwd = this.clientFactory[resolveMcpStdioCwd](this.server);
		} catch {
			// An invalid path cannot identify cached metadata. Connecting will report the error.
			return undefined;
		}
		return hashMcpServerConfig({ ...this.server, cwd });
	}

	get cachedMetadata(): McpServerMetadata | undefined {
		return this.metadataCache.get(this.server.id);
	}

	get isConnected(): boolean {
		return this.connection !== undefined;
	}

	refreshAuthState(): McpAuthState {
		const authState = getMcpServerAuthState(this.server, this.environment, this.oauthStore);
		let status = this.statusValue;
		if (authState === "required" && this.server.enabled) {
			status = "needs_auth";
		} else if (this.statusValue === "needs_auth" && this.server.enabled) {
			status = "cold";
		}
		this.setState({ status, authState });
		return this.authStateValue;
	}

	async connect(signal?: AbortSignal): Promise<McpClientConnection> {
		if (!this.server.enabled) {
			throw new Error(`MCP server is disabled: ${this.server.id}`);
		}
		if (this.connection) {
			this.resetIdleTimer();
			return this.connection;
		}
		if (this.connecting) {
			return this.connecting;
		}
		const preConnectAuthState = getMcpServerAuthState(this.server, this.environment, this.oauthStore);
		if (preConnectAuthState === "required") {
			this.setState({ status: "needs_auth", authState: preConnectAuthState });
			throw new McpServerAuthRequiredError(this.server.id, this.server.auth?.type === "oauth");
		}
		this.setState({ status: "connecting", authState: preConnectAuthState });
		this.lastErrorValue = undefined;
		const timeout = getServerTimeoutMs(this.server, this.settings, "connect");
		const generation = ++this.connectGeneration;
		this.connecting = this.clientFactory
			.connect(this.server, requestOptions(signal, timeout))
			.then(async (connection) => {
				if (generation !== this.connectGeneration) {
					await connection.close().catch(() => undefined);
					throw connectionCancelled(this.server.id);
				}
				this.connection = connection;
				this.connecting = undefined;
				this.lastConnectedAtValue = new Date().toISOString();
				this.setState({
					status: "connected",
					authState: this.authStateValue === "none" ? "none" : "authenticated",
				});
				this.resetIdleTimer();
				return connection;
			})
			.catch((error) => {
				// A disconnect overtook this connect and set the state: what is here now may be a newer connection's.
				if (generation !== this.connectGeneration) throw error;
				this.connecting = undefined;
				this.connection = undefined;
				if (isAbortError(error)) {
					this.setState({ status: this.server.enabled ? "disconnected" : "disabled" });
					throw error;
				}
				this.lastErrorValue = messageFromError(error);
				this.setState({ status: this.authStateValue === "required" ? "needs_auth" : "error" });
				throw error;
			});
		return this.connecting;
	}

	async setEnabled(enabled: boolean): Promise<void> {
		if (this.server.enabled === enabled) {
			return;
		}
		this.server.enabled = enabled;
		if (!enabled) {
			await this.disconnect();
			this.setState({ status: "disabled" });
			return;
		}
		this.lastErrorValue = undefined;
		this.setState({
			status: "cold",
			authState: getMcpServerAuthState(this.server, this.environment, this.oauthStore),
		});
	}

	async disconnect(): Promise<void> {
		this.clearIdleTimer();
		this.connectGeneration++;
		this.activeDiscoveries = 0;
		this.connecting = undefined;
		if (!this.connection) {
			this.setState({ status: this.server.enabled ? "disconnected" : "disabled" });
			return;
		}
		const connection = this.connection;
		this.connection = undefined;
		this.setState({ status: "disconnecting" });
		try {
			await connection.close();
			this.setState({ status: this.server.enabled ? "disconnected" : "disabled" });
		} catch (error) {
			this.lastErrorValue = messageFromError(error);
			this.setState({ status: "error" });
		}
	}

	async refreshMetadata(signal?: AbortSignal, options: McpMetadataRefreshOptions = {}): Promise<McpServerMetadata> {
		const refreshTools = options.tools ?? true;
		const refreshResources = options.resources ?? true;
		const refreshPrompts = options.prompts ?? true;
		const refreshedCategories: McpMetadataCategory[] = [];
		if (refreshTools) refreshedCategories.push("tools");
		if (refreshResources) refreshedCategories.push("resources");
		if (refreshPrompts) refreshedCategories.push("prompts");
		if (refreshedCategories.length === 0) {
			throw new Error(`MCP metadata refresh requires at least one category: ${this.server.id}`);
		}
		return this.withConnection(signal, async (connection, generation) => {
			const ownsConnection = () => connection === this.connection && generation === this.connectGeneration;
			const checkCurrent = () => {
				if (!ownsConnection()) throw connectionCancelled(this.server.id);
				signal?.throwIfAborted();
			};
			const listingOptions = () => {
				checkCurrent();
				return this.metadataRequestOptions(signal);
			};
			const optionalListingFailed = (error: unknown): never[] => {
				if (options.strict) throw error;
				checkCurrent();
				return [];
			};

			checkCurrent();
			this.activeDiscoveries++;
			try {
				this.setState({ status: "discovering" });
				const tools = refreshTools ? (await connection.listTools(listingOptions())).tools : undefined;
				const resources = refreshResources
					? await this.listAllResources(connection, listingOptions).catch(optionalListingFailed)
					: undefined;
				const prompts = refreshPrompts
					? await this.listAllPrompts(connection, listingOptions).catch(optionalListingFailed)
					: undefined;
				checkCurrent();
				const serverVersion = connection.getServerVersion();
				const metadata = await this.commitMetadata(() => {
					// The refresh may have been overtaken while waiting to commit. Publish the cache and live state together.
					checkCurrent();
					const updated = this.metadataCache.set(
						this.server.id,
						{
							server: this.server.id,
							...(serverVersion ? { serverVersion: `${serverVersion.name}@${serverVersion.version}` } : {}),
							configHash: this.configHash,
							tools: uniqueByName(tools ?? []).filter((tool) =>
								serverMatchesToolFilters(this.server, tool.name),
							),
							resources: resources ?? [],
							prompts: prompts ?? [],
						},
						refreshedCategories,
					);
					checkCurrent();
					if (refreshTools) this.liveToolCountValue = updated.tools.length;
					this.setState({ status: "ready" });
					return updated;
				});
				checkCurrent();
				return metadata;
			} catch (error) {
				if (ownsConnection() && !signal?.aborted) {
					this.lastErrorValue = messageFromError(error);
					this.setState({ status: isAbortError(error) ? "disconnected" : "error" });
				}
				throw error;
			} finally {
				if (ownsConnection()) {
					this.activeDiscoveries--;
					// Cancellation must not hide a concurrent discovery or undo its result.
					if (signal?.aborted && this.activeDiscoveries === 0 && this.statusValue === "discovering") {
						this.setState({ status: "connected" });
					}
				}
			}
		});
	}

	async listResources(cursor: string | undefined, signal?: AbortSignal): Promise<ListResourcesResult> {
		return this.withConnection(signal, (connection) =>
			connection.listResources(cursor ? { cursor } : undefined, this.metadataRequestOptions(signal)),
		);
	}

	async readResource(uri: string, signal?: AbortSignal): Promise<ReadResourceResult> {
		return this.withConnection(signal, (connection) =>
			connection.readResource(
				{ uri },
				requestOptions(signal, getServerTimeoutMs(this.server, this.settings, "call")),
			),
		);
	}

	async listPrompts(cursor: string | undefined, signal?: AbortSignal): Promise<ListPromptsResult> {
		return this.withConnection(signal, (connection) =>
			connection.listPrompts(cursor ? { cursor } : undefined, this.metadataRequestOptions(signal)),
		);
	}

	async getPrompt(
		name: string,
		args: Record<string, unknown> | undefined,
		signal?: AbortSignal,
	): Promise<GetPromptResult> {
		return this.withConnection(signal, (connection) =>
			connection.getPrompt(
				{ name, ...(args ? { arguments: args } : {}) },
				requestOptions(signal, getServerTimeoutMs(this.server, this.settings, "call")),
			),
		);
	}

	async callTool(
		name: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
		onProgress?: (progress: McpCallProgress) => void,
	): Promise<CallToolResult> {
		return this.withConnection(signal, (connection) =>
			connection.callTool(
				{ name, arguments: args },
				{
					...requestOptions(signal, getServerTimeoutMs(this.server, this.settings, "call")),
					...(onProgress ? { onProgress } : {}),
				},
			),
		);
	}

	recordCall(call: McpRecentCallSummary): void {
		this.recentCallsValue = [call, ...this.recentCallsValue].slice(0, MAX_RECENT_CALLS);
	}

	findCachedTool(toolName: string): SdkTool | undefined {
		const cached = metadataForCategory(this.cachedMetadata, this.configHash, "tools");
		return cached?.tools.find((tool) => tool.name === toolName);
	}

	getSummary(): McpServerSummary {
		// Status changes during compact discovery must not clone tool schemas.
		const cached = this.metadataCache.getDiscovery(this.server.id);
		const configHash = this.configHash;
		const tools = metadataForCategory(cached, configHash, "tools")?.tools;
		return {
			id: this.server.id,
			displayName: this.server.displayName,
			sourceScope: this.server.source.scope,
			sourceLabel: this.server.source.label,
			enabled: this.server.enabled,
			activeInSession: this.server.enabled,
			transport: mcpTransportToDto(this.server.transport),
			lifecycle: mcpLifecycleToDto(this.server.lifecycle),
			status: this.statusValue,
			authState: this.authStateValue,
			toolCounts: {
				cached: tools?.length ?? 0,
				...(tools && this.liveToolCountValue !== undefined ? { live: this.liveToolCountValue } : {}),
				enabled: tools?.filter((tool) => serverMatchesToolFilters(this.server, tool.name)).length ?? 0,
			},
			...omitUndefined({
				resourceCount: metadataForCategory(cached, configHash, "resources")?.resourceCount,
				promptCount: metadataForCategory(cached, configHash, "prompts")?.promptCount,
			}),
			recentCalls: this.recentCalls,
			...(this.lastErrorValue ? { lastError: this.lastErrorValue } : {}),
			...(this.lastConnectedAtValue ? { lastConnectedAt: this.lastConnectedAtValue } : {}),
			capabilities: {
				canEnable: true,
				canConnect: this.server.enabled && !this.connection,
				canDisconnect: this.connection !== undefined,
				canRefresh: this.server.enabled,
				canAuthenticate: this.authStateValue === "required" || this.authStateValue === "failed",
				canPersistChanges: !this.server.source.shared,
			},
		};
	}

	private async listAllResources(
		connection: McpClientConnection,
		listingOptions: () => McpRequestOptions,
	): Promise<Resource[]> {
		return this.listAllPages("resources", async (cursor) => {
			const { resources, nextCursor } = await connection.listResources(cursor, listingOptions());
			return { items: resources, nextCursor };
		});
	}

	private async listAllPrompts(
		connection: McpClientConnection,
		listingOptions: () => McpRequestOptions,
	): Promise<Prompt[]> {
		return this.listAllPages("prompts", async (cursor) => {
			const { prompts, nextCursor } = await connection.listPrompts(cursor, listingOptions());
			return { items: prompts, nextCursor };
		});
	}

	private async listAllPages<T>(
		category: McpMetadataCategory,
		readPage: (params: { cursor: string } | undefined) => Promise<{ items: T[]; nextCursor?: string }>,
	): Promise<T[]> {
		const items: T[] = [];
		let cursor: string | undefined;
		for (let pages = 0; pages < MAX_MCP_LIST_PAGES; pages++) {
			const page = await readPage(cursor ? { cursor } : undefined);
			items.push(...page.items);
			cursor = page.nextCursor;
			if (!cursor) {
				return items;
			}
		}
		throw new McpCatalogTooLargeError(this.server.id, category);
	}

	private metadataRequestOptions(signal: AbortSignal | undefined): McpRequestOptions {
		return requestOptions(signal, getServerTimeoutMs(this.server, this.settings, "metadata"));
	}

	private async commitMetadata(commit: () => McpServerMetadata): Promise<McpServerMetadata> {
		const result = this.metadataCommitQueue.then(commit, commit);
		this.metadataCommitQueue = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	private async withConnection<T>(
		signal: AbortSignal | undefined,
		request: (connection: McpClientConnection, generation: number) => Promise<T>,
	): Promise<T> {
		// Count requests before connecting so concurrent callers cannot arm an idle timer.
		this.activeRequests++;
		this.clearIdleTimer();
		try {
			// connect starts or joins a generation synchronously. A disconnect can overtake the await.
			const connecting = this.connect(signal);
			const generation = this.connectGeneration;
			return await request(await connecting, generation);
		} finally {
			this.activeRequests--;
			this.resetIdleTimer();
		}
	}

	private resetIdleTimer(): void {
		this.clearIdleTimer();
		if (!this.connection || this.activeRequests > 0 || this.server.lifecycle === "keep-alive") {
			return;
		}
		const timeoutMs = getServerTimeoutMs(this.server, this.settings, "idle");
		this.idleTimer = setTimeout(() => {
			void this.disconnect();
		}, timeoutMs);
	}

	private clearIdleTimer(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
	}
}
