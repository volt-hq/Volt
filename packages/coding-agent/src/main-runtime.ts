/** In-process conversations for print, JSON, RPC, extension-aware help and model listing. */
import chalk from "chalk";
import { buildSessionOptions, resolveCliPaths } from "./cli/agent-options.ts";
import { type Args, type Mode, printHelp } from "./cli/args.ts";
import { listModels } from "./cli/list-models.ts";
import { createProjectTrustContext } from "./cli/project-trust.ts";
import { selectSession } from "./cli/session-picker.ts";
import {
	collectSettingsDiagnostics,
	hasExplicitSessionDir,
	isTruthyEnvFlag,
	prepareInitialMessage,
	promptConfirm,
	reportDiagnostics,
	resolveSessionDir,
	type StartupContext,
	unreadSettings,
} from "./cli/startup.ts";
import {
	type AgentSessionDiagnostic,
	type AgentSessionServices,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "./core/agent-session-services.ts";
import { formatNoModelsAvailableMessage } from "./core/auth-guidance.ts";
import { AuthStorage } from "./core/auth-storage.ts";
import type { ExtensionDefinition, ExtensionMode, LoadExtensionsResult } from "./core/extensions/types.ts";
import { GitContextProviderPool } from "./core/git-context-provider-pool.ts";
import { ConversationHost } from "./core/host/conversation-host.ts";
import type { ConversationFactory } from "./core/host/hosted-conversation.ts";
import { applyHttpProxySettings, configureHttpDispatcher } from "./core/http-dispatcher.ts";
import { LspServerPool } from "./core/lsp/server-pool.ts";
import { resolveModelScope } from "./core/model-resolver.ts";
import { restoreStdout } from "./core/output-guard.ts";
import { type AppMode, resolveConversationProject, resolveProjectTrusted } from "./core/project-trust.ts";
import { DefaultResourceLoader } from "./core/resource-loader.ts";
import { getMissingSessionCwdIssue, MissingSessionCwdError } from "./core/session-cwd.ts";
import { findLocalSessionByExactId, type ResolvedSession, resolveSessionArgument } from "./core/session-lookup.ts";
import { SessionManager } from "./core/session-manager.ts";
import { SessionStoreError } from "./core/session-store/index.ts";
import { type DefaultProjectTrust, SettingsManager } from "./core/settings-manager.ts";
import { SubagentManager } from "./core/subagents/index.ts";
import { initTheme, stopThemeWatcher } from "./core/theme/state.ts";
import { printTimings, time } from "./core/timings.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "./core/trust-manager.ts";
import { closeLocalSessionManager, restoreLocalSessionWorktree } from "./daemon/session-worktree.ts";
import { runPrintMode } from "./modes/print-mode.ts";
import { runRpcMode } from "./modes/rpc/rpc-mode.ts";
import { resolvePath } from "./utils/paths.ts";

/**
 * Read all content from piped stdin.
 * Returns undefined if stdin is a TTY (interactive terminal).
 */
async function readPipedStdin(): Promise<string | undefined> {
	// If stdin is a TTY, we're running interactively - don't read stdin
	if (process.stdin.isTTY) {
		return undefined;
	}

	return new Promise((resolve) => {
		let data = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => {
			data += chunk;
		});
		process.stdin.on("end", () => {
			resolve(data.trim() || undefined);
		});
		process.stdin.resume();
	});
}

/** The trust facts of the project a conversation in `cwd` loads, before any hook decides it. */
interface ProjectTrustState {
	readonly projectCwd: string;
	readonly trustPath: string | undefined;
	readonly trustOverride: boolean | undefined;
	readonly hasTrustRequiringResources: boolean;
	readonly cachedProjectTrust: boolean | undefined;
	readonly shouldResolveProjectTrust: boolean;
	readonly projectTrusted: boolean;
}

function resolveProjectTrustState(
	agentDir: string,
	cwd: string,
	requestedTrustOverride: boolean | undefined,
	trustStore: ProjectTrustStore,
	projectTrustByCwd: ReadonlyMap<string, boolean>,
): ProjectTrustState {
	const { projectCwd, trustPath } = resolveConversationProject(agentDir, cwd);
	const trustOverride = trustPath === undefined && requestedTrustOverride ? undefined : requestedTrustOverride;
	const cachedProjectTrust = trustPath === undefined ? undefined : projectTrustByCwd.get(trustPath);
	const hasTrustRequiringResources = hasTrustRequiringProjectResources(projectCwd);
	const shouldResolveProjectTrust =
		trustOverride === undefined &&
		cachedProjectTrust === undefined &&
		hasTrustRequiringResources &&
		trustPath !== undefined;
	const projectTrusted = shouldResolveProjectTrust
		? false
		: (cachedProjectTrust ??
			trustOverride ??
			(!hasTrustRequiringResources || (trustPath !== undefined && trustStore.get(trustPath) === true)));
	return {
		projectCwd,
		trustPath,
		trustOverride,
		hasTrustRequiringResources,
		cachedProjectTrust,
		shouldResolveProjectTrust,
		projectTrusted,
	};
}

function buildResourceLoaderOptions(parsed: Args, cwd: string, extensionFactories: ExtensionDefinition[] | undefined) {
	return {
		additionalExtensionPaths: resolveCliPaths(cwd, parsed.extensions),
		additionalSkillPaths: resolveCliPaths(cwd, parsed.skills),
		additionalPromptTemplatePaths: resolveCliPaths(cwd, parsed.promptTemplates),
		additionalThemePaths: resolveCliPaths(cwd, parsed.themes),
		noExtensions: parsed.noExtensions,
		noSkills: parsed.noSkills,
		noPromptTemplates: parsed.noPromptTemplates,
		noThemes: parsed.noThemes,
		noContextFiles: parsed.noContextFiles,
		systemPrompt: parsed.systemPrompt,
		appendSystemPrompt: parsed.appendSystemPrompt,
		extensionFactories,
	};
}

/**
 * The trust of the project a `--resume`/`--session`/`--fork` lookup starts
 * in, decided without loading the project's packages or resources: only the
 * user/global/CLI extensions whose `project_trust` hooks may decide it, then
 * the project's settings when it is trusted. The target session's cwd is not
 * known until the lookup, so its own runtime resolves its trust later.
 */
interface LookupTrustPreflight {
	readonly settingsManager: SettingsManager;
	readonly projectCwd: string;
	readonly trustPath: string | undefined;
	readonly projectTrusted: boolean;
}

async function preflightLookupProjectTrust(options: {
	cwd: string;
	agentDir: string;
	profile: string | undefined;
	trustOverride: boolean | undefined;
	trustStore: ProjectTrustStore;
	projectTrustByCwd: Map<string, boolean>;
	defaultProjectTrust: DefaultProjectTrust;
	resourceLoaderOptions: ReturnType<typeof buildResourceLoaderOptions>;
	trustPromptMode: AppMode;
	trustContextSettingsManager: SettingsManager;
	onExtensionError: (message: string) => void;
}): Promise<LookupTrustPreflight> {
	const state = resolveProjectTrustState(
		options.agentDir,
		options.cwd,
		options.trustOverride,
		options.trustStore,
		options.projectTrustByCwd,
	);
	const settingsManager = SettingsManager.create(state.projectCwd, options.agentDir, {
		projectTrusted: state.projectTrusted,
		profile: options.profile,
	});
	if (!state.shouldResolveProjectTrust || state.trustPath === undefined) {
		return {
			settingsManager,
			projectCwd: state.projectCwd,
			trustPath: state.trustPath,
			projectTrusted: state.projectTrusted,
		};
	}
	const trustPath = state.trustPath;
	const resourceLoader = new DefaultResourceLoader({
		...options.resourceLoaderOptions,
		cwd: state.projectCwd,
		agentDir: options.agentDir,
		settingsManager,
	});
	const extensionsResult = await resourceLoader.loadProjectTrustExtensions();
	const projectTrusted = await resolveProjectTrusted({
		cwd: trustPath,
		resourcesCwd: state.projectCwd,
		trustStore: options.trustStore,
		trustOverride: state.trustOverride,
		defaultProjectTrust: options.defaultProjectTrust,
		extensionsResult,
		projectTrustContext: createProjectTrustContext({
			cwd: trustPath,
			mode: options.trustPromptMode,
			settingsManager: options.trustContextSettingsManager,
			hasUI: options.trustPromptMode === "interactive",
		}),
		onExtensionError: options.onExtensionError,
	});
	// The runtime of a conversation in this project reuses the hook-aware decision.
	options.projectTrustByCwd.set(trustPath, projectTrusted);
	settingsManager.setProjectTrusted(projectTrusted);
	return { settingsManager, projectCwd: state.projectCwd, trustPath, projectTrusted };
}

/**
 * The cwd-bound services of a new/`--continue`/`--session-id conversation,
 * created before its session manager so a trusted project's `sessionDir`
 * decides where that session is stored. The initial runtime reuses them when
 * it resolves to the same cwd, project, trust path, and profile.
 */
interface SessionServicesPreflight {
	readonly services: AgentSessionServices;
	readonly cwd: string;
	readonly projectCwd: string;
	readonly trustPath: string | undefined;
	readonly profile: string | undefined;
	readonly diagnostics: AgentSessionDiagnostic[];
}

async function preflightSessionServices(options: {
	cwd: string;
	agentDir: string;
	profile: string | undefined;
	trustOverride: boolean | undefined;
	trustStore: ProjectTrustStore;
	projectTrustByCwd: Map<string, boolean>;
	defaultProjectTrust: DefaultProjectTrust;
	authStorage: AuthStorage;
	gitContextProviderPool: GitContextProviderPool;
	extensionFlagValues: Map<string, boolean | string>;
	resourceLoaderOptions: ReturnType<typeof buildResourceLoaderOptions>;
	trustPromptMode: AppMode;
	trustContextSettingsManager: SettingsManager;
}): Promise<SessionServicesPreflight> {
	const state = resolveProjectTrustState(
		options.agentDir,
		options.cwd,
		options.trustOverride,
		options.trustStore,
		options.projectTrustByCwd,
	);
	const diagnostics: AgentSessionDiagnostic[] = [];
	const trustPath = state.trustPath;
	const resolveProjectTrust =
		state.shouldResolveProjectTrust && trustPath !== undefined
			? async ({ extensionsResult }: { extensionsResult: LoadExtensionsResult }): Promise<boolean> => {
					const trusted = await resolveProjectTrusted({
						cwd: trustPath,
						resourcesCwd: state.projectCwd,
						trustStore: options.trustStore,
						trustOverride: state.trustOverride,
						defaultProjectTrust: options.defaultProjectTrust,
						extensionsResult,
						projectTrustContext: createProjectTrustContext({
							cwd: trustPath,
							mode: options.trustPromptMode,
							settingsManager: options.trustContextSettingsManager,
							hasUI: options.trustPromptMode === "interactive",
						}),
						onExtensionError: (message) => diagnostics.push({ type: "warning", message }),
					});
					options.projectTrustByCwd.set(trustPath, trusted);
					return trusted;
				}
			: undefined;
	const settingsManager = SettingsManager.create(state.projectCwd, options.agentDir, {
		projectTrusted: state.projectTrusted,
		profile: options.profile,
	});
	const services = await createAgentSessionServices({
		cwd: options.cwd,
		projectCwd: state.projectCwd,
		workRoot: options.cwd,
		agentDir: options.agentDir,
		authStorage: options.authStorage,
		settingsManager,
		gitContextProviderPool: options.gitContextProviderPool,
		extensionFlagValues: options.extensionFlagValues,
		resourceLoaderReloadOptions: resolveProjectTrust ? { resolveProjectTrust } : undefined,
		resourceLoaderOptions: options.resourceLoaderOptions,
	});
	return {
		services,
		cwd: services.cwd,
		projectCwd: state.projectCwd,
		trustPath,
		profile: options.profile,
		diagnostics,
	};
}

function canReuseSessionServicesPreflight(
	preflight: SessionServicesPreflight,
	cwd: string,
	state: ProjectTrustState,
	profile: string | undefined,
): boolean {
	return (
		preflight.cwd === resolvePath(cwd) &&
		preflight.projectCwd === state.projectCwd &&
		preflight.trustPath === state.trustPath &&
		preflight.profile === profile
	);
}

function releaseSessionServicesPreflight(preflight: SessionServicesPreflight): void {
	preflight.services.releaseGitContextProvider();
}

function toPrintOutputMode(appMode: AppMode): Exclude<Mode, "rpc"> {
	return appMode === "json" ? "json" : "text";
}

/** The mode the CLI's conversations bind their extensions in (`ctx.mode`): the TUI's host is an RPC host of its client. */
function toExtensionMode(appMode: AppMode): ExtensionMode {
	return appMode === "interactive" || appMode === "rpc" ? "rpc" : appMode === "json" ? "json" : "print";
}

function forkSession(
	source: Extract<ResolvedSession, { type: "path" | "local" | "global" }>,
	cwd: string,
	sessionDir?: string,
	sessionId?: string,
): Promise<SessionManager> {
	return source.type === "path"
		? SessionManager.importFromJsonl(source.path, cwd, sessionDir, { id: sessionId })
		: SessionManager.forkFrom(source.ref, cwd, sessionDir, { id: sessionId });
}

async function createSessionManager(
	parsed: Args,
	cwd: string,
	sessionDir: string | undefined,
	settingsManager: SettingsManager,
): Promise<SessionManager> {
	if (parsed.noSession || parsed.help || parsed.listModels !== undefined) {
		return SessionManager.inMemory(cwd);
	}

	if (parsed.fork) {
		if (parsed.sessionId) {
			const existingTarget = await findLocalSessionByExactId(parsed.sessionId, cwd, sessionDir);
			if (existingTarget) {
				console.error(chalk.red(`Session already exists with id '${parsed.sessionId}'`));
				process.exit(1);
			}
		}

		const resolved = await resolveSessionArgument(parsed.fork, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
			case "global":
				return forkSession(resolved, cwd, sessionDir, parsed.sessionId);

			case "not_found":
				console.error(chalk.red(`No session found matching '${resolved.arg}'`));
				process.exit(1);
		}
	}

	if (parsed.session) {
		const resolved = await resolveSessionArgument(parsed.session, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
				return SessionManager.importFromJsonl(resolved.path, undefined, sessionDir);

			case "local":
				return SessionManager.open(resolved.ref);

			case "global": {
				// Input that has ended never answers the question, and piped input is no answer to it.
				if (!process.stdin.isTTY) {
					const { sessionId } = resolved.ref;
					throw new Error(
						`Session '${sessionId}' is stored for another directory (${resolved.cwd}); run Volt there to continue it, or use --fork ${sessionId} to copy it here`,
					);
				}
				console.log(chalk.yellow(`Session found in different project: ${resolved.cwd}`));
				const shouldFork = await promptConfirm("Fork this session into current directory?");
				if (!shouldFork) {
					console.log(chalk.dim("Aborted."));
					process.exit(0);
				}
				return forkSession(resolved, cwd, sessionDir);
			}

			case "not_found":
				console.error(chalk.red(`No session found matching '${resolved.arg}'`));
				process.exit(1);
		}
	}

	if (parsed.resume) {
		if (!process.stdin.isTTY) {
			throw new Error(
				"Picking a session needs a terminal; use --session <id> to continue one, or -c for the latest one of this directory",
			);
		}
		initTheme(settingsManager.getTheme(), true);
		try {
			const selectedRef = await selectSession(
				(onProgress, query) =>
					query ? SessionManager.search(cwd, query, sessionDir) : SessionManager.list(cwd, sessionDir, onProgress),
				(onProgress, query) =>
					query ? SessionManager.searchAll(query, sessionDir) : SessionManager.listAll(sessionDir, onProgress),
				settingsManager.getScratchRoot(),
				cwd,
			);
			if (!selectedRef) {
				console.log(chalk.dim("No session selected"));
				process.exit(0);
			}
			return SessionManager.open(selectedRef);
		} finally {
			stopThemeWatcher();
		}
	}

	if (parsed.continue) {
		const latest = await SessionManager.findContinuation(cwd, sessionDir);
		return latest ? SessionManager.open(latest) : SessionManager.create(cwd, sessionDir);
	}

	if (parsed.sessionId) {
		const existingSession = await findLocalSessionByExactId(parsed.sessionId, cwd, sessionDir);
		if (existingSession) {
			return SessionManager.open(existingSession.ref);
		}
	}

	try {
		return await SessionManager.create(cwd, sessionDir, { id: parsed.sessionId });
	} catch (error) {
		// The store holds that id for another directory: a session never moves between directories.
		if (parsed.sessionId && error instanceof SessionStoreError && error.code === "session_already_exists") {
			console.error(
				chalk.red(`Session '${parsed.sessionId}' already exists for another directory; choose another id`),
			);
			process.exit(1);
		}
		throw error;
	}
}

async function throwAfterClosingSessionManager(
	manager: SessionManager,
	error: unknown,
	message: string,
): Promise<never> {
	try {
		await closeLocalSessionManager(manager);
	} catch (closeError) {
		throw new AggregateError([error, closeError], message);
	}
	throw error;
}

class CliSessionManagerOwner {
	private manager: SessionManager | undefined;

	constructor(manager: SessionManager) {
		this.manager = manager;
	}

	get current(): SessionManager {
		if (!this.manager) throw new Error("CLI session manager ownership has already transferred");
		return this.manager;
	}

	private release(): SessionManager | undefined {
		const manager = this.manager;
		this.manager = undefined;
		return manager;
	}

	async close(): Promise<void> {
		const manager = this.release();
		if (manager) await closeLocalSessionManager(manager);
	}

	async fail(error: unknown, message: string): Promise<never> {
		const manager = this.release();
		if (!manager) throw error;
		return throwAfterClosingSessionManager(manager, error, message);
	}

	transfer(): SessionManager {
		const manager = this.release();
		if (!manager) throw new Error("CLI session manager ownership has already transferred");
		return manager;
	}
}

/** Run `operation`, then close the host's conversations unless the operation handed them to a mode. */
async function runWithOwnedConversationHost(
	host: ConversationHost,
	operation: (transferRuntime: () => void) => Promise<void>,
): Promise<void> {
	let runtimeOwned = true;
	let operationError: unknown;
	let operationFailed = false;
	try {
		await operation(() => {
			runtimeOwned = false;
		});
	} catch (error) {
		operationFailed = true;
		operationError = error;
	}

	let cleanupError: unknown;
	let cleanupFailed = false;
	if (runtimeOwned) {
		try {
			await host.dispose();
		} catch (error) {
			cleanupFailed = true;
			cleanupError = error;
		}
	}
	if (operationFailed && cleanupFailed) {
		throw new AggregateError([operationError, cleanupError], "CLI runtime setup failed and cleanup did not complete");
	}
	if (operationFailed) throw operationError;
	if (cleanupFailed) throw cleanupError;
}

export async function runInProcess(parsed: Args, appMode: AppMode, context: StartupContext): Promise<void> {
	const { cwd, agentDir, startupSettingsManager, requestedProfile, requestedSessionName, extensionFactories } =
		context;
	const sessionDir = resolveSessionDir(parsed, startupSettingsManager);
	const trustStore = new ProjectTrustStore(agentDir);
	const projectTrustByCwd = new Map<string, boolean>();
	const trustPromptMode: AppMode = parsed.help || parsed.listModels !== undefined ? "print" : appMode;
	const resourceLoaderOptions = buildResourceLoaderOptions(parsed, cwd, extensionFactories);
	// Every session this factory creates (root, subagents, replacements) shares language servers
	// and, per cwd, Git context tracking.
	const lspServerPool = new LspServerPool();
	const gitContextProviderPool = new GitContextProviderPool();
	let authStorage: AuthStorage;
	try {
		authStorage = AuthStorage.create();
	} catch (error) {
		console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
		process.exitCode = 1;
		return;
	}

	// Decide the final runtime cwd before creating cwd-bound runtime services.
	// --session and --resume may select a session from another project, so project-local
	// settings, resources, provider registrations, and models must be resolved only after
	// the target session cwd is known. The startup-cwd settings manager is used only for
	// sessionDir lookup during session selection.
	let effectiveSessionDir = sessionDir;
	let sessionServicesPreflight: SessionServicesPreflight | undefined;
	const startupTrustDiagnostics: AgentSessionDiagnostic[] = [];
	const shouldPreflightSessionDir =
		!hasExplicitSessionDir(parsed) && !parsed.noSession && !parsed.help && parsed.listModels === undefined;
	if (shouldPreflightSessionDir) {
		if (parsed.resume || parsed.session || parsed.fork) {
			const lookup = await preflightLookupProjectTrust({
				cwd,
				agentDir,
				profile: requestedProfile,
				trustOverride: parsed.projectTrustOverride,
				trustStore,
				projectTrustByCwd,
				defaultProjectTrust: startupSettingsManager.getDefaultProjectTrust(),
				resourceLoaderOptions,
				trustPromptMode,
				trustContextSettingsManager: startupSettingsManager,
				onExtensionError: (message) => startupTrustDiagnostics.push({ type: "warning", message }),
			});
			effectiveSessionDir = resolveSessionDir(parsed, lookup.settingsManager);
		} else {
			sessionServicesPreflight = await preflightSessionServices({
				cwd,
				agentDir,
				profile: requestedProfile,
				trustOverride: parsed.projectTrustOverride,
				trustStore,
				projectTrustByCwd,
				defaultProjectTrust: startupSettingsManager.getDefaultProjectTrust(),
				authStorage,
				gitContextProviderPool,
				extensionFlagValues: parsed.unknownFlags,
				resourceLoaderOptions,
				trustPromptMode,
				trustContextSettingsManager: startupSettingsManager,
			});
			effectiveSessionDir = resolveSessionDir(parsed, sessionServicesPreflight.services.settingsManager);
		}
	}

	let initialSessionManager: SessionManager;
	try {
		initialSessionManager = await createSessionManager(parsed, cwd, effectiveSessionDir, startupSettingsManager);
	} catch (error) {
		if (sessionServicesPreflight) releaseSessionServicesPreflight(sessionServicesPreflight);
		console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
		process.exit(1);
	}
	// From this point until the host opens the startup conversation, this is the sole
	// owner/finalizer for the acquired manager; transfer relinquishes it to the host's open.
	const sessionManagerOwner = new CliSessionManagerOwner(initialSessionManager);
	let missingSessionCwdIssue: ReturnType<typeof getMissingSessionCwdIssue>;
	try {
		await restoreLocalSessionWorktree(sessionManagerOwner.current, agentDir);
		missingSessionCwdIssue = getMissingSessionCwdIssue(sessionManagerOwner.current, cwd);
	} catch (error) {
		if (sessionServicesPreflight) releaseSessionServicesPreflight(sessionServicesPreflight);
		return await sessionManagerOwner.fail(error, "Session cwd validation failed and its manager could not be closed");
	}
	if (missingSessionCwdIssue) {
		const error = new MissingSessionCwdError(missingSessionCwdIssue);
		if (sessionServicesPreflight) releaseSessionServicesPreflight(sessionServicesPreflight);
		try {
			await sessionManagerOwner.close();
		} catch (closeError) {
			throw new AggregateError([error, closeError], "Invalid session cwd and manager close both failed");
		}
		console.error(chalk.red(error.message));
		process.exitCode = 1;
		return;
	}
	// Leave a new log empty until the SDK applies startup defaults. Rename existing sessions before model validation.
	const deferSessionName = sessionManagerOwner.current.getOrdinal() === 0;
	if (requestedSessionName && !deferSessionName) {
		try {
			await sessionManagerOwner.current.logWriter.appendSessionInfo(requestedSessionName);
		} catch (error) {
			if (sessionServicesPreflight) releaseSessionServicesPreflight(sessionServicesPreflight);
			return await sessionManagerOwner.fail(error, "Session naming failed and its manager could not be closed");
		}
	}
	time("createSessionManager");

	let sessionCwd: string;
	try {
		sessionCwd = sessionManagerOwner.current.getCwd();
	} catch (error) {
		if (sessionServicesPreflight) releaseSessionServicesPreflight(sessionServicesPreflight);
		return await sessionManagerOwner.fail(
			error,
			"Session startup preparation failed and its manager could not be closed",
		);
	}
	const createRuntime: ConversationFactory = async (runtimeOptions) => {
		const { cwd, agentDir, sessionManager, sessionStartEvent, projectTrustContext, subagentContext } = runtimeOptions;
		const runtimeProfile = Object.hasOwn(runtimeOptions, "profile") ? runtimeOptions.profile : requestedProfile;
		const isInitialRuntime = sessionStartEvent === undefined;
		const projectTrustDiagnostics: AgentSessionDiagnostic[] = [];
		// The conversation's project, as the daemon's workers resolve it (worktrees-design §5.2.1): a managed
		// worktree checkout takes its trust from its workspace, so prompts and trust.json entries never target a
		// path under ~/.volt/agent/worktrees, and a pull request review checkout loads its project there too.
		// A checkout the daemon has no record of has no trust path: it runs untrusted, whatever `--approve` says,
		// rather than prompting for (or persisting) the worktree path.
		const trustState = resolveProjectTrustState(
			agentDir,
			runtimeOptions.projectCwd ?? cwd,
			parsed.projectTrustOverride,
			trustStore,
			projectTrustByCwd,
		);
		const { projectCwd, trustPath, trustOverride, shouldResolveProjectTrust } = trustState;
		let services: AgentSessionServices;
		let preflightDiagnostics: AgentSessionDiagnostic[] = [];
		const preflight = isInitialRuntime ? sessionServicesPreflight : undefined;
		if (preflight && canReuseSessionServicesPreflight(preflight, cwd, trustState, runtimeProfile)) {
			services = preflight.services;
			preflightDiagnostics = preflight.diagnostics;
			sessionServicesPreflight = undefined;
		} else {
			if (preflight) {
				releaseSessionServicesPreflight(preflight);
				sessionServicesPreflight = undefined;
				projectTrustDiagnostics.push(...preflight.diagnostics);
			}
			const runtimeSettingsManager = SettingsManager.create(projectCwd, agentDir, {
				projectTrusted: trustState.projectTrusted,
				profile: runtimeProfile,
			});
			services = await createAgentSessionServices({
				cwd,
				projectCwd,
				// Its language servers run in the tree it works in, whatever its project.
				workRoot: cwd,
				agentDir,
				authStorage,
				settingsManager: runtimeSettingsManager,
				workspaceName: runtimeOptions.workspaceName,
				baseRef: runtimeOptions.baseRef,
				gitContextProviderPool,
				extensionFlagValues: parsed.unknownFlags,
				resourceLoaderReloadOptions:
					shouldResolveProjectTrust && trustPath !== undefined
						? {
								resolveProjectTrust: async ({ extensionsResult }) => {
									const trusted = await resolveProjectTrusted({
										cwd: trustPath,
										resourcesCwd: projectCwd,
										trustStore,
										trustOverride,
										defaultProjectTrust: startupSettingsManager.getDefaultProjectTrust(),
										extensionsResult,
										projectTrustContext:
											projectTrustContext ??
											createProjectTrustContext({
												cwd: trustPath,
												mode: isInitialRuntime ? trustPromptMode : appMode,
												settingsManager: startupSettingsManager,
												hasUI: isInitialRuntime && trustPromptMode === "interactive",
											}),
										onExtensionError: (message) => projectTrustDiagnostics.push({ type: "warning", message }),
									});
									projectTrustByCwd.set(trustPath, trusted);
									return trusted;
								},
							}
						: undefined,
				resourceLoaderOptions,
			});
		}
		let subagentManager: SubagentManager | undefined;
		try {
			const { settingsManager, modelRegistry, resourceLoader } = services;
			if (parsed.lsp) {
				settingsManager.applyOverrides({ lsp: { enabled: true } });
			}
			const diagnostics: AgentSessionDiagnostic[] = [
				...(isInitialRuntime ? startupTrustDiagnostics : []),
				...preflightDiagnostics,
				...projectTrustDiagnostics,
				...services.diagnostics,
				...collectSettingsDiagnostics(settingsManager, "runtime creation"),
				...resourceLoader.getExtensions().errors.map(({ path, error }) => ({
					type: "error" as const,
					message: `Failed to load extension "${path}": ${error}`,
				})),
			];

			const modelPatterns = parsed.models ?? settingsManager.getEnabledModels();
			const scopedModels =
				modelPatterns && modelPatterns.length > 0 ? await resolveModelScope(modelPatterns, modelRegistry) : [];
			const hasExistingSession = sessionStartEvent?.reason !== "new" && sessionManager.getBranch().length > 0;
			const { options: sessionOptions, diagnostics: sessionOptionDiagnostics } = buildSessionOptions(
				parsed,
				scopedModels,
				hasExistingSession,
				modelRegistry,
				settingsManager,
			);
			diagnostics.push(...sessionOptionDiagnostics);
			// Text output is only the reply's text: the user would not see an image the model shows.
			if (appMode === "print") {
				sessionOptions.excludeTools = [...(sessionOptions.excludeTools ?? []), "display_image", "present"];
			}

			if (parsed.apiKey) {
				if (!sessionOptions.model) {
					diagnostics.push({
						type: "error",
						message: "--api-key requires a model to be specified via --model, --provider/--model, or --models",
					});
				} else {
					authStorage.setRuntimeApiKey(sessionOptions.model.provider, parsed.apiKey);
				}
			}

			subagentManager = new SubagentManager({
				createRuntime,
				cwd,
				...(runtimeOptions.projectCwd === undefined ? {} : { projectCwd: runtimeOptions.projectCwd }),
				agentDir,
				workspaceName: services.workspaceName,
				baseRef: services.baseRef,
				resourceLoader,
				parentSessionManager: sessionManager,
				...(subagentContext ? { subagentContext } : {}),
			});
			const created = await createAgentSessionFromServices({
				services,
				sessionManager,
				sessionStartEvent,
				// A subagent runs with the model and thinking level its log names: its parent's as it started, its
				// own on a resume, and a model the registry does not list as the parent runs it. `--model` and
				// `--thinking` select them for the CLI's own conversations.
				model: subagentContext ? subagentContext.unlistedModel : sessionOptions.model,
				thinkingLevel: subagentContext ? undefined : sessionOptions.thinkingLevel,
				agentMode: sessionStartEvent ? undefined : sessionOptions.agentMode,
				scopedModels: sessionOptions.scopedModels,
				tools: sessionOptions.tools,
				allowUnlistedExtensionTools: sessionOptions.allowUnlistedExtensionTools,
				excludeTools: sessionOptions.excludeTools,
				noTools: sessionOptions.noTools,
				customTools: sessionOptions.customTools,
				subagentToolManager: subagentManager,
				lspServerPool,
			});

			return {
				...created,
				services,
				diagnostics,
			};
		} catch (error) {
			const cleanupErrors: unknown[] = [];
			if (subagentManager) {
				try {
					await subagentManager.dispose();
				} catch (cleanupError) {
					cleanupErrors.push(cleanupError);
				}
			}
			try {
				services.releaseGitContextProvider();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
			if (cleanupErrors.length > 0) {
				throw new AggregateError(
					[error, ...cleanupErrors],
					"Agent session creation failed and untransferred CLI services could not be disposed",
				);
			}
			throw error;
		}
	};
	time("createRuntime");
	const host = new ConversationHost({ factory: createRuntime, agentDir, extensionMode: toExtensionMode(appMode) });
	let opened: Awaited<ReturnType<ConversationHost["open"]>>;
	try {
		opened = await host.open({ kind: "adopt", sessionManager: sessionManagerOwner.transfer(), cwd: sessionCwd });
	} catch (error) {
		if (sessionServicesPreflight) releaseSessionServicesPreflight(sessionServicesPreflight);
		throw error;
	}
	if (sessionServicesPreflight) {
		releaseSessionServicesPreflight(sessionServicesPreflight);
		sessionServicesPreflight = undefined;
	}
	if (opened.cancelled) throw new Error("Startup session open was cancelled");
	const conversation = opened.conversation;
	time("openStartupConversation");
	await runWithOwnedConversationHost(host, async (transferRuntime) => {
		const { services, session } = conversation;
		if (requestedSessionName && deferSessionName) await session.setSessionName(requestedSessionName);
		const { settingsManager, modelRegistry, resourceLoader } = services;
		applyHttpProxySettings(settingsManager.getGlobalSettings().httpProxy);
		configureHttpDispatcher(settingsManager.getHttpIdleTimeoutMs());

		if (parsed.help) {
			const extensionFlags = resourceLoader
				.getExtensions()
				.extensions.flatMap((extension) => Array.from(extension.flags.values()));
			printHelp(extensionFlags);
			return;
		}

		if (parsed.listModels !== undefined) {
			const searchPattern = typeof parsed.listModels === "string" ? parsed.listModels : undefined;
			await listModels(modelRegistry, searchPattern);
			return;
		}

		// Read piped stdin content (if any) - skip for RPC mode which uses stdin for JSON-RPC.
		const stdinContent = appMode !== "rpc" ? await readPipedStdin() : undefined;
		time("readPipedStdin");

		// The global file was named before the conversation opened. Report the project's even if an @file fails.
		reportDiagnostics(unreadSettings(settingsManager, "project"));
		const initial = await prepareInitialMessage(parsed, settingsManager.getImageAutoResize(), stdinContent).catch(
			(error: unknown) => {
				console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
				process.exitCode = 1;
			},
		);
		if (!initial) return;
		time("prepareInitialMessage");
		initTheme(settingsManager.getTheme(), false);
		time("initTheme");

		reportDiagnostics(conversation.diagnostics);
		if (conversation.diagnostics.some((diagnostic) => diagnostic.type === "error")) {
			process.exitCode = 1;
			return;
		}
		time("createAgentSession");

		if (!session.model) {
			console.error(chalk.red(formatNoModelsAvailableMessage()));
			process.exitCode = 1;
			return;
		}

		if (isTruthyEnvFlag(process.env.VOLT_STARTUP_BENCHMARK)) {
			console.error(chalk.red("Error: VOLT_STARTUP_BENCHMARK only supports interactive mode"));
			process.exitCode = 1;
			return;
		}

		printTimings();
		transferRuntime();
		if (appMode === "rpc") {
			await runRpcMode(host, conversation, {
				onReady: () => {
					void conversation.startRecoveredClientInputs().catch(() => undefined);
				},
				...(parsed.models === undefined ? {} : { modelScopePatterns: parsed.models }),
			});
			return;
		}
		const exitCode = await runPrintMode(host, conversation, {
			mode: toPrintOutputMode(appMode),
			messages: parsed.messages,
			...initial,
		});
		stopThemeWatcher();
		restoreStdout();
		if (exitCode !== 0) {
			process.exitCode = exitCode;
		}
	});
}
