import { createHash } from "node:crypto";
import { join } from "node:path";
import type { AgentMessage, ConversationStreamOptions, StreamFn, ThinkingLevel } from "@hansjm10/volt-agent-core";
import {
	type ContextMessage,
	clampThinkingLevel,
	type Model,
	type PromptCacheRefresher,
	supportsFastInference,
	type ToolArgumentLimits,
} from "@hansjm10/volt-ai";
import { getAgentDir } from "../config.ts";
import type { SessionWorktreeDaemon } from "../daemon/session-worktree.ts";
import { canonicalizePath, resolvePath } from "../utils/paths.ts";
import { AgentSession, AgentSessionConstructionCleanupError } from "./agent-session.ts";
import { formatNoModelsAvailableMessage } from "./auth-guidance.ts";
import { AuthStorage } from "./auth-storage.ts";
import { DEFAULT_THINKING_LEVEL } from "./defaults.ts";
import type { ExtensionRunner, LoadExtensionsResult, SessionStartEvent, ToolDefinition } from "./extensions/index.ts";
import type { ExtensionServicesLimits } from "./extensions/services-types.ts";
import { GitContextProvider } from "./git-context-provider.ts";
import type { GitContextProviderFactory } from "./git-context-provider-pool.ts";
import { formatGoalList, GOAL_CUSTOM_TYPE, isCheckpointOfObjective, isGoalCheckpoint } from "./goal.ts";
import { MODEL_NOT_RESTORED } from "./host/host-notices.ts";
import { accountInference, type InferenceAccounting } from "./inference-accounting.ts";
import type { LspServerPool } from "./lsp/server-pool.ts";
import { McpAuditLogger } from "./mcp/audit.ts";
import { DefaultMcpClientFactory } from "./mcp/client-factory.ts";
import { loadMcpConfig } from "./mcp/config-loader.ts";
import { McpConfigWriter } from "./mcp/config-writer.ts";
import { McpManager, type McpSetup } from "./mcp/manager.ts";
import { McpMetadataCache } from "./mcp/metadata-cache.ts";
import { McpOAuthStore } from "./mcp/oauth-store.ts";
import { McpOutputStore } from "./mcp/output-store.ts";
import { convertToLlm } from "./messages.ts";
import { ModelRegistry } from "./model-registry.ts";
import { findInitialModel } from "./model-resolver.ts";
import {
	type AgentMode,
	branchPlanningState,
	formatPlanCheckpoint,
	PLAN_CHECKPOINT_CUSTOM_TYPE,
	PLAN_EXECUTION_CUSTOM_TYPE,
	type PlanningState,
	planningStateNeedsCheckpoint,
} from "./planning.ts";
import { mergeProviderAttributionHeaders } from "./provider-attribution.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import { DefaultResourceLoader } from "./resource-loader.ts";
import { seedReviewDiscussionSession } from "./review-discussions.ts";
import { getDefaultSessionDir, SessionManager } from "./session-manager.ts";
import { SettingsManager } from "./settings-manager.ts";
import { SUBAGENT_REGISTRY_TOOL_NAME } from "./subagents/tool-names.ts";
import { time } from "./timings.ts";
import {
	createBashTool,
	createCodingTools,
	createEditTool,
	createFindTool,
	createGrepTool,
	createInspectionTool,
	createLspTool,
	createLsTool,
	createReadOnlyTools,
	createReadTool,
	createSubagentRegistryTool,
	createSubagentTool,
	createWebFetchTool,
	createWebSearchTool,
	createWriteTool,
	DEFAULT_ACTIVE_TOOL_NAMES,
	type SubagentToolManager,
	withFileMutationQueue,
} from "./tools/index.ts";

function hasCanonicalPlanningMessage(
	messages: readonly AgentMessage[],
	planning: PlanningState,
	checkpoint: string,
): boolean {
	const { plan, goal } = planning;
	if (goal) {
		// A goal has no revision, and its list may go back to an earlier state, so only the newest message with a list
		// counts: a checkpoint, which the message that starts or resumes a goal is too, or the result of an update_goal
		// call that was not refused.
		const newestCheckpoint = messages.findLast(
			(message) =>
				message.role === "custom" &&
				(message.customType === PLAN_CHECKPOINT_CUSTOM_TYPE ||
					(message.customType === GOAL_CUSTOM_TYPE &&
						typeof message.content === "string" &&
						isGoalCheckpoint(message.content))),
		);
		const given = newestCheckpoint?.role === "custom" ? newestCheckpoint.content : undefined;
		if (typeof given !== "string") return false;
		const newest = messages.findLast(
			(message) =>
				message === newestCheckpoint ||
				(message.role === "toolResult" && message.toolName === "update_goal" && !message.isError),
		);
		if (newest?.role !== "toolResult") return given === checkpoint;
		// The result starts with the list, and the objective has to be in the checkpoint before it.
		return (
			newest.content[0]?.type === "text" &&
			newest.content[0].text === formatGoalList(goal) &&
			isCheckpointOfObjective(given, goal.objective)
		);
	}
	if (!plan) return true;
	return messages.some((message) => {
		if (
			message.role === "custom" &&
			(message.customType === PLAN_CHECKPOINT_CUSTOM_TYPE || message.customType === PLAN_EXECUTION_CUSTOM_TYPE)
		) {
			return typeof message.content === "string" && message.content.includes(checkpoint);
		}
		if (message.role !== "toolResult") return false;
		const details = message.details as { plan?: { id?: unknown; revision?: unknown } } | undefined;
		return details?.plan?.id === plan.id && details.plan.revision === plan.revision;
	});
}

export interface CreateAgentSessionOptions {
	/** Runtime working directory for tools and session metadata. Default: process.cwd() */
	cwd?: string;
	/** Project/config root for .volt resources. Defaults to cwd. */
	projectCwd?: string;
	/** Root of the tree the conversation works in: the language servers' project root. Defaults to projectCwd. */
	workRoot?: string;
	/** Global config directory. Default: ~/.volt/agent */
	agentDir?: string;

	/** Auth storage for credentials. Default: AuthStorage.create(agentDir/auth.json) */
	authStorage?: AuthStorage;
	/** Model registry. Default: ModelRegistry.create(authStorage, agentDir/models.json) */
	modelRegistry?: ModelRegistry;

	/** Model to use. Default: from settings, else first available */
	model?: Model<any>;
	/** Thinking level. Default: from settings, else 'medium' (clamped to model capabilities) */
	thinkingLevel?: ThinkingLevel;
	/** Tool-argument generation limits; supplied values override matching settings fields. */
	toolArgumentLimits?: ToolArgumentLimits;
	/** Initial agent workflow mode. Defaults to Build; an existing branch restores its persisted mode. */
	agentMode?: AgentMode;
	/** Models available for cycling (Ctrl+P in interactive mode) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	/**
	 * Optional default tool suppression mode when no explicit allowlist is provided.
	 *
	 * - "all": start with no tools enabled
	 * - "builtin": disable the default built-in tools (read, bash, edit, write,
	 *   web_search, and subagent when a manager is supplied) but keep extension/custom tools enabled
	 */
	noTools?: "all" | "builtin";
	/**
	 * Optional allowlist of tool names.
	 *
	 * When omitted, volt enables the default built-in tools (read, bash, edit, write,
	 * web_search, and subagent when a manager is supplied) and leaves extension/custom tools enabled
	 * unless `noTools` changes that default.
	 * When provided, only the listed tool names are enabled.
	 */
	tools?: string[];
	/** Allow extension and SDK custom tools even when they are absent from `tools`. */
	allowUnlistedExtensionTools?: boolean;
	/** Optional denylist of tool names to disable. Applies after `tools` when both are provided. */
	excludeTools?: string[];
	/** Custom tools to register (in addition to built-in tools). */
	customTools?: ToolDefinition[];
	/** Managed extension-services ceilings; supplied limits may only tighten defaults. */
	extensionServicesLimits?: Partial<ExtensionServicesLimits>;

	/** Resource loader. When omitted, DefaultResourceLoader is used. */
	resourceLoader?: ResourceLoader;

	/**
	 * Session manager. Default: SessionManager.create(cwd).
	 * Ownership transfers to createAgentSession when the call begins.
	 */
	sessionManager?: SessionManager;
	/** Shared cwd-bound Git context provider. A bounded provider is created when omitted. */
	gitContextProvider?: GitContextProvider;
	/**
	 * Called instead of disposing the supplied `gitContextProvider` when the session is
	 * disposed, e.g. to release a pooled provider. Ignored when no provider is supplied.
	 */
	releaseGitContextProvider?: () => void;
	/** Leases the Git context provider of a worktree the session moves its work into. A new provider by default. */
	gitContextProviderFor?: GitContextProviderFactory;

	/** Settings profile to apply when creating the default SettingsManager. */
	profile?: string;
	/**
	 * Whether project-local resources should be trusted when this SDK call creates
	 * trust-sensitive runtime helpers. CLI modes pass an already-resolved
	 * SettingsManager; bare SDK calls default MCP project config to untrusted.
	 */
	projectTrusted?: boolean;
	/** Settings manager. Default: SettingsManager.create(projectCwd, agentDir) */
	settingsManager?: SettingsManager;
	/** Session start event metadata for extension runtime startup. */
	sessionStartEvent?: SessionStartEvent;
	/** Optional manager enabling the built-in subagent tool when selected. */
	subagentToolManager?: SubagentToolManager;
	/**
	 * Language servers shared with other sessions created from the same pool
	 * (e.g. a session and its subagents). Each session starts its own when omitted.
	 */
	lspServerPool?: LspServerPool;
	/** The daemon's managed worktrees, which a daemon-hosted session's extensions create and list. */
	worktreeDaemon?: SessionWorktreeDaemon;
	/** Optional manager enabling the native MCP gateway tool when selected. */
	mcpManager?: McpManager;
	/**
	 * Skip MCP entirely for this session: no default MCP manager is created, no
	 * MCP servers are started, and the native MCP gateway/direct tools are
	 * unavailable. Overrides `mcpManager` when both are set. Used by isolated
	 * sessions (e.g. the built-in reviewer) that must not spin up the user's MCP
	 * servers.
	 */
	disableMcp?: boolean;
	/** Awaited host accounting sink for inference metadata, including compaction. */
	inferenceAccounting?: InferenceAccounting;
}

/** Result from createAgentSession */
export interface CreateAgentSessionResult {
	/** The created session */
	session: AgentSession;
	/** Extensions result (for UI context setup in interactive mode) */
	extensionsResult: LoadExtensionsResult;
	/** Warning if session was restored with a different model than saved */
	modelFallbackMessage?: string;
}

// Re-exports

export {
	type AgentSessionDiagnostic,
	type AgentSessionServices,
	type CreateAgentSessionFromServicesOptions,
	type CreateAgentSessionServicesOptions,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "./agent-session-services.ts";
export type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
	SlashCommandInfo,
	SlashCommandSource,
	ToolDefinition,
} from "./extensions/index.ts";
export { ClientScope } from "./host/client-scope.ts";
export {
	ConversationHost,
	type ConversationHostOptions,
	type OpenConversationOptions,
	type OpenConversationResult,
	type OpenForResult,
	PinnedConversationError,
	SessionImportFileNotFoundError,
	type WhenUnattached,
} from "./host/conversation-host.ts";
export {
	type ConversationFactory,
	type ConversationFactoryResult,
	type ConversationLifetime,
	HostedConversation,
	type SubagentRuntimeContext,
} from "./host/hosted-conversation.ts";
export { executePlan } from "./host/plan-handoff.ts";
export {
	type ForkIntentResult,
	type NewSessionIntentOptions,
	openFork,
	openImport,
	openNewSession,
	openStoredSession,
	openStoredSessionById,
	type SwitchSessionIntentOptions,
} from "./host/session-intents.ts";
export type { WorkspaceSessionSummary } from "./host/session-summaries.ts";
export type {
	ConversationTarget,
	HostClient,
	HostClientMove,
	HostedRedirect,
	RedirectTarget,
} from "./host/targets.ts";
export type { PromptTemplate } from "./prompt-templates.ts";
export type { SessionReference } from "./session-manager.ts";
export type { Skill } from "./skills.ts";
export type { Tool } from "./tools/index.ts";

export {
	withFileMutationQueue,
	// Tool factories (for custom cwd)
	createCodingTools,
	createReadOnlyTools,
	createReadTool,
	createBashTool,
	createEditTool,
	createWriteTool,
	createGrepTool,
	createFindTool,
	createLsTool,
	createInspectionTool,
	createLspTool,
	createSubagentRegistryTool,
	createSubagentTool,
	createWebFetchTool,
	createWebSearchTool,
};

// Helper Functions

function getDefaultAgentDir(): string {
	return getAgentDir();
}

/**
 * Create an AgentSession with the specified options.
 *
 * @example
 * ```typescript
 * // Minimal - uses defaults
 * const { session } = await createAgentSession();
 *
 * // With explicit model
 * import { getModel } from '@hansjm10/volt-ai';
 * const { session } = await createAgentSession({
 *   model: getModel('anthropic', 'claude-opus-4-5'),
 *   thinkingLevel: 'high',
 * });
 *
 * // Continue previous session
 * const { session, modelFallbackMessage } = await createAgentSession({
 *   continueSession: true,
 * });
 *
 * // Full control
 * const loader = new DefaultResourceLoader({
 *   cwd: process.cwd(),
 *   agentDir: getAgentDir(),
 *   settingsManager: SettingsManager.create(),
 * });
 * await loader.reload();
 * const { session } = await createAgentSession({
 *   model: myModel,
 *   tools: ["read", "bash"],
 *   resourceLoader: loader,
 *   sessionManager: SessionManager.inMemory(),
 * });
 * ```
 */
export async function createAgentSession(options: CreateAgentSessionOptions = {}): Promise<CreateAgentSessionResult> {
	let ownedSessionManager = options.sessionManager;
	try {
		return await createAgentSessionUnchecked(options, (sessionManager) => {
			ownedSessionManager = sessionManager;
		});
	} catch (error) {
		if (!ownedSessionManager) throw error;
		try {
			await ownedSessionManager.closePersistence();
		} catch (cleanupError) {
			throw new AggregateError(
				[...getSessionSetupErrors(error), cleanupError],
				"Agent session setup failed and its manager could not be closed",
			);
		}
		throw error;
	}
}

/** @internal The enclosing conversation factory's host owns manager cleanup until this returns. */
export async function createAgentSessionForRuntime(
	options: CreateAgentSessionOptions & { sessionManager: SessionManager },
): Promise<CreateAgentSessionResult> {
	return createAgentSessionUnchecked(options, () => {});
}

type SessionSetupFinalizer = () => void | Promise<void>;

class AgentSessionSetupCleanupError extends AggregateError {}

function getSessionSetupErrors(error: unknown): unknown[] {
	return error instanceof AgentSessionSetupCleanupError || error instanceof AgentSessionConstructionCleanupError
		? [...error.errors]
		: [error];
}

async function createAgentSessionUnchecked(
	options: CreateAgentSessionOptions,
	onDefaultSessionManagerCreated: (sessionManager: SessionManager) => void,
): Promise<CreateAgentSessionResult> {
	const untransferredFinalizers: SessionSetupFinalizer[] = [];
	try {
		return await createAgentSessionWithTrackedResources(
			options,
			onDefaultSessionManagerCreated,
			untransferredFinalizers,
		);
	} catch (error) {
		const cleanupErrors: unknown[] = [];
		for (const finalize of untransferredFinalizers.splice(0).reverse()) {
			try {
				await finalize();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
		}
		if (cleanupErrors.length > 0) {
			throw new AgentSessionSetupCleanupError(
				[...getSessionSetupErrors(error), ...cleanupErrors],
				"Agent session setup cleanup did not complete",
			);
		}
		throw error;
	}
}

async function createAgentSessionWithTrackedResources(
	options: CreateAgentSessionOptions,
	onDefaultSessionManagerCreated: (sessionManager: SessionManager) => void,
	untransferredFinalizers: SessionSetupFinalizer[],
): Promise<CreateAgentSessionResult> {
	const cwd = resolvePath(options.cwd ?? options.sessionManager?.getCwd() ?? process.cwd());
	const projectCwd = canonicalizePath(resolvePath(options.projectCwd ?? cwd));
	const workRoot = resolvePath(options.workRoot ?? options.projectCwd ?? cwd);
	const agentDir = options.agentDir ? resolvePath(options.agentDir) : getDefaultAgentDir();
	let resourceLoader = options.resourceLoader;

	// Use provided or create AuthStorage and ModelRegistry
	const authPath = options.agentDir ? join(agentDir, "auth.json") : undefined;
	const modelsPath = options.agentDir ? join(agentDir, "models.json") : undefined;
	const authStorage = options.authStorage ?? AuthStorage.create(authPath);
	const modelRegistry = options.modelRegistry ?? ModelRegistry.create(authStorage, modelsPath);

	const settingsManager =
		options.settingsManager ??
		SettingsManager.create(projectCwd, agentDir, {
			profile: options.profile,
			...(options.projectTrusted !== undefined ? { projectTrusted: options.projectTrusted } : {}),
		});
	let sessionManager = options.sessionManager;
	if (!sessionManager) {
		sessionManager = await SessionManager.create(cwd, getDefaultSessionDir(agentDir));
		onDefaultSessionManagerCreated(sessionManager);
	}
	await seedReviewDiscussionSession(sessionManager);

	if (!resourceLoader) {
		resourceLoader = new DefaultResourceLoader({ cwd: projectCwd, agentDir, settingsManager });
		await resourceLoader.reload();
		time("resourceLoader.reload");
	}
	const extensionsResult = resourceLoader.getExtensions();
	const pendingProviderRegistrations = extensionsResult.runtime.pendingProviderRegistrations;
	extensionsResult.runtime.pendingProviderRegistrations = [];
	for (const { name, config, extensionId } of pendingProviderRegistrations) {
		try {
			modelRegistry.registerProvider(name, config);
		} catch (error) {
			extensionsResult.errors.push({
				path: extensionsResult.extensions.find((extension) => extension.id === extensionId)?.path ?? extensionId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	// Check before startup options (such as Plan mode) add entries. A resumed branch or a
	// seeded handoff owns its Fast policy, even when off is implicit in the log.
	const freshSession = sessionManager.getOrdinal() === 0;
	let planning = branchPlanningState(sessionManager.getConversationState().planning);
	if (options.agentMode !== undefined && (planning.mode !== options.agentMode || planning.goal)) {
		// Selecting a mode drops the goal, as `setAgentMode` does.
		await sessionManager.logWriter.appendPlanningState({ mode: options.agentMode, plan: planning.plan });
		planning = branchPlanningState(sessionManager.getConversationState().planning);
	}
	if (options.sessionStartEvent?.reason !== "new" && planningStateNeedsCheckpoint(planning)) {
		const checkpoint = formatPlanCheckpoint(planning);
		const messages = sessionManager.getConversationState().context.messages;
		if (checkpoint && !hasCanonicalPlanningMessage(messages, planning, checkpoint)) {
			await sessionManager.logWriter.appendCustomMessageEntry(PLAN_CHECKPOINT_CUSTOM_TYPE, checkpoint, false);
		}
	}
	const existingSession = sessionManager.getConversationState().context;
	const existingBranch = sessionManager.getBranch();
	const hasExistingSessionState = existingBranch.length > 0;
	const isNewSession = !hasExistingSessionState || options.sessionStartEvent?.reason === "new";
	const hasThinkingEntry = existingBranch.some((entry) => entry.type === "thinking_level_change");

	let model = options.model;
	let modelFallbackMessage: string | undefined;

	// Restore branch-local model state even before the first conversation message.
	if (!model && hasExistingSessionState && existingSession.model) {
		const restoredModel = modelRegistry.find(existingSession.model.provider, existingSession.model.modelId);
		if (restoredModel && modelRegistry.hasConfiguredAuth(restoredModel)) {
			model = restoredModel;
		}
		if (!model) {
			modelFallbackMessage = `${MODEL_NOT_RESTORED} ${existingSession.model.provider}/${existingSession.model.modelId}`;
		}
	}

	// If still no model, use findInitialModel (checks settings default, then provider defaults)
	if (!model) {
		const result = await findInitialModel({
			scopedModels: options.scopedModels ?? [],
			isContinuing: !isNewSession,
			defaultProvider: settingsManager.getDefaultProvider(),
			defaultModelId: settingsManager.getDefaultModel(),
			defaultThinkingLevel: settingsManager.getDefaultThinkingLevel(),
			modelRegistry,
		});
		model = result.model;
		if (!model) {
			modelFallbackMessage = formatNoModelsAvailableMessage();
		} else if (modelFallbackMessage) {
			modelFallbackMessage += `. Using ${model.provider}/${model.id}`;
		}
	}
	if (model) {
		model = modelRegistry.find(model.provider, model.id) ?? model;
	}

	let thinkingLevel = options.thinkingLevel;

	// Restore branch-local thinking state even before the first conversation message.
	if (thinkingLevel === undefined && hasExistingSessionState) {
		thinkingLevel = hasThinkingEntry
			? existingSession.thinkingLevel
			: (settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL);
	}

	// Fall back to settings default
	if (thinkingLevel === undefined) {
		thinkingLevel = settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
	}

	// Clamp to model capabilities
	if (!model) {
		thinkingLevel = "off";
	} else {
		thinkingLevel = clampThinkingLevel(model, thinkingLevel) as ThinkingLevel;
	}

	const isSubagentRuntime = options.subagentToolManager?.isSubagentRuntime?.() === true;
	const createDefaultMcpManager = async (): Promise<McpSetup> => {
		const mcpProjectTrusted =
			options.projectTrusted ?? (options.settingsManager ? settingsManager.isProjectTrusted() : false);
		const mcpConfig = loadMcpConfig({ cwd: projectCwd, agentDir, projectTrusted: mcpProjectTrusted });
		const { diagnostics } = mcpConfig;
		if (!mcpConfig.settings.enabled || Object.keys(mcpConfig.servers).length === 0) {
			return { diagnostics };
		}
		const mcpOAuthStore = McpOAuthStore.create(agentDir);
		const manager = new McpManager({
			config: mcpConfig,
			clientFactory: new DefaultMcpClientFactory({ cwd: projectCwd, oauthStore: mcpOAuthStore }),
			metadataCache: new McpMetadataCache({ agentDir }),
			outputStore: new McpOutputStore({
				agentDir,
				maxOutputBytes: mcpConfig.settings.maxOutputBytes,
				maxOutputLines: mcpConfig.settings.maxOutputLines,
				sessionId: sessionManager.getSessionId(),
				workspaceId: projectCwd,
			}),
			auditLogger: new McpAuditLogger(agentDir),
			configWriter: new McpConfigWriter({ cwd: projectCwd, agentDir, projectTrusted: mcpProjectTrusted }),
			oauthStore: mcpOAuthStore,
			sessionId: sessionManager.getSessionId(),
			workspaceId: projectCwd,
		});
		// Subagents connect to servers on first use and build direct tools from the metadata cache
		// the parent refreshed at startup, instead of starting their own copy of every eager server.
		if (!isSubagentRuntime) {
			await manager
				.startEagerServers(undefined, {
					trustedReadsOnly: sessionManager.getConversationState().planning?.mode === "plan",
				})
				.catch(() => undefined);
		}
		return { manager, diagnostics };
	};
	const defaultMcp = options.disableMcp || options.mcpManager ? undefined : await createDefaultMcpManager();
	const mcpManager = options.disableMcp ? undefined : (options.mcpManager ?? defaultMcp?.manager);
	if (defaultMcp && mcpManager) {
		untransferredFinalizers.push(() => mcpManager.dispose());
	}

	const defaultActiveToolNames: string[] = [...DEFAULT_ACTIVE_TOOL_NAMES];
	if (options.subagentToolManager) {
		defaultActiveToolNames.push("subagent");
		if (isSubagentRuntime) {
			defaultActiveToolNames.push(SUBAGENT_REGISTRY_TOOL_NAME);
		}
	}
	if (mcpManager?.isEnabled()) {
		defaultActiveToolNames.push("mcp");
		defaultActiveToolNames.push(...mcpManager.getDirectToolCandidates().map((candidate) => candidate.directToolName));
	}
	// Status remains available even when language-server execution is disabled.
	defaultActiveToolNames.push("lsp");
	if (settingsManager.getCodeModeEnabled()) defaultActiveToolNames.push("run_code");
	const allowedToolNames = options.tools ?? (options.noTools === "all" ? [] : undefined);
	const excludedToolNames = options.excludeTools;
	const excludedToolNameSet = excludedToolNames ? new Set(excludedToolNames) : undefined;
	const initialActiveToolNames: string[] = (
		options.tools ? [...options.tools] : options.noTools ? [] : defaultActiveToolNames
	).filter(
		(name) => !excludedToolNameSet?.has(name) && (allowedToolNames === undefined || allowedToolNames.includes(name)),
	);

	// Replays can outlive the setting used at conversion. Keep the original array when the prefix is unchanged.
	const applyImagePolicy = (messages: ContextMessage[]): ContextMessage[] => {
		if (!settingsManager.getBlockImages()) return messages;
		const disabled = "Image reading is disabled.";
		let filtered: ContextMessage[] | undefined;
		for (const [index, message] of messages.entries()) {
			if (message.role === "assistant" || typeof message.content === "string") continue;
			if (!message.content.some((block) => block.type === "image")) continue;
			const content = message.content
				.map((block) => (block.type === "image" ? { type: "text" as const, text: disabled } : block))
				.filter((block, i, blocks) => block.text !== disabled || blocks[i - 1]?.text !== disabled);
			filtered ??= messages.slice();
			filtered[index] = { ...message, content };
		}
		return filtered ?? messages;
	};

	const extensionRunnerRef: { current?: ExtensionRunner } = {};

	const inferenceAccounting = options.inferenceAccounting;
	// Requests stream through the registry's client, which resolves their credentials and configured
	// headers. Stream and prompt-cache refresh requests must apply identical provider options.
	const client = modelRegistry.client;
	// Volt reads its environment switches here and passes them to ai as request options.
	const requestDiagnostics = process.env.VOLT_CODEX_REQUEST_DIAGNOSTICS === "1";
	// The client merges the model's configured headers under the request's own. Attribution defaults
	// apply only to header names that configuration leaves unset.
	const providerRequestHeaders = (
		model: Parameters<StreamFn>[0],
		options: Parameters<StreamFn>[2],
	): Record<string, string> | undefined => {
		const configured = new Set(modelRegistry.getConfiguredHeaderNames(model));
		const attribution = Object.entries(
			mergeProviderAttributionHeaders(model, settingsManager, options?.sessionId) ?? {},
		).filter(([name]) => !configured.has(name));
		return attribution.length > 0 || options?.headers
			? { ...Object.fromEntries(attribution), ...options?.headers }
			: undefined;
	};
	const providerRequestOptions = (
		model: Parameters<StreamFn>[0],
		options: Parameters<StreamFn>[2],
	): NonNullable<Parameters<StreamFn>[2]> => {
		// Give Codex an opaque project scope, not a path or a replacement conversation ID.
		const useWorkspaceCache =
			model.provider === "openai-codex" &&
			model.api === "openai-codex-responses" &&
			modelRegistry.isUsingOAuth(model);
		const providerRetrySettings = settingsManager.getProviderRetrySettings();
		const httpIdleTimeoutMs = settingsManager.getHttpIdleTimeoutMs();
		// SDKs treat timeout=0 as 0ms (immediate timeout), not "no timeout".
		// Use max int32 to effectively disable the timeout.
		const effectiveTimeoutMs = httpIdleTimeoutMs === 0 ? 2147483647 : httpIdleTimeoutMs;
		return {
			...options,
			timeoutMs: options?.timeoutMs ?? providerRetrySettings.timeoutMs ?? effectiveTimeoutMs,
			websocketConnectTimeoutMs:
				options?.websocketConnectTimeoutMs ?? settingsManager.getWebSocketConnectTimeoutMs(),
			toolArgumentLimits: { ...settingsManager.getToolArgumentLimits(), ...options?.toolArgumentLimits },
			maxRetries: options?.maxRetries ?? providerRetrySettings.maxRetries,
			maxRetryDelayMs: options?.maxRetryDelayMs ?? providerRetrySettings.maxRetryDelayMs,
			headers: providerRequestHeaders(model, options),
			...(useWorkspaceCache
				? {
						metadata: {
							...options?.metadata,
							codexCacheWorkspace: createHash("sha256").update(projectCwd).digest("hex"),
						},
					}
				: {}),
			requestDiagnostics: options?.requestDiagnostics ?? requestDiagnostics,
		};
	};
	// Conversation records only the latest turn request, just before dispatch. A late policy change
	// can make that snapshot unsafe to replay even if images are allowed again by refresh time.
	let recordedPrefixDispatched = false;
	const streamFn: StreamFn = (model, context, options) => {
		const requestOptions = providerRequestOptions(model, options);
		const dispatch = (signal: AbortSignal | undefined) => {
			// Accounting may have waited since conversion, even for the first request.
			const messages = applyImagePolicy(context.messages);
			if (session.operation === "turn" && !session.isCompacting) {
				recordedPrefixDispatched = messages === context.messages;
			}
			return client.streamSimple(model, messages === context.messages ? context : { ...context, messages }, {
				...requestOptions,
				signal,
			});
		};
		return inferenceAccounting
			? accountInference(model, dispatch, inferenceAccounting, options?.signal)
			: dispatch(options?.signal);
	};
	// Accounted sessions report every provider request to their sink; refreshes bypass it, so they stay off.
	const promptCacheRefresh: PromptCacheRefresher | undefined = inferenceAccounting
		? undefined
		: {
				supportsPromptCacheRefresh: (model, options) =>
					recordedPrefixDispatched && client.supportsPromptCacheRefresh(model, options),
				async refreshPromptCache(model, context, options) {
					if (!recordedPrefixDispatched || applyImagePolicy(context.messages) !== context.messages) {
						return { status: "unsupported", reason: "Image policy would replay a different prefix" };
					}
					return client.refreshPromptCache(model, context, providerRequestOptions(model, options));
				},
			};
	const transport = settingsManager.getTransport();
	// Fast mode comes from the session log.
	const streamOptions: ConversationStreamOptions = {
		...(settingsManager.getPromptCacheRetention() === "long" ? { cacheRetention: "long" } : {}),
		...(transport === undefined ? {} : { transport }),
		thinkingBudgets: settingsManager.getThinkingBudgets(),
		...(options.toolArgumentLimits === undefined ? {} : { toolArgumentLimits: { ...options.toolArgumentLimits } }),
		maxRetryDelayMs: settingsManager.getProviderRetrySettings().maxRetryDelayMs,
	};
	// Persist explicit startup overrides and fill any policy dimensions that were
	// absent from setup-only sessions (for example a pre-seeded Fast policy).
	// A model the branch already names needs no second entry.
	if (
		model &&
		(options.model !== undefined || existingSession.model === null) &&
		(existingSession.model?.provider !== model.provider || existingSession.model.modelId !== model.id)
	) {
		await sessionManager.logWriter.appendModelChange(model.provider, model.id);
	}
	if (options.thinkingLevel !== undefined || !hasThinkingEntry) {
		await sessionManager.logWriter.appendThinkingLevelChange(thinkingLevel);
	}
	if (
		freshSession &&
		!isSubagentRuntime &&
		settingsManager.getDefaultFastMode() &&
		model &&
		supportsFastInference(model)
	) {
		await sessionManager.logWriter.appendFastModeChange(true);
	}

	const gitContextProvider = options.gitContextProvider ?? new GitContextProvider(cwd);
	if (options.gitContextProvider === undefined) {
		untransferredFinalizers.push(() => gitContextProvider.dispose());
		void gitContextProvider.refresh();
	}
	// The session commits the selected model when the branch names another, such as a fallback for an unavailable one.
	const session = await AgentSession.create({
		sessionManager,
		...(model === undefined ? {} : { model }),
		thinkingLevel,
		streamFn,
		...(promptCacheRefresh === undefined ? {} : { promptCacheRefresh }),
		convertToLlm: (messages) => applyImagePolicy(convertToLlm(messages)),
		streamOptions,
		steeringMode: settingsManager.getSteeringMode(),
		followUpMode: settingsManager.getFollowUpMode(),
		settingsManager,
		gitContextProvider,
		...(options.gitContextProvider === undefined || options.releaseGitContextProvider === undefined
			? {}
			: { releaseGitContextProvider: options.releaseGitContextProvider }),
		...(options.gitContextProviderFor === undefined ? {} : { gitContextProviderFor: options.gitContextProviderFor }),
		cwd,
		workRoot,
		agentDir,
		scopedModels: options.scopedModels,
		resourceLoader,
		customTools: options.customTools,
		extensionServicesLimits: options.extensionServicesLimits,
		modelRegistry,
		initialActiveToolNames,
		allowedToolNames,
		allowUnlistedExtensionTools: options.allowUnlistedExtensionTools,
		excludedToolNames,
		extensionRunnerRef,
		sessionStartEvent: options.sessionStartEvent,
		subagentToolManager: options.subagentToolManager,
		lspServerPool: options.lspServerPool,
		...(options.worktreeDaemon === undefined ? {} : { worktreeDaemon: options.worktreeDaemon }),
		mcpManager,
		mcpDiagnostics: defaultMcp?.diagnostics,
		mcpManagerFactory: defaultMcp ? createDefaultMcpManager : undefined,
		createSession: createAgentSession,
	});
	untransferredFinalizers.length = 0;
	return {
		session,
		extensionsResult,
		modelFallbackMessage,
	};
}
