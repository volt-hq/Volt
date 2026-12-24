import { join } from "node:path";
import type { ThinkingLevel } from "@hansjm10/volt-agent-core";
import type { Model } from "@hansjm10/volt-ai";
import { getAgentDir } from "../config.ts";
import type { SessionWorktreeDaemon } from "../daemon/session-worktree.ts";
import { canonicalizePath, resolvePath } from "../utils/paths.ts";
import { AuthStorage } from "./auth-storage.ts";
import type { SessionStartEvent, ToolDefinition } from "./extensions/index.ts";
import { GitContextProvider } from "./git-context-provider.ts";
import type { GitContextProviderFactory, GitContextProviderPool } from "./git-context-provider-pool.ts";
import type { LspServerPool } from "./lsp/server-pool.ts";
import { ModelRegistry } from "./model-registry.ts";
import type { AgentMode } from "./planning.ts";
import {
	DefaultResourceLoader,
	type DefaultResourceLoaderOptions,
	type ResourceLoader,
	type ResourceLoaderReloadOptions,
} from "./resource-loader.ts";
import { type CreateAgentSessionOptions, type CreateAgentSessionResult, createAgentSessionForRuntime } from "./sdk.ts";
import type { SessionManager } from "./session-manager.ts";
import { SettingsManager } from "./settings-manager.ts";
import type { SubagentToolManager } from "./tools/index.ts";

/**
 * Non-fatal issues collected while creating services or sessions.
 *
 * Runtime creation returns diagnostics to the caller instead of printing or
 * exiting. The app layer decides whether warnings should be shown and whether
 * errors should abort startup.
 */
export interface AgentSessionDiagnostic {
	type: "info" | "warning" | "error";
	message: string;
}

/**
 * Inputs for creating cwd-bound runtime services.
 *
 * These services are recreated whenever the effective session cwd changes.
 * CLI-provided resource paths should be resolved to absolute paths before they
 * reach this function, so later cwd switches do not reinterpret them.
 */
export interface CreateAgentSessionServicesOptions {
	/** Runtime working directory for tools and session metadata. */
	cwd: string;
	/** Project/config root for .volt resources. Defaults to cwd. */
	projectCwd?: string;
	/** Root of the tree the conversation works in: the language servers' project root. Defaults to projectCwd. */
	workRoot?: string;
	agentDir?: string;
	authStorage?: AuthStorage;
	settingsManager?: SettingsManager;
	modelRegistry?: ModelRegistry;
	profile?: string;
	extensionFlagValues?: Map<string, boolean | string>;
	resourceLoaderOptions?: Omit<DefaultResourceLoaderOptions, "cwd" | "agentDir" | "settingsManager">;
	resourceLoaderReloadOptions?: ResourceLoaderReloadOptions;
	/** Optional host-owned display name for Git context. */
	workspaceName?: string;
	/** Optional trusted local base ref for managed-worktree divergence. */
	baseRef?: string;
	/** Share the Git context provider with other sessions of the same runtime factory. */
	gitContextProviderPool?: GitContextProviderPool;
}

/**
 * Inputs for creating an AgentSession from already-created services.
 *
 * Use this after services exist and any cwd-bound model/tool/session options
 * have been resolved against those services.
 */
export interface CreateAgentSessionFromServicesOptions {
	services: AgentSessionServices;
	sessionManager: SessionManager;
	sessionStartEvent?: SessionStartEvent;
	model?: Model<any>;
	thinkingLevel?: ThinkingLevel;
	agentMode?: AgentMode;
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	tools?: string[];
	allowUnlistedExtensionTools?: CreateAgentSessionOptions["allowUnlistedExtensionTools"];
	excludeTools?: CreateAgentSessionOptions["excludeTools"];
	noTools?: CreateAgentSessionOptions["noTools"];
	customTools?: ToolDefinition[];
	extensionServicesLimits?: CreateAgentSessionOptions["extensionServicesLimits"];
	subagentToolManager?: SubagentToolManager;
	/** Share language servers with other sessions of the same runtime factory. */
	lspServerPool?: LspServerPool;
	/** The daemon's managed worktrees, which a daemon-hosted session's extensions create and list. */
	worktreeDaemon?: SessionWorktreeDaemon;
	/** Keeps the computer awake while a goal is active; without it the computer may sleep. */
	keepAwake?: (awake: boolean) => void;
}

/**
 * Coherent cwd-bound runtime services for one effective session cwd.
 *
 * This is infrastructure only. The AgentSession itself is created separately so
 * session options can be resolved against these services first.
 */
export interface AgentSessionServices {
	cwd: string;
	/** Canonical project root used by project-scoped services. */
	projectCwd: string;
	/** Root of the tree the conversation works in: the language servers' project root, in its original absolute spelling. */
	workRoot: string;
	agentDir: string;
	authStorage: AuthStorage;
	settingsManager: SettingsManager;
	modelRegistry: ModelRegistry;
	resourceLoader: ResourceLoader;
	gitContextProvider: GitContextProvider;
	/** Give up these services' hold on the provider. Disposes it unless another session shares it. */
	releaseGitContextProvider: () => void;
	/** Leases the Git context provider of a worktree the session moves its work into, from the shared pool when there is one. */
	gitContextProviderFor?: GitContextProviderFactory;
	workspaceName?: string;
	baseRef?: string;
	diagnostics: AgentSessionDiagnostic[];
}

function applyExtensionFlagValues(
	resourceLoader: ResourceLoader,
	extensionFlagValues: Map<string, boolean | string> | undefined,
): AgentSessionDiagnostic[] {
	if (!extensionFlagValues) {
		return [];
	}

	const diagnostics: AgentSessionDiagnostic[] = [];
	const extensionsResult = resourceLoader.getExtensions();
	const registeredFlags = new Map<string, { type: "boolean" | "string" }>();
	for (const extension of extensionsResult.extensions) {
		for (const [name, flag] of extension.flags) {
			registeredFlags.set(name, { type: flag.type });
		}
	}

	const unknownFlags: string[] = [];
	for (const [name, value] of extensionFlagValues) {
		const flag = registeredFlags.get(name);
		if (!flag) {
			unknownFlags.push(name);
			continue;
		}
		if (flag.type === "boolean") {
			extensionsResult.runtime.flagValues.set(name, true);
			continue;
		}
		if (typeof value === "string") {
			extensionsResult.runtime.flagValues.set(name, value);
			continue;
		}
		diagnostics.push({
			type: "error",
			message: `Extension flag "--${name}" requires a value`,
		});
	}

	if (unknownFlags.length > 0) {
		diagnostics.push({
			type: "error",
			message: `Unknown option${unknownFlags.length === 1 ? "" : "s"}: ${unknownFlags.map((name) => `--${name}`).join(", ")}`,
		});
	}

	return diagnostics;
}

/**
 * Create cwd-bound runtime services.
 *
 * Returns services plus diagnostics. It does not create an AgentSession.
 */
export async function createAgentSessionServices(
	options: CreateAgentSessionServicesOptions,
): Promise<AgentSessionServices> {
	const cwd = resolvePath(options.cwd);
	const projectCwd = canonicalizePath(resolvePath(options.projectCwd ?? cwd));
	const workRoot = resolvePath(options.workRoot ?? options.projectCwd ?? cwd);
	const agentDir = options.agentDir ? resolvePath(options.agentDir) : getAgentDir();
	const authStorage = options.authStorage ?? AuthStorage.create(join(agentDir, "auth.json"));
	const settingsManager =
		options.settingsManager ?? SettingsManager.create(projectCwd, agentDir, { profile: options.profile });
	const modelRegistry = options.modelRegistry ?? ModelRegistry.create(authStorage, join(agentDir, "models.json"));
	const resourceLoader = new DefaultResourceLoader({
		...(options.resourceLoaderOptions ?? {}),
		cwd: projectCwd,
		agentDir,
		settingsManager,
	});
	await resourceLoader.reload(options.resourceLoaderReloadOptions);
	// Fire-and-forget initial scan: session creation never waits for Git, and
	// state reads serve null until the first scan lands.
	const gitContextProviderPool = options.gitContextProviderPool;
	const gitContextLease = options.gitContextProviderPool?.acquire({
		cwd,
		workspaceName: options.workspaceName,
		baseRef: options.baseRef,
	});
	const gitContextProvider =
		gitContextLease?.provider ??
		new GitContextProvider(cwd, {
			workspaceName: options.workspaceName,
			baseRef: options.baseRef,
		});
	const releaseGitContextProvider = gitContextLease?.release ?? (() => gitContextProvider.dispose());
	void gitContextProvider.refresh();

	try {
		const diagnostics: AgentSessionDiagnostic[] = [];
		const extensionsResult = resourceLoader.getExtensions();
		for (const { name, config, extensionId } of extensionsResult.runtime.pendingProviderRegistrations) {
			try {
				modelRegistry.registerProvider(name, config);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				diagnostics.push({
					type: "error",
					message: `Extension "${extensionId}" error: ${message}`,
				});
			}
		}
		extensionsResult.runtime.pendingProviderRegistrations = [];
		diagnostics.push(...applyExtensionFlagValues(resourceLoader, options.extensionFlagValues));

		return {
			cwd,
			projectCwd,
			workRoot,
			agentDir,
			authStorage,
			settingsManager,
			modelRegistry,
			resourceLoader,
			gitContextProvider,
			releaseGitContextProvider,
			...(gitContextProviderPool === undefined
				? {}
				: {
						gitContextProviderFor: ({ cwd: worktreeCwd, baseRef }: { cwd: string; baseRef?: string }) =>
							gitContextProviderPool.acquire({
								cwd: worktreeCwd,
								workspaceName: options.workspaceName,
								baseRef,
							}),
					}),
			workspaceName: options.workspaceName,
			baseRef: options.baseRef,
			diagnostics,
		};
	} catch (error) {
		try {
			releaseGitContextProvider();
		} catch (cleanupError) {
			throw new AggregateError(
				[error, cleanupError],
				"Agent session service creation failed and its Git context provider could not be disposed",
			);
		}
		throw error;
	}
}

/**
 * Create an AgentSession from previously created services.
 *
 * This helper is intended for a `ConversationFactory` callback. The enclosing
 * host owns manager cleanup until this returns; this function therefore does
 * not close the manager on pre-session failure.
 *
 * This keeps session creation separate from service creation so callers can
 * resolve model, thinking, tools, and other session inputs against the target
 * cwd before constructing the session.
 */
export async function createAgentSessionFromServices(
	options: CreateAgentSessionFromServicesOptions,
): Promise<CreateAgentSessionResult> {
	return createAgentSessionForRuntime({
		cwd: options.services.cwd,
		projectCwd: options.services.projectCwd,
		workRoot: options.services.workRoot,
		agentDir: options.services.agentDir,
		authStorage: options.services.authStorage,
		settingsManager: options.services.settingsManager,
		modelRegistry: options.services.modelRegistry,
		resourceLoader: options.services.resourceLoader,
		gitContextProvider: options.services.gitContextProvider,
		releaseGitContextProvider: options.services.releaseGitContextProvider,
		...(options.services.gitContextProviderFor === undefined
			? {}
			: { gitContextProviderFor: options.services.gitContextProviderFor }),
		sessionManager: options.sessionManager,
		model: options.model,
		thinkingLevel: options.thinkingLevel,
		agentMode: options.agentMode,
		scopedModels: options.scopedModels,
		tools: options.tools,
		allowUnlistedExtensionTools: options.allowUnlistedExtensionTools,
		excludeTools: options.excludeTools,
		noTools: options.noTools,
		customTools: options.customTools,
		extensionServicesLimits: options.extensionServicesLimits,
		sessionStartEvent: options.sessionStartEvent,
		subagentToolManager: options.subagentToolManager,
		lspServerPool: options.lspServerPool,
		...(options.worktreeDaemon === undefined ? {} : { worktreeDaemon: options.worktreeDaemon }),
		...(options.keepAwake === undefined ? {} : { keepAwake: options.keepAwake }),
	});
}
