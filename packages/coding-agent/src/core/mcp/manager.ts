import { createHash, randomUUID } from "node:crypto";
import type { CallToolResult, GetPromptResult, ReadResourceResult } from "@modelcontextprotocol/client";
import { omitUndefined } from "../../utils/json.ts";
import { CODE_MODE_MCP_RESULT_SHAPE } from "../code-mode/bindings.ts";
import { CodeModeCallNotStartedError, CodeModeCallScheduler } from "../code-mode/scheduler.ts";
import { oneLine } from "../tools/present-utils.ts";
import type { McpAuditLogger } from "./audit.ts";
import {
	DEFAULT_MCP_MAX_CONCURRENT_CALLS,
	getMcpDirectToolName,
	getServerTimeoutMs,
	hashMcpServerConfig,
	serverHasTrustedReads,
	serverHasTrustedToolReads,
	serverMatchesToolFilters,
	serverTrustsResourceReads,
	serverTrustsToolRead,
} from "./config.ts";
import type { McpConfigWriter } from "./config-writer.ts";
import {
	type McpDiscoveryMetadata,
	type McpMetadataCache,
	metadataForCategory,
	toMcpDiscoveryMetadata,
} from "./metadata-cache.ts";
import {
	completeMcpOAuthBrowserAuth,
	type McpOAuthCallback,
	type McpOAuthPendingDeviceFlow,
	pollMcpOAuthDeviceAuth,
	startMcpOAuthBrowserAuth,
	startMcpOAuthDeviceAuth,
} from "./oauth-flow.ts";
import type { McpOAuthStore } from "./oauth-store.ts";
import type { McpOutputStore, McpStoredOutputResult } from "./output-store.ts";
import { classifyMcpToolRisk, isMcpToolTrustedReadCandidate } from "./safety.ts";
import { McpSearchIndex } from "./search.ts";
import {
	type McpMetadataRefreshOptions,
	McpServerAuthRequiredError,
	McpServerSupervisor,
} from "./server-supervisor.ts";
import type {
	McpCallerSurface,
	McpClientFactory,
	McpConfigDiagnostic,
	McpDirectToolCandidate,
	McpGatewayCallResult,
	McpGatewayExecutionContext,
	McpGatewayInput,
	McpManagerEvent,
	McpManagerEventListener,
	McpMetadataCategory,
	McpPromptSummary,
	McpRecentCallStatus,
	McpResolvedConfig,
	McpResolvedServerConfig,
	McpResourceSummary,
	McpRisk,
	McpSearchMatch,
	McpServerMetadata,
	McpServerSummary,
	McpToolSummary,
} from "./types.ts";

/** What a session loads of its MCP configuration. */
export interface McpSetup {
	/** None when MCP is off or no server is left. */
	readonly manager?: McpManager;
	/** What reading the configuration files reported, whether a server is left or not. */
	readonly diagnostics: readonly McpConfigDiagnostic[];
}

/** A request bound to the server that was enabled when it was submitted. Only the wait uses this signal. */
export interface McpServerOperation<T> {
	readonly server: string;
	readonly limit: number;
	readonly signal: AbortSignal;
	run(): Promise<T>;
}

export interface McpManagerOptions {
	config: McpResolvedConfig;
	clientFactory: McpClientFactory;
	metadataCache: McpMetadataCache;
	outputStore: McpOutputStore;
	auditLogger?: McpAuditLogger;
	configWriter?: McpConfigWriter;
	oauthStore?: McpOAuthStore;
	sessionId?: string;
	workspaceId?: string;
}

function byteLength(value: string): number {
	return Buffer.byteLength(value, "utf-8");
}

function compactText(value: string | undefined, maxLength = 220): string {
	return oneLine(value ?? "", maxLength);
}

function parseArguments(input: McpGatewayInput): Record<string, unknown> {
	if (input.arguments !== undefined) {
		return input.arguments;
	}
	if (input.argumentsJson !== undefined) {
		const parsed = JSON.parse(input.argumentsJson) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			throw new Error("MCP argumentsJson must parse to an object");
		}
		return parsed as Record<string, unknown>;
	}
	return {};
}

function requireString(value: string | undefined, label: string): string {
	const trimmed = value?.trim();
	if (!trimmed) {
		throw new Error(`MCP ${label} is required`);
	}
	return trimmed;
}

/**
 * An MCP tool call that failed before its request was sent: the server is unknown, disabled, unreachable, or needs
 * authentication, its tool metadata could not be read, or the tool is not available to the caller.
 */
export class McpToolUnavailableError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "McpToolUnavailableError";
	}
}

/** `error` as an unavailable tool, with the same message. */
function toolUnavailable(error: unknown): McpToolUnavailableError {
	if (error instanceof McpToolUnavailableError) return error;
	return new McpToolUnavailableError(error instanceof Error ? error.message : String(error), { cause: error });
}

function makeCallId(): string {
	return `mcpcall_${randomUUID().replace(/-/g, "")}`;
}

/** The audit field naming the `run_code` call a code mode script's nested call belongs to, if it is one. */
function parentOf(context: McpGatewayExecutionContext): { parentToolCallId?: string } {
	return context.parentToolCallId === undefined ? {} : { parentToolCallId: context.parentToolCallId };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Adds session-owned code mode hints before discovery output is budgeted, never to failed descriptions. */
function withCodeModeBinding(result: unknown, context: McpGatewayExecutionContext): unknown {
	if (context.codeModeBinding === undefined || !isRecord(result) || "status" in result) return result;
	const { server, tool } = result;
	if (typeof server !== "string" || typeof tool !== "string") return result;
	const call = context.codeModeBinding(server, tool);
	return call === undefined
		? result
		: {
				...result,
				codeMode: {
					call,
					returns: CODE_MODE_MCP_RESULT_SHAPE,
					guidance:
						"Prefer run_code with this binding for independent batches, pagination, or filtering large results, even a single listing. Return relevant fields or summaries, not whole results.",
				},
			};
}

const ALL_METADATA_CATEGORIES: readonly McpMetadataCategory[] = Object.freeze(["tools", "resources", "prompts"]);
const TOOL_METADATA_CATEGORIES: readonly McpMetadataCategory[] = Object.freeze(["tools"]);
const TOOLS_ONLY_METADATA_REFRESH: McpMetadataRefreshOptions = Object.freeze({
	tools: true,
	resources: false,
	prompts: false,
	strict: true,
});

function getRestrictedMetadataRefresh(server: McpResolvedServerConfig): McpMetadataRefreshOptions {
	return {
		tools: serverHasTrustedToolReads(server),
		resources: serverTrustsResourceReads(server),
		prompts: false,
		strict: true,
	};
}

function isDirectToolEnabled(
	serverDirectTools: boolean | string[],
	settingsDirectTools: boolean,
	toolName: string,
): boolean {
	if (Array.isArray(serverDirectTools)) {
		return serverDirectTools.includes(toolName);
	}
	return serverDirectTools || settingsDirectTools;
}

function toToolSummary(
	serverId: string,
	metadata: McpServerMetadata,
	server: McpResolvedServerConfig,
	settingsDirectTools: boolean,
	stale: boolean,
): McpToolSummary[] {
	return metadata.tools.map((tool) => ({
		server: serverId,
		name: tool.name,
		...(tool.title ? { title: tool.title } : {}),
		...(tool.description ? { description: compactText(tool.description, 800) } : {}),
		risk: classifyMcpToolRisk(tool),
		trustedRead: serverTrustsToolRead(server, tool.name) && isMcpToolTrustedReadCandidate(tool),
		inputSchema: tool.inputSchema,
		...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
		...(tool.annotations ? { annotations: tool.annotations } : {}),
		metadataHash: metadata.metadataHash,
		lastSeenAt: metadata.toolsLastSeenAt,
		stale,
		direct: isDirectToolEnabled(server.directTools, settingsDirectTools, tool.name),
	}));
}

/** Renders one MCP content block as the gateway shows it to the model. */
export function contentPartToText(part: unknown): string | undefined {
	if (!isRecord(part) || typeof part.type !== "string") {
		return undefined;
	}
	if (part.type === "text" && typeof part.text === "string") {
		return part.text;
	}
	if (part.type === "image") {
		const mimeType = typeof part.mimeType === "string" ? part.mimeType : "image/unknown";
		const data = typeof part.data === "string" ? part.data : "";
		return `[MCP image: ${mimeType}, ${data.length} base64 chars]`;
	}
	if (part.type === "audio") {
		const mimeType = typeof part.mimeType === "string" ? part.mimeType : "audio/unknown";
		const data = typeof part.data === "string" ? part.data : "";
		return `[MCP audio: ${mimeType}, ${data.length} base64 chars]`;
	}
	if (part.type === "resource" && isRecord(part.resource)) {
		const resource = part.resource;
		const uri = typeof resource.uri === "string" ? resource.uri : "resource";
		if (typeof resource.text === "string") {
			return `[MCP resource ${uri}]\n${resource.text}`;
		}
		if (typeof resource.blob === "string") {
			return `[MCP binary resource ${uri}: ${resource.blob.length} base64 chars]`;
		}
	}
	if (part.type === "resource_link") {
		const uri = typeof part.uri === "string" ? part.uri : "";
		const name = typeof part.name === "string" ? part.name : "resource";
		return `[MCP resource link: ${name}${uri ? ` ${uri}` : ""}]`;
	}
	return `[Unsupported MCP content: ${part.type}]`;
}

/** Renders an MCP tool result as text, in full, as the gateway does before it bounds the output. */
export function callToolResultToText(result: CallToolResult): string {
	const structuredText = result.structuredContent === undefined ? undefined : JSON.stringify(result.structuredContent);
	const parts = result.content
		.filter((part) => {
			if (part.type !== "text" || structuredText === undefined) return true;
			try {
				JSON.parse(part.text);
				// Parsed equality can lose large integer literals or duplicate object keys.
				// Remove only insignificant whitespace, keeping strings and number spelling.
				const compact = part.text.replace(/"(?:\\.|[^"\\])*"|\s+/g, (token) =>
					token.startsWith('"') ? token : "",
				);
				return compact !== structuredText;
			} catch {
				return true;
			}
		})
		.map(contentPartToText)
		.filter((part): part is string => part !== undefined);
	if (structuredText !== undefined) {
		parts.push(`Structured content:\n${structuredText}`);
	}
	return parts.join("\n\n").trim() || "(no MCP tool output)";
}

function readResourceResultToText(result: ReadResourceResult): string {
	return result.contents
		.map((content) => {
			if ("text" in content) {
				return `[${content.uri}]\n${content.text}`;
			}
			return `[${content.uri}] binary ${content.blob.length} base64 chars`;
		})
		.join("\n\n");
}

function getPromptResultToText(result: GetPromptResult): string {
	const lines: string[] = [];
	if (result.description) {
		lines.push(result.description);
	}
	for (const message of result.messages) {
		lines.push(`## ${message.role}`);
		const content = message.content;
		const text = contentPartToText(content);
		lines.push(text ?? JSON.stringify(content));
	}
	return lines.join("\n\n").trim();
}

type RawToolCallResult = { result: CallToolResult; risk: McpRisk; metadataHash: string };

let prepareScriptToolCallImpl: typeof prepareScriptToolCall;

/** @internal Only script dispatch schedules its own raw calls. Not exported by the SDK. */
export function prepareScriptToolCall(
	manager: McpManager,
	serverId: string,
	toolName: string,
	args: Record<string, unknown>,
	context: () => McpGatewayExecutionContext,
	signal: AbortSignal,
): McpServerOperation<RawToolCallResult> {
	return prepareScriptToolCallImpl(manager, serverId, toolName, args, context, signal);
}

export class McpManager {
	private config: McpResolvedConfig;
	private supervisors: Map<string, McpServerSupervisor>;
	private readonly disposal = new AbortController();
	private readonly admissions = new Map<McpServerSupervisor, AbortController>();
	private metadataCache: McpMetadataCache;
	private searchIndex = new McpSearchIndex();
	private outputStore: McpOutputStore;
	private auditLogger: McpAuditLogger | undefined;
	private configWriter: McpConfigWriter | undefined;
	private oauthStore: McpOAuthStore | undefined;
	private pendingDeviceAuth: Map<string, McpOAuthPendingDeviceFlow> = new Map();
	/** Each server's newest device sign-in start, unless cancelled or signed out since: no other becomes pending. */
	private deviceAuthStarts: Map<string, symbol> = new Map();
	private sessionId: string | undefined;
	private workspaceId: string | undefined;
	private eventListeners: Set<McpManagerEventListener> = new Set();

	constructor(options: McpManagerOptions) {
		this.config = options.config;
		this.metadataCache = options.metadataCache;
		this.outputStore = options.outputStore;
		this.auditLogger = options.auditLogger;
		this.configWriter = options.configWriter;
		this.oauthStore = options.oauthStore;
		this.sessionId = options.sessionId;
		this.workspaceId = options.workspaceId;
		this.supervisors = new Map(
			Object.values(this.config.servers).map((server) => [
				server.id,
				new McpServerSupervisor({
					server,
					settings: this.config.settings,
					clientFactory: options.clientFactory,
					metadataCache: this.metadataCache,
					oauthStore: this.oauthStore,
					onStateChanged: (supervisor) =>
						this.emit({ type: "mcp_server_status_changed", server: supervisor.getSummary() }),
				}),
			]),
		);
	}

	/** Subscribe to MCP lifecycle events. Returns an unsubscribe function. */
	subscribe(listener: McpManagerEventListener): () => void {
		this.eventListeners.add(listener);
		return () => {
			this.eventListeners.delete(listener);
		};
	}

	private emit(event: McpManagerEvent): void {
		for (const listener of this.eventListeners) {
			try {
				listener(event);
			} catch {
				// Listener failures must never break MCP operations.
			}
		}
	}

	private emitAuthUpdate(serverId: string, status: string, message?: string): void {
		const supervisor = this.supervisors.get(serverId);
		this.emit({
			type: "mcp_auth_update",
			serverId,
			status,
			authState: supervisor?.authState ?? "none",
			...(message ? { message } : {}),
			...(supervisor ? { server: supervisor.getSummary() } : {}),
		});
	}

	isEnabled(): boolean {
		return this.config.settings.enabled && Object.keys(this.config.servers).length > 0;
	}

	getDiagnostics() {
		return [...this.config.diagnostics];
	}

	listServers(): McpServerSummary[] {
		return Array.from(this.supervisors.values(), (supervisor) => supervisor.getSummary());
	}

	getServer(id: string): McpServerSummary {
		return this.getSupervisor(id).getSummary();
	}

	getDirectToolCandidates(): McpDirectToolCandidate[] {
		const candidates: McpDirectToolCandidate[] = [];
		for (const supervisor of this.supervisors.values()) {
			if (!supervisor.server.enabled) {
				continue;
			}
			const metadata = supervisor.cachedMetadata;
			if (!metadata || this.isSupervisorMetadataStale(supervisor, metadata, TOOL_METADATA_CATEGORIES)) {
				continue;
			}
			const toolsLastSeenAt = metadata.toolsLastSeenAt;
			for (const tool of metadata.tools) {
				if (
					!serverMatchesToolFilters(supervisor.server, tool.name) ||
					!isDirectToolEnabled(supervisor.server.directTools, this.config.settings.directTools, tool.name)
				) {
					continue;
				}
				candidates.push({
					server: supervisor.server.id,
					tool,
					risk: classifyMcpToolRisk(tool),
					metadataHash: metadata.metadataHash,
					lastSeenAt: toolsLastSeenAt,
					directToolName: getMcpDirectToolName(supervisor.server.id, tool.name),
				});
			}
		}
		return candidates;
	}

	/**
	 * Tools of enabled servers whose cached tool metadata is fresh and that pass their server's tool filters, and
	 * whether each is a trusted read. Code mode binds these; a server whose metadata is missing or stale adds none
	 * until discovery refreshes it (section 5.12 of docs/code-mode-design.md).
	 */
	getCallableTools(): { server: string; tool: string; trustedRead: boolean }[] {
		const tools: { server: string; tool: string; trustedRead: boolean }[] = [];
		for (const supervisor of this.supervisors.values()) {
			if (!supervisor.server.enabled) continue;
			const metadata = supervisor.cachedMetadata;
			if (!metadata || this.isSupervisorMetadataStale(supervisor, metadata, TOOL_METADATA_CATEGORIES)) continue;
			for (const tool of metadata.tools) {
				if (!serverMatchesToolFilters(supervisor.server, tool.name)) continue;
				tools.push({
					server: supervisor.server.id,
					tool: tool.name,
					trustedRead: this.isTrustedToolRead(supervisor.server.id, tool.name),
				});
			}
		}
		return tools;
	}

	async startEagerServers(signal?: AbortSignal, options: { trustedReadsOnly?: boolean } = {}): Promise<void> {
		if (this.disposal.signal.aborted) return;
		const eager = Array.from(this.supervisors.values()).filter(
			(supervisor) =>
				supervisor.server.enabled &&
				(!options.trustedReadsOnly || serverHasTrustedReads(supervisor.server)) &&
				(supervisor.server.lifecycle === "eager" || supervisor.server.lifecycle === "keep-alive"),
		);
		await Promise.allSettled(
			eager.map((supervisor) => this.refreshForConnect(supervisor, signal, options.trustedReadsOnly)),
		);
	}

	hasTrustedReads(serverId: string): boolean {
		const server = this.findServerConfig(serverId);
		return server?.enabled === true && serverHasTrustedReads(server);
	}

	hasTrustedToolReads(serverId: string): boolean {
		const server = this.findServerConfig(serverId);
		return server?.enabled === true && serverHasTrustedToolReads(server);
	}

	hasTrustedResourceReads(serverId: string): boolean {
		const server = this.findServerConfig(serverId);
		return server?.enabled === true && serverTrustsResourceReads(server);
	}

	/**
	 * This manager's limit for the server, or 4 for an unknown name. Each request checks its manager's limit
	 * against the process-wide count for the server ID. To serialize requests, every manager must use 1.
	 */
	getMaxConcurrentCalls(serverId: string): number {
		return this.findSupervisor(serverId)?.server.maxConcurrentCalls ?? DEFAULT_MCP_MAX_CONCURRENT_CALLS;
	}

	private retireWaits(supervisor: McpServerSupervisor): void {
		const admission = this.admissions.get(supervisor);
		this.admissions.delete(supervisor);
		admission?.abort();
	}

	/** Bind the wait to this manager and this server's current lifetime, not to the connection's idle timer. */
	private prepareServerOperation<T>(
		supervisor: McpServerSupervisor,
		run: (supervisor: McpServerSupervisor, lifetime: AbortSignal) => Promise<T>,
		caller: AbortSignal | undefined,
	): McpServerOperation<T> {
		let admission = this.admissions.get(supervisor);
		if (!admission) {
			admission = new AbortController();
			this.admissions.set(supervisor, admission);
		}
		const server = supervisor.server.id;
		const lifetime = [this.disposal.signal, admission.signal];
		const signal = AbortSignal.any(caller ? [...lifetime, caller] : lifetime);
		return {
			server,
			limit: this.getMaxConcurrentCalls(server),
			signal,
			run: () => {
				// A scheduler can reserve several calls before starting the first one.
				if (signal.aborted) throw new CodeModeCallNotStartedError(signal.reason);
				return run(supervisor, signal);
			},
		};
	}

	/** Scripts submit their prepared operation to their own scheduler instead, taking the same slot exactly once. */
	private withServerSlot<T>(
		supervisor: McpServerSupervisor,
		request: (supervisor: McpServerSupervisor, lifetime: AbortSignal) => Promise<T>,
		caller: AbortSignal | undefined,
	): Promise<T> {
		const { server, limit, run, signal } = this.prepareServerOperation(supervisor, request, caller);
		return new CodeModeCallScheduler().schedule({ kind: "server", server, limit }, run, signal);
	}

	isTrustedToolRead(serverId: string, toolName: string): boolean {
		const server = this.findServerConfig(serverId);
		const supervisor = this.findSupervisor(serverId);
		if (!server || !server.enabled || !supervisor || !serverTrustsToolRead(server, toolName)) {
			return false;
		}
		const metadata = supervisor.cachedMetadata;
		if (!metadata || this.isSupervisorMetadataStale(supervisor, metadata, TOOL_METADATA_CATEGORIES)) {
			return false;
		}
		const tool = metadata.tools.find((entry) => entry.name === toolName);
		return tool !== undefined && serverMatchesToolFilters(server, tool.name) && isMcpToolTrustedReadCandidate(tool);
	}

	async dispose(): Promise<void> {
		this.disposal.abort(new Error("MCP manager is disposed"));
		await Promise.allSettled(Array.from(this.supervisors.values(), (supervisor) => supervisor.disconnect()));
	}

	async handleGatewayInput(
		input: McpGatewayInput,
		context: McpGatewayExecutionContext,
		signal?: AbortSignal,
	): Promise<unknown> {
		switch (input.action) {
			case "status":
				return {
					action: "status",
					enabled: this.isEnabled(),
					diagnostics: this.getDiagnostics(),
					servers: this.listServers(),
				};
			case "list_servers":
				return { action: "list_servers", servers: this.listServers() };
			case "search":
				return this.searchForModel(input, context);
			case "describe":
				return withCodeModeBinding(
					await this.describe(requireString(input.server, "server"), requireString(input.tool, "tool"), signal, {
						restrictedTrustedRead: context.restrictedTrustedRead,
					}),
					context,
				);
			case "connect":
				return this.connectServer(requireString(input.server, "server"), signal, {
					restrictedTrustedRead: context.restrictedTrustedRead,
				});
			case "disconnect":
				return this.disconnectServer(requireString(input.server, "server"));
			case "set_enabled":
				if (typeof input.enabled !== "boolean") {
					throw new Error("MCP enabled boolean is required");
				}
				return this.setServerEnabled(requireString(input.server, "server"), input.enabled);
			case "auth":
				if (input.code) {
					return this.completeServerBrowserAuth(requireString(input.server, "server"), {
						redirectUrl: requireString(input.redirectUrl, "redirectUrl"),
						code: input.code,
						state: input.state,
						iss: input.iss,
					});
				}
				return this.startServerAuth(requireString(input.server, "server"), {
					flow: input.flow,
					redirectUrl: input.redirectUrl,
				});
			case "poll_auth":
				return this.pollServerAuth(requireString(input.server, "server"));
			case "cancel_auth":
				return this.cancelServerAuth(requireString(input.server, "server"));
			case "logout":
				return this.logoutServer(requireString(input.server, "server"));
			case "list_tools":
				return this.listToolPage(input, context, signal);
			case "call":
				return this.callTool(input, context, signal);
			case "list_resources":
				return this.listResources(requireString(input.server, "server"), input.cursor, signal);
			case "read_resource":
				return this.readResource(
					requireString(input.server, "server"),
					requireString(input.resourceUri, "resourceUri"),
					context,
					signal,
				);
			case "list_prompts":
				return this.listPrompts(requireString(input.server, "server"), input.cursor, signal);
			case "get_prompt":
				return this.getPrompt(
					requireString(input.server, "server"),
					requireString(input.prompt, "prompt"),
					input,
					context,
					signal,
				);
			case "read_cache":
				return this.readCache(requireString(input.cacheId, "cacheId"), input, context);
		}
	}

	formatGatewayResult(action: McpGatewayInput["action"], result: unknown): { text: string; result: unknown } {
		return this.outputStore.formatResult(action, result);
	}

	async connectServer(
		serverId: string,
		signal?: AbortSignal,
		options: { restrictedTrustedRead?: boolean } = {},
	): Promise<{ action: "connect"; server: McpServerSummary }> {
		const supervisor = this.getEnabledSupervisor(serverId);
		if (options.restrictedTrustedRead && !serverHasTrustedReads(supervisor.server)) {
			throw new Error(`MCP server has no configured trusted reads: ${serverId}`);
		}
		await this.refreshForConnect(supervisor, signal, options.restrictedTrustedRead);
		return { action: "connect", server: supervisor.getSummary() };
	}

	/** Ordered intents and startup must not wait indefinitely for capacity. Transport timeouts start separately. */
	private async refreshForConnect(
		supervisor: McpServerSupervisor,
		signal: AbortSignal | undefined,
		restricted: boolean | undefined,
	): Promise<void> {
		const timeoutMs = getServerTimeoutMs(supervisor.server, this.config.settings, "connect");
		const expiresAt = performance.now() + timeoutMs;
		const deadline = new AbortController();
		const timeoutError = () =>
			new Error(`Timed out after ${timeoutMs} ms waiting for a slot on MCP server ${supervisor.server.id}`);
		const timer = setTimeout(() => deadline.abort(timeoutError()), timeoutMs);
		try {
			await this.withServerSlot(
				supervisor,
				(server) => {
					clearTimeout(timer);
					// A slot can be handed off before the event loop runs an overdue timer.
					if (performance.now() >= expiresAt) throw timeoutError();
					return server.refreshMetadata(
						signal,
						restricted ? getRestrictedMetadataRefresh(server.server) : undefined,
					);
				},
				signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal,
			);
		} catch (error) {
			if (error instanceof CodeModeCallNotStartedError) deadline.signal.throwIfAborted();
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}

	async disconnectServer(serverId: string): Promise<{ action: "disconnect"; server: McpServerSummary }> {
		const supervisor = this.getSupervisor(serverId);
		this.retireWaits(supervisor);
		await supervisor.disconnect();
		return { action: "disconnect", server: supervisor.getSummary() };
	}

	async setServerEnabled(
		serverId: string,
		enabled: boolean,
	): Promise<{ action: "set_enabled"; server: McpServerSummary; persisted?: { path: string; scope: string } }> {
		const supervisor = this.getSupervisor(serverId);
		if (!this.configWriter) {
			throw new Error("MCP config persistence is not available");
		}
		const persisted = this.configWriter.setServerEnabled(supervisor.server, enabled);
		if (!enabled) this.retireWaits(supervisor);
		await supervisor.setEnabled(enabled);
		this.emit({ type: "mcp_servers_changed", servers: this.listServers() });
		return { action: "set_enabled", server: supervisor.getSummary(), persisted };
	}

	async startServerAuth(
		serverId: string,
		options: { flow?: "browser" | "device"; redirectUrl?: string } = {},
	): Promise<unknown> {
		const supervisor = this.requireOAuthSupervisor(serverId);
		if (!this.oauthStore) {
			throw new Error("MCP OAuth storage is not available");
		}
		const flow = options.flow ?? supervisor.server.auth?.flow ?? "browser";
		if (flow === "auto") {
			return this.startServerAuth(serverId, { ...options, flow: "browser" });
		}
		if (flow === "device") {
			const start = Symbol(serverId);
			this.deviceAuthStarts.set(serverId, start);
			const { result, pending } = await startMcpOAuthDeviceAuth({
				server: supervisor.server,
				store: this.oauthStore,
			});
			if (this.deviceAuthStarts.get(serverId) !== start) throw new Error("MCP OAuth flow cancelled.");
			this.pendingDeviceAuth.set(serverId, pending);
			supervisor.refreshAuthState();
			this.emit({
				type: "mcp_auth_request",
				serverId: supervisor.server.id,
				auth: {
					flow: "device",
					verificationUri: result.verificationUri,
					...(result.verificationUriComplete ? { verificationUriComplete: result.verificationUriComplete } : {}),
					userCode: result.userCode,
					expiresAt: result.expiresAt,
					intervalMs: result.intervalMs,
					message: result.message,
				},
			});
			return result;
		}
		const redirectUrl = options.redirectUrl?.trim();
		if (!redirectUrl) {
			throw new Error("MCP OAuth browser flow requires a redirectUrl");
		}
		const result = await startMcpOAuthBrowserAuth({
			server: supervisor.server,
			store: this.oauthStore,
			redirectUrl,
		});
		supervisor.refreshAuthState();
		if (result.status === "pending") {
			this.emit({
				type: "mcp_auth_request",
				serverId: supervisor.server.id,
				auth: {
					flow: "browser",
					...(result.authorizationUrl ? { authorizationUrl: result.authorizationUrl } : {}),
					redirectUrl: result.redirectUrl,
					message: result.message,
				},
			});
		} else {
			this.emitAuthUpdate(supervisor.server.id, result.status, result.message);
		}
		return result;
	}

	async completeServerBrowserAuth(
		serverId: string,
		options: { redirectUrl: string } & McpOAuthCallback,
	): Promise<unknown> {
		const supervisor = this.requireOAuthSupervisor(serverId);
		if (!this.oauthStore) {
			throw new Error("MCP OAuth storage is not available");
		}
		const result = await completeMcpOAuthBrowserAuth({
			server: supervisor.server,
			store: this.oauthStore,
			...options,
		});
		supervisor.refreshAuthState();
		this.emitAuthUpdate(supervisor.server.id, result.status, result.message);
		return result;
	}

	async pollServerAuth(serverId: string): Promise<unknown> {
		const supervisor = this.requireOAuthSupervisor(serverId);
		if (!this.oauthStore) {
			throw new Error("MCP OAuth storage is not available");
		}
		const pending = this.pendingDeviceAuth.get(serverId);
		if (!pending) {
			throw new Error(`No pending MCP OAuth device flow for ${serverId}`);
		}
		const { result, pending: nextPending } = await pollMcpOAuthDeviceAuth({
			server: supervisor.server,
			store: this.oauthStore,
			pending,
		});
		if (nextPending) {
			this.pendingDeviceAuth.set(serverId, nextPending);
		} else {
			this.pendingDeviceAuth.delete(serverId);
		}
		supervisor.refreshAuthState();
		if (result.status !== "pending") {
			this.emitAuthUpdate(supervisor.server.id, result.status, result.message);
		}
		return result;
	}

	cancelServerAuth(serverId: string): { action: "auth"; server: string; status: "cancelled"; message: string } {
		this.pendingDeviceAuth.delete(serverId);
		this.deviceAuthStarts.delete(serverId);
		this.emitAuthUpdate(serverId, "cancelled", "MCP OAuth flow cancelled.");
		return { action: "auth", server: serverId, status: "cancelled", message: "MCP OAuth flow cancelled." };
	}

	async logoutServer(serverId: string): Promise<{
		action: "auth";
		server: string;
		status: "logged_out";
		serverSummary: McpServerSummary;
	}> {
		const supervisor = this.requireOAuthSupervisor(serverId);
		if (!this.oauthStore) {
			throw new Error("MCP OAuth storage is not available");
		}
		await supervisor.disconnect();
		this.oauthStore.clear(supervisor.server, "all");
		this.pendingDeviceAuth.delete(serverId);
		this.deviceAuthStarts.delete(serverId);
		supervisor.refreshAuthState();
		this.emitAuthUpdate(supervisor.server.id, "logged_out");
		return {
			action: "auth",
			server: serverId,
			status: "logged_out",
			serverSummary: supervisor.getSummary(),
		};
	}

	async listTools(
		serverId: string,
		signal?: AbortSignal,
		options: { restrictedTrustedRead?: boolean } = {},
	): Promise<{
		action: "list_tools";
		server: string;
		tools: McpToolSummary[];
		metadataHash?: string;
		stale: boolean;
	}> {
		const supervisor = this.getInspectionSupervisor(serverId, options.restrictedTrustedRead);
		const metadata = await this.inspectTools(supervisor, signal, options.restrictedTrustedRead);
		if (!metadata) {
			return { action: "list_tools", server: supervisor.server.id, tools: [], stale: true };
		}
		const stale = this.isSupervisorMetadataStale(supervisor, metadata, TOOL_METADATA_CATEGORIES);
		return {
			action: "list_tools",
			server: supervisor.server.id,
			tools: toToolSummary(
				supervisor.server.id,
				metadata,
				supervisor.server,
				this.config.settings.directTools,
				stale,
			),
			metadataHash: metadata.metadataHash,
			stale,
		};
	}

	search(
		query: string,
		limit?: number,
		serverId?: string,
	): {
		action: "search";
		query: string;
		matches: McpSearchMatch[];
		coverage: { searchedServers: string[]; missingServers: string[]; staleServers: string[] };
		notices?: string[];
	} {
		const selected = serverId === undefined ? undefined : this.getSupervisor(serverId).server.id;
		const freshMetadata: McpDiscoveryMetadata[] = [];
		const coverage = {
			searchedServers: [] as string[],
			missingServers: [] as string[],
			staleServers: [] as string[],
		};
		for (const supervisor of this.supervisors.values()) {
			if (!supervisor.server.enabled || (selected !== undefined && supervisor.server.id !== selected)) continue;
			const metadata = this.metadataCache.getDiscovery(supervisor.server.id);
			if (!metadata) {
				coverage.missingServers.push(supervisor.server.id);
				continue;
			}
			if (this.isSupervisorMetadataStale(supervisor, metadata, TOOL_METADATA_CATEGORIES)) {
				coverage.staleServers.push(supervisor.server.id);
				continue;
			}
			coverage.searchedServers.push(supervisor.server.id);
			freshMetadata.push(metadata);
		}
		const matches = this.searchIndex.search({
			query,
			limit,
			servers: this.config.servers,
			metadata: freshMetadata,
			server: selected,
		});
		const missingOrStale = [...coverage.missingServers, ...coverage.staleServers];
		return {
			action: "search",
			query,
			matches,
			coverage,
			...(missingOrStale.length > 0
				? {
						notices: [
							`Metadata missing or stale for ${missingOrStale.join(", ")}; use action=connect to refresh.`,
						],
					}
				: {}),
		};
	}

	private discoveryBudget(maxBytes: number | undefined): number {
		if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 512)) {
			throw new Error("MCP discovery maxBytes must be an integer of at least 512");
		}
		return Math.min(maxBytes ?? 8192, this.outputStore.getMaxOutputBytes());
	}

	private searchForModel(input: McpGatewayInput, context: McpGatewayExecutionContext): unknown {
		const budget = this.discoveryBudget(input.maxBytes);
		const found = this.search(input.query ?? "", input.limit, input.server);
		const result: Record<string, unknown> = { ...found, returnedMatches: found.matches.length };
		while (found.matches.length > 0 && byteLength(JSON.stringify(result)) > budget) {
			found.matches.pop();
			result.returnedMatches = found.matches.length;
			result.moreMatches = true;
		}
		const best = found.matches[0];
		if (input.includeSchema && best) {
			// Search is discovery-only: schema loading must not connect or refresh a server.
			const tool = this.metadataCache.getTool(best.server, best.tool);
			if (tool) {
				const selectedTool = withCodeModeBinding(
					{
						server: best.server,
						tool: tool.name,
						description: tool.description ?? "",
						inputSchema: tool.inputSchema,
						...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
						annotations: tool.annotations ?? {},
						metadataHash: best.metadataHash,
					},
					context,
				);
				if (byteLength(JSON.stringify({ ...result, selectedTool })) <= budget) {
					result.selectedTool = selectedTool;
				} else {
					result.schemaOmitted = "Use describe: the complete tool description exceeds the discovery budget.";
				}
			} else {
				result.schemaOmitted = "Metadata changed during discovery; search again before selecting a tool.";
			}
		}
		while (found.matches.length > 0 && byteLength(JSON.stringify(result)) > budget) {
			found.matches.pop();
			result.returnedMatches = found.matches.length;
			result.moreMatches = true;
		}
		if (byteLength(JSON.stringify(result)) > budget) {
			throw new Error("MCP search metadata exceeds maxBytes; narrow the query/server scope or increase maxBytes");
		}
		return result;
	}

	private async listToolPage(
		input: McpGatewayInput,
		context: McpGatewayExecutionContext,
		signal?: AbortSignal,
	): Promise<unknown> {
		const supervisor = this.getInspectionSupervisor(
			requireString(input.server, "server"),
			context.restrictedTrustedRead,
		);
		const server = supervisor.server;
		if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit <= 0)) {
			throw new Error("MCP list_tools limit must be a positive integer");
		}
		const limit = Math.min(input.limit ?? 20, 100);
		const budget = this.discoveryBudget(input.maxBytes);
		let metadata = this.metadataCache.getDiscovery(server.id);
		if (
			context.restrictedTrustedRead ||
			this.isSupervisorMetadataStale(supervisor, metadata, TOOL_METADATA_CATEGORIES)
		) {
			const refreshed = await this.refreshInspectedTools(supervisor, signal, context.restrictedTrustedRead);
			metadata = refreshed ? toMcpDiscoveryMetadata(refreshed) : this.metadataCache.getDiscovery(server.id);
			metadata = metadataForCategory(metadata, hashMcpServerConfig(server), "tools");
		}
		const tools = (metadata?.tools ?? [])
			.filter((tool) => serverMatchesToolFilters(server, tool.name))
			.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
		const snapshot = createHash("sha256")
			.update(JSON.stringify([server.id, metadata?.metadataHash]))
			.digest("base64url");
		let offset = 0;
		if (input.cursor !== undefined) {
			const parsed = /^([A-Za-z0-9_-]{43})\.(0|[1-9]\d{0,15})$/.exec(input.cursor);
			if (!parsed) throw new Error("Invalid MCP tool listing cursor");
			if (parsed[1] !== snapshot) {
				throw new Error(
					"MCP tool catalog changed or cursor belongs to another server; restart list_tools without cursor",
				);
			}
			offset = Number(parsed[2]);
			if (!Number.isSafeInteger(offset) || offset > tools.length) {
				throw new Error("Invalid MCP tool listing cursor offset");
			}
		}
		const page: Array<{ name: string; description: string; risk: McpRisk; trustedRead: boolean }> = [];
		const envelope = (next: number) =>
			omitUndefined({
				action: "list_tools",
				server: server.id,
				tools: page,
				metadataHash: metadata?.metadataHash,
				stale: this.isSupervisorMetadataStale(supervisor, metadata, TOOL_METADATA_CATEGORIES),
				total: tools.length,
				nextCursor: next < tools.length ? `${snapshot}.${next}` : undefined,
			});
		let next = offset;
		if (byteLength(JSON.stringify(envelope(next))) > budget) {
			throw new Error("MCP tool page metadata exceeds maxBytes; increase maxBytes");
		}
		for (; next < tools.length && page.length < limit; next++) {
			const tool = tools[next];
			page.push({
				name: tool.name,
				description: compactText(tool.description, 180),
				risk: classifyMcpToolRisk(tool),
				trustedRead: serverTrustsToolRead(server, tool.name) && isMcpToolTrustedReadCandidate(tool),
			});
			if (byteLength(JSON.stringify(envelope(next + 1))) <= budget) continue;
			const oversized = page.pop();
			if (page.length > 0) break;
			let cacheId: string | undefined;
			try {
				cacheId = this.outputStore.write(JSON.stringify({ ...envelope(next + 1), tools: [oversized] }));
			} catch {
				// Preserve the output budget even if storage cannot retain this entry.
			}
			const oversizedResult = {
				...envelope(next + 1),
				oversizedEntry: true,
				...(cacheId
					? { cache: { id: cacheId, read: `mcp({"action":"read_cache","cacheId":"${cacheId}"})` } }
					: { cacheUnavailable: true }),
			};
			if (byteLength(JSON.stringify(oversizedResult)) > budget) {
				throw new Error("MCP oversized tool retrieval metadata exceeds maxBytes; increase maxBytes");
			}
			return oversizedResult;
		}
		return envelope(next);
	}

	async describe(
		serverId: string,
		toolName: string,
		signal?: AbortSignal,
		options: { restrictedTrustedRead?: boolean } = {},
	): Promise<unknown> {
		const supervisor = this.getInspectionSupervisor(serverId, options.restrictedTrustedRead);
		const metadata = await this.inspectTools(supervisor, signal, options.restrictedTrustedRead);
		if (!metadata) {
			return {
				action: "describe",
				server: serverId,
				tool: toolName,
				status: "metadata_missing",
				message: `No cached metadata for ${serverId}. Use mcp({"action":"connect","server":"${serverId}"}) first.`,
			};
		}
		const tool = metadata.tools.find((entry) => entry.name === toolName);
		if (!tool) {
			throw new Error(`MCP tool not found in cached metadata: ${serverId}.${toolName}`);
		}
		return {
			server: serverId,
			tool: tool.name,
			description: tool.description ?? "",
			risk: classifyMcpToolRisk(tool),
			trustedRead: serverTrustsToolRead(supervisor.server, tool.name) && isMcpToolTrustedReadCandidate(tool),
			inputSchema: tool.inputSchema,
			...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
			annotations: tool.annotations ?? {},
			metadataHash: metadata.metadataHash,
		};
	}

	async listResources(
		serverId: string,
		cursor: string | undefined,
		signal?: AbortSignal,
	): Promise<{ action: "list_resources"; server: string; resources: McpResourceSummary[]; nextCursor?: string }> {
		if (this.config.settings.resources === "disabled") {
			throw new Error("MCP resources are disabled by config");
		}
		const result = await this.withServerSlot(
			this.getEnabledSupervisor(serverId),
			(supervisor) => supervisor.listResources(cursor, signal),
			signal,
		);
		return omitUndefined({
			action: "list_resources" as const,
			server: serverId,
			resources: result.resources.map((resource) =>
				omitUndefined({
					server: serverId,
					uri: resource.uri,
					name: resource.name,
					description: compactText(resource.description),
					mimeType: resource.mimeType,
					size: resource.size,
				}),
			),
			nextCursor: result.nextCursor,
		});
	}

	async readResource(
		serverId: string,
		uri: string,
		context: McpGatewayExecutionContext,
		signal?: AbortSignal,
	): Promise<unknown> {
		if (this.config.settings.resources === "disabled") {
			throw new Error("MCP resources are disabled by config");
		}
		const startedAt = Date.now();
		try {
			const result = await this.withServerSlot(
				this.getEnabledSupervisor(serverId),
				(supervisor) => supervisor.readResource(uri, signal),
				signal,
			);
			const text = readResourceResultToText(result);
			const shaped = this.outputStore.shapeOutput(text);
			await this.writeAudit({
				callerSurface: context.surface,
				server: serverId,
				item: uri,
				kind: "resource",
				risk: "read",
				status: "completed",
				durationMs: Date.now() - startedAt,
				resultSize: byteLength(text),
				cacheId: shaped.cache?.id,
			});
			return { action: "read_resource", server: serverId, resourceUri: uri, ...shaped };
		} catch (error) {
			await this.writeAudit({
				callerSurface: context.surface,
				server: serverId,
				item: uri,
				kind: "resource",
				risk: "read",
				status: signal?.aborted ? "cancelled" : "failed",
				durationMs: Date.now() - startedAt,
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	async listPrompts(
		serverId: string,
		cursor: string | undefined,
		signal?: AbortSignal,
	): Promise<{ action: "list_prompts"; server: string; prompts: McpPromptSummary[]; nextCursor?: string }> {
		if (this.config.settings.prompts === "disabled") {
			throw new Error("MCP prompts are disabled by config");
		}
		const result = await this.withServerSlot(
			this.getEnabledSupervisor(serverId),
			(supervisor) => supervisor.listPrompts(cursor, signal),
			signal,
		);
		return omitUndefined({
			action: "list_prompts" as const,
			server: serverId,
			prompts: result.prompts.map((prompt) =>
				omitUndefined({
					server: serverId,
					name: prompt.name,
					title: prompt.title,
					description: compactText(prompt.description),
					arguments: prompt.arguments,
				}),
			),
			nextCursor: result.nextCursor,
		});
	}

	async getPrompt(
		serverId: string,
		name: string,
		input: McpGatewayInput,
		context: McpGatewayExecutionContext,
		signal?: AbortSignal,
	): Promise<unknown> {
		if (this.config.settings.prompts === "disabled") {
			throw new Error("MCP prompts are disabled by config");
		}
		if (context.caller !== "user" && this.config.settings.prompts !== "model") {
			throw new Error('MCP prompt content is not exposed to the model unless settings.prompts is "model"');
		}
		const args = parseArguments(input);
		const startedAt = Date.now();
		try {
			const result = await this.withServerSlot(
				this.getEnabledSupervisor(serverId),
				(supervisor) => supervisor.getPrompt(name, args, signal),
				signal,
			);
			const text = getPromptResultToText(result);
			const shaped = this.outputStore.shapeOutput(text);
			await this.writeAudit({
				callerSurface: context.surface,
				server: serverId,
				item: name,
				kind: "prompt",
				risk: "read",
				status: "completed",
				durationMs: Date.now() - startedAt,
				resultSize: byteLength(text),
				cacheId: shaped.cache?.id,
				arguments: args,
			});
			return { action: "get_prompt", server: serverId, prompt: name, ...shaped };
		} catch (error) {
			await this.writeAudit({
				callerSurface: context.surface,
				server: serverId,
				item: name,
				kind: "prompt",
				risk: "read",
				status: signal?.aborted ? "cancelled" : "failed",
				durationMs: Date.now() - startedAt,
				arguments: args,
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	async readCache(
		cacheId: string,
		input: Pick<McpGatewayInput, "cursor" | "limit" | "pointer" | "offset">,
		context: McpGatewayExecutionContext,
	): Promise<unknown> {
		const startedAt = Date.now();
		try {
			if (input.pointer !== undefined && input.cursor !== undefined) {
				throw new Error("Use offset for structured MCP cache rows, not cursor");
			}
			if (input.pointer === undefined && input.offset !== undefined) {
				throw new Error("MCP cache offset requires a JSON Pointer");
			}
			const chunk =
				input.pointer === undefined
					? this.outputStore.read(cacheId, input)
					: this.outputStore.readStructured(cacheId, input);
			await this.writeAudit({
				callerSurface: context.surface,
				server: "cache",
				item: cacheId,
				kind: "cache",
				risk: "read",
				status: "completed",
				durationMs: Date.now() - startedAt,
				resultSize: byteLength(JSON.stringify(chunk)),
				cacheId,
			});
			return { action: "read_cache", ...chunk };
		} catch (error) {
			await this.writeAudit({
				callerSurface: context.surface,
				server: "cache",
				item: cacheId,
				kind: "cache",
				risk: "read",
				status: "failed",
				durationMs: Date.now() - startedAt,
				cacheId,
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	async callTool(
		input: McpGatewayInput,
		context: McpGatewayExecutionContext,
		signal?: AbortSignal,
	): Promise<McpGatewayCallResult> {
		const serverId = requireString(input.server, "server");
		const toolName = requireString(input.tool, "tool");
		const args = parseArguments(input);
		const { result, risk, shaped } = await this.withServerSlot(
			this.getToolSupervisor(serverId),
			(supervisor) =>
				this.runToolCall(supervisor, serverId, toolName, args, context, signal, (text, raw) =>
					this.outputStore.shapeOutput(text, raw.structuredContent),
				),
			signal,
		);
		context.onCallResult?.(result);
		return {
			action: "call",
			server: serverId,
			tool: toolName,
			status: result.isError ? "failed" : "completed",
			risk,
			content: shaped.content,
			...(result.isError ? { isError: true } : {}),
			...(shaped.truncation ? { truncation: shaped.truncation } : {}),
			...(shaped.cache ? { cache: shaped.cache } : {}),
			...(shaped.cacheUnavailable ? { cacheUnavailable: true } : {}),
		};
	}

	/**
	 * Calls an MCP tool under the same server limit, checks, events, recent-call record and audit as `callTool`.
	 * Returns the result as the server sent it, without truncating it or writing it to the output store.
	 */
	async callToolRaw(
		serverId: string,
		toolName: string,
		args: Record<string, unknown>,
		context: McpGatewayExecutionContext,
		signal?: AbortSignal,
	): Promise<RawToolCallResult> {
		return this.withServerSlot(
			this.getToolSupervisor(serverId),
			(supervisor) => this.runToolCallRaw(supervisor, serverId, toolName, args, context, signal),
			signal,
		);
	}

	static {
		// A script takes its slot through its own scheduler. Read its grant profile only once admitted.
		prepareScriptToolCallImpl = (manager, serverId, toolName, args, context, signal) =>
			manager.prepareServerOperation(
				manager.getToolSupervisor(serverId),
				(supervisor) => manager.runToolCallRaw(supervisor, serverId, toolName, args, context(), signal),
				signal,
			);
	}

	private async runToolCallRaw(
		supervisor: McpServerSupervisor,
		serverId: string,
		toolName: string,
		args: Record<string, unknown>,
		context: McpGatewayExecutionContext,
		signal?: AbortSignal,
	): Promise<RawToolCallResult> {
		try {
			const { result, risk, metadataHash } = await this.runToolCall(
				supervisor,
				serverId,
				toolName,
				args,
				context,
				signal,
				() => undefined,
			);
			return { result, risk, metadataHash };
		} catch (error) {
			if (error instanceof McpToolUnavailableError && error.cause instanceof McpServerAuthRequiredError) {
				const { server, oauth } = error.cause;
				const signIn = oauth
					? `Sign in with \`volt mcp auth ${server}\`.`
					: "Set the credentials its configuration reads from the environment.";
				throw new McpToolUnavailableError(`${error.cause.message}. ${signIn}`, { cause: error.cause });
			}
			throw error;
		}
	}

	/**
	 * The call path of `callTool` and `callToolRaw`: checks the tool against fresh metadata (revalidated as a trusted
	 * read when restricted), calls it, and reports the call through events, the recent-call record, and the audit log.
	 * `shape` makes the output the caller keeps from the result's full text. A failure before the request is sent
	 * throws `McpToolUnavailableError` with the failure's message.
	 */
	private async runToolCall<S extends McpStoredOutputResult | undefined>(
		supervisor: McpServerSupervisor,
		serverId: string,
		toolName: string,
		args: Record<string, unknown>,
		context: McpGatewayExecutionContext,
		signal: AbortSignal | undefined,
		shape: (text: string, result: CallToolResult) => S,
	): Promise<{ result: CallToolResult; risk: McpRisk; metadataHash: string; shaped: S }> {
		let metadata: McpServerMetadata;
		try {
			// Every caller already holds its slot through revalidation and invocation.
			const cached = context.restrictedTrustedRead ? undefined : this.freshToolMetadata(supervisor);
			metadata = cached ?? (await supervisor.refreshMetadata(signal, TOOLS_ONLY_METADATA_REFRESH));
		} catch (error) {
			throw toolUnavailable(error);
		}
		const tool = metadata.tools.find((entry) => entry.name === toolName);
		if (!tool || !serverMatchesToolFilters(supervisor.server, tool.name)) {
			throw new McpToolUnavailableError(`MCP tool not available: ${serverId}.${toolName}`);
		}
		const risk = classifyMcpToolRisk(tool);
		if (
			context.restrictedTrustedRead &&
			(!supervisor.server.enabled ||
				!serverTrustsToolRead(supervisor.server, tool.name) ||
				tool.annotations?.readOnlyHint !== true ||
				risk !== "read")
		) {
			throw new McpToolUnavailableError(`MCP tool is not an effectively trusted read: ${serverId}.${toolName}`);
		}
		const callId = makeCallId();
		// Left out when unset: session events admit no undefined property.
		const madeBy = context.toolCallId === undefined ? {} : { toolCallId: context.toolCallId };
		const startedAt = Date.now();
		let status: McpRecentCallStatus = "completed";
		this.emit({
			type: "mcp_call_start",
			...madeBy,
			call: {
				id: callId,
				timestamp: new Date(startedAt).toISOString(),
				server: serverId,
				tool: toolName,
				risk,
				status: "started",
			},
		});
		try {
			// Connected here, so the call fails as unavailable when the server cannot be reached.
			try {
				await supervisor.connect(signal);
			} catch (error) {
				throw toolUnavailable(error);
			}
			const result = await supervisor.callTool(toolName, args, signal, (progress) =>
				this.emit({
					type: "mcp_call_update",
					...madeBy,
					call: { id: callId, server: serverId, tool: toolName },
					progress,
				}),
			);
			const text = callToolResultToText(result);
			const shaped = shape(text, result);
			status = result.isError ? "failed" : "completed";
			const outputBytes = byteLength(text);
			const recent = {
				id: callId,
				timestamp: new Date(startedAt).toISOString(),
				server: serverId,
				tool: toolName,
				risk,
				status,
				durationMs: Date.now() - startedAt,
				outputBytes,
				truncated: shaped?.truncation?.truncated ?? false,
			};
			supervisor.recordCall(recent);
			this.emit({
				type: "mcp_call_end",
				...madeBy,
				call: recent,
				...(shaped?.cache ? { cacheId: shaped.cache.id } : {}),
			});
			await this.writeAudit({
				callerSurface: context.surface,
				...parentOf(context),
				server: serverId,
				item: toolName,
				kind: "tool",
				risk,
				status,
				durationMs: recent.durationMs,
				resultSize: outputBytes,
				cacheId: shaped?.cache?.id,
				arguments: args,
			});
			return { result, risk, metadataHash: metadata.metadataHash, shaped };
		} catch (error) {
			status = signal?.aborted ? "cancelled" : "failed";
			const durationMs = Date.now() - startedAt;
			const recent = {
				id: callId,
				timestamp: new Date(startedAt).toISOString(),
				server: serverId,
				tool: toolName,
				risk,
				status,
				durationMs,
			};
			supervisor.recordCall(recent);
			this.emit({ type: "mcp_call_end", ...madeBy, call: recent });
			await this.writeAudit({
				callerSurface: context.surface,
				...parentOf(context),
				server: serverId,
				item: toolName,
				kind: "tool",
				risk,
				status,
				durationMs,
				arguments: args,
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	private isSupervisorMetadataStale(
		supervisor: McpServerSupervisor,
		metadata:
			| Pick<McpServerMetadata, "configHash" | "toolsLastSeenAt" | "resourcesLastSeenAt" | "promptsLastSeenAt">
			| undefined,
		categories: readonly McpMetadataCategory[] = ALL_METADATA_CATEGORIES,
	): boolean {
		if (!metadata) return true;
		const configHash = hashMcpServerConfig(supervisor.server);
		if (categories.some((category) => !metadataForCategory(metadata, configHash, category))) return true;
		return this.metadataCache.isStale(
			metadata,
			getServerTimeoutMs(supervisor.server, this.config.settings, "refresh"),
			categories,
		);
	}

	private freshToolMetadata(supervisor: McpServerSupervisor): McpServerMetadata | undefined {
		const cached = supervisor.cachedMetadata;
		return this.isSupervisorMetadataStale(supervisor, cached, TOOL_METADATA_CATEGORIES) ? undefined : cached;
	}

	private getInspectionSupervisor(serverId: string, restricted: boolean | undefined): McpServerSupervisor {
		const supervisor = this.getEnabledSupervisor(serverId);
		if (restricted && !serverHasTrustedToolReads(supervisor.server)) {
			throw new Error(`MCP server has no configured trusted tool reads: ${serverId}`);
		}
		return supervisor;
	}

	private async inspectTools(
		supervisor: McpServerSupervisor,
		signal: AbortSignal | undefined,
		restricted: boolean | undefined,
	): Promise<McpServerMetadata | undefined> {
		const cached = restricted ? undefined : this.freshToolMetadata(supervisor);
		if (cached) return cached;
		const metadata = (await this.refreshInspectedTools(supervisor, signal, restricted)) ?? supervisor.cachedMetadata;
		return metadataForCategory(metadata, hashMcpServerConfig(supervisor.server), "tools");
	}

	/** Return the refresh result, or undefined to read the current cache. Never catch a withdrawn wait. */
	private refreshInspectedTools(
		supervisor: McpServerSupervisor,
		signal: AbortSignal | undefined,
		restricted: boolean | undefined,
	): Promise<McpServerMetadata | undefined> {
		return this.withServerSlot(
			supervisor,
			async (server, lifetime) => {
				// Another request may have filled the cache while this one waited. Check without cloning schemas.
				if (!restricted) {
					const cached = this.metadataCache.getDiscovery(server.server.id);
					if (!this.isSupervisorMetadataStale(server, cached, TOOL_METADATA_CATEGORIES)) return undefined;
				}
				try {
					return await server.refreshMetadata(signal, TOOLS_ONLY_METADATA_REFRESH);
				} catch (error) {
					// A shared handshake can fail because a different caller aborted it.
					if (restricted || lifetime.aborted) throw error;
					return undefined;
				}
			},
			signal,
		);
	}

	private findSupervisor(serverId: string): McpServerSupervisor | undefined {
		const normalized = serverId.trim().toLowerCase();
		return this.supervisors.get(normalized) ?? this.supervisors.get(serverId);
	}

	private findServerConfig(serverId: string): McpResolvedServerConfig | undefined {
		const normalized = serverId.trim().toLowerCase();
		return this.config.servers[normalized] ?? this.config.servers[serverId];
	}

	private getSupervisor(serverId: string): McpServerSupervisor {
		const supervisor = this.findSupervisor(serverId);
		if (!supervisor) {
			throw new Error(`MCP server not found: ${serverId}`);
		}
		return supervisor;
	}

	private getEnabledSupervisor(serverId: string): McpServerSupervisor {
		this.disposal.signal.throwIfAborted();
		const supervisor = this.getSupervisor(serverId);
		if (!supervisor.server.enabled) throw new Error(`MCP server is disabled: ${supervisor.server.id}`);
		return supervisor;
	}

	private getToolSupervisor(serverId: string): McpServerSupervisor {
		try {
			return this.getEnabledSupervisor(serverId);
		} catch (error) {
			throw toolUnavailable(error);
		}
	}

	private requireOAuthSupervisor(serverId: string): McpServerSupervisor {
		const supervisor = this.getSupervisor(serverId);
		if (supervisor.server.auth?.type !== "oauth") {
			throw new Error(`MCP server does not use OAuth: ${serverId}`);
		}
		if (supervisor.server.transport === "stdio") {
			throw new Error(`MCP OAuth is only available for HTTP/SSE servers: ${serverId}`);
		}
		return supervisor;
	}

	private async writeAudit(input: {
		callerSurface: McpCallerSurface;
		parentToolCallId?: string;
		server: string;
		item: string;
		kind: "tool" | "resource" | "prompt" | "cache";
		risk: McpRisk;
		status: McpRecentCallStatus;
		durationMs?: number;
		resultSize?: number;
		cacheId?: string;
		arguments?: Record<string, unknown>;
		error?: string;
	}): Promise<void> {
		await this.auditLogger?.write({
			...input,
			workspaceId: this.workspaceId,
			sessionId: this.sessionId,
		});
	}
}
