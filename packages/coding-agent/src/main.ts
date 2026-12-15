/**
 * Main entry point for the coding agent CLI.
 *
 * This file handles CLI argument parsing and translates them into
 * createAgentSession() options. The SDK does the heavy lifting.
 */

import { createInterface } from "node:readline";
import type { ImageContent } from "@hansjm10/volt-ai";
import chalk from "chalk";
import { buildSessionOptions, createWorkerSpawnOptions, resolveCliPaths } from "./cli/agent-options.ts";
import { type Args, type Mode, parseArgs, printHelp } from "./cli/args.ts";
import { processFileArguments } from "./cli/file-processor.ts";
import { buildInitialMessage } from "./cli/initial-message.ts";
import { listModels } from "./cli/list-models.ts";
import { askStartupWorkspaceRegistration, createProjectTrustContext } from "./cli/project-trust.ts";
import { selectSession } from "./cli/session-picker.ts";
import { StartupTerminal, shouldRunFirstTimeSetup, showFirstTimeSetup } from "./cli/startup-ui.ts";
import { resolveTuiStartupTarget, startupLooksUpStore } from "./cli/tui-startup.ts";
import { answerHostPrompt } from "./client/host-prompt.ts";
import { ENV_SESSION_DIR, expandTildePath, getAgentDir, getPackageDir, VERSION } from "./config.ts";
import {
	type AgentSessionDiagnostic,
	type AgentSessionServices,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "./core/agent-session-services.ts";
import { formatNoModelsAvailableMessage } from "./core/auth-guidance.ts";
import { AuthStorage } from "./core/auth-storage.ts";
import { ConversationLockedError } from "./core/conversation-log/conversation-lock.ts";
import { exportFromFile } from "./core/export-html/index.ts";
import type { ExtensionDefinition, ExtensionMode, LoadExtensionsResult } from "./core/extensions/types.ts";
import { GitContextProviderPool } from "./core/git-context-provider-pool.ts";
import { ConversationHost } from "./core/host/conversation-host.ts";
import type { ConversationFactory } from "./core/host/hosted-conversation.ts";
import { applyHttpProxySettings, configureHttpDispatcher } from "./core/http-dispatcher.ts";
import { LspServerPool } from "./core/lsp/server-pool.ts";
import { resolveModelScope } from "./core/model-resolver.ts";
import { restoreStdout, takeOverStdout } from "./core/output-guard.ts";
import { type AppMode, resolveConversationProject, resolveProjectTrusted } from "./core/project-trust.ts";
import { DefaultResourceLoader } from "./core/resource-loader.ts";
import { getMissingSessionCwdIssue, MissingSessionCwdError } from "./core/session-cwd.ts";
import { findLocalSessionByExactId, type ResolvedSession, resolveSessionArgument } from "./core/session-lookup.ts";
import { assertValidSessionId, SessionManager } from "./core/session-manager.ts";
import { SessionStoreError } from "./core/session-store/index.ts";
import { type DefaultProjectTrust, SettingsManager } from "./core/settings-manager.ts";
import { SubagentManager } from "./core/subagents/index.ts";
import { initTheme, stopThemeWatcher } from "./core/theme/runtime.ts";
import { printTimings, resetTimings, time } from "./core/timings.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "./core/trust-manager.ts";
import { handleDaemonCommand } from "./daemon/cli.ts";
import { handleRemoteControlCommand } from "./daemon/remote-cli.ts";
import { closeLocalSessionManager, restoreLocalSessionWorktree } from "./daemon/session-worktree.ts";
import { handleMcpCommand } from "./mcp-cli.ts";
import { InteractiveMode, runPrintMode, runRpcMode } from "./modes/index.ts";
import { DaemonConnector } from "./modes/interactive/daemon-connector.ts";
import { programResumeToken } from "./modes/interactive/program-resume.ts";
import { handleConfigCommand, handlePackageCommand } from "./package-manager-cli.ts";
import { handleStoreCommand } from "./store/store-cli.ts";
import { normalizePath, resolvePath } from "./utils/paths.ts";
import { cleanupSelfUpdateQuarantine } from "./utils/self-update-native-quarantine.ts";
import { removeUncarriedEnvironment } from "./utils/uncarried-environment.ts";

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

function collectSettingsDiagnostics(settingsManager: SettingsManager, context: string): AgentSessionDiagnostic[] {
	return settingsManager.drainErrors().map(({ scope, error }) => ({
		type: "warning",
		message: `(${context}, ${scope} settings) ${error.message}`,
	}));
}

function reportDiagnostics(diagnostics: readonly AgentSessionDiagnostic[]): void {
	for (const diagnostic of diagnostics) {
		const color = diagnostic.type === "error" ? chalk.red : diagnostic.type === "warning" ? chalk.yellow : chalk.dim;
		const prefix = diagnostic.type === "error" ? "Error: " : diagnostic.type === "warning" ? "Warning: " : "";
		console.error(color(`${prefix}${diagnostic.message}`));
	}
}

function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

function resolveRequestedProfile(parsed: Args): string | undefined {
	const profile = parsed.profile ?? process.env.VOLT_PROFILE;
	const trimmed = profile?.trim();
	return trimmed ? trimmed : undefined;
}

/** `--session-dir`, the environment's, or the settings': the store a session lookup or creation uses. */
function resolveSessionDir(parsed: Args, settingsManager: Pick<SettingsManager, "getSessionDir">): string | undefined {
	const envSessionDir = process.env[ENV_SESSION_DIR];
	return (
		(parsed.sessionDir ? normalizePath(parsed.sessionDir) : undefined) ??
		(envSessionDir ? expandTildePath(envSessionDir) : undefined) ??
		settingsManager.getSessionDir()
	);
}

/** Whether the user named the session store, in which case project trust cannot move it. */
function hasExplicitSessionDir(parsed: Args): boolean {
	return Boolean(parsed.sessionDir) || Boolean(process.env[ENV_SESSION_DIR]);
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

function stripCommandProfileArgs(args: readonly string[]): { args: string[]; profile?: string; error?: string } {
	const commandArgs: string[] = [];
	let profile: string | undefined;

	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--profile") {
			const value = args[index + 1];
			if (value === undefined || value.startsWith("-")) {
				return { args: [...args], error: "--profile requires a value" };
			}
			profile = value;
			index++;
			continue;
		}
		commandArgs.push(arg);
	}

	return { args: commandArgs, profile };
}

function resolveAppMode(parsed: Args, stdinIsTTY: boolean, stdoutIsTTY: boolean): AppMode {
	if (parsed.mode === "rpc") {
		return "rpc";
	}
	if (parsed.mode === "json") {
		return "json";
	}
	if (parsed.print || !stdinIsTTY || !stdoutIsTTY) {
		return "print";
	}
	return "interactive";
}

function toPrintOutputMode(appMode: AppMode): Exclude<Mode, "rpc"> {
	return appMode === "json" ? "json" : "text";
}

/** The mode the CLI's conversations bind their extensions in (`ctx.mode`): the TUI's host is an RPC host of its client. */
function toExtensionMode(appMode: AppMode): ExtensionMode {
	return appMode === "interactive" || appMode === "rpc" ? "rpc" : appMode === "json" ? "json" : "print";
}

function isPlainRuntimeMetadataCommand(parsed: Args): boolean {
	return !parsed.print && parsed.mode === undefined && (parsed.help === true || parsed.listModels !== undefined);
}

async function prepareInitialMessage(
	parsed: Args,
	autoResizeImages: boolean,
	stdinContent?: string,
): Promise<{
	initialMessage?: string;
	initialImages?: ImageContent[];
}> {
	if (parsed.fileArgs.length === 0) {
		return buildInitialMessage({ parsed, stdinContent });
	}

	const { text, images } = await processFileArguments(parsed.fileArgs, { autoResizeImages });
	return buildInitialMessage({
		parsed,
		fileText: text,
		fileImages: images,
		stdinContent,
	});
}

/** Prompt user for yes/no confirmation */
async function promptConfirm(message: string): Promise<boolean> {
	return new Promise((resolve) => {
		const rl = createInterface({
			input: process.stdin,
			output: process.stdout,
		});
		rl.question(`${message} [y/N] `, (answer) => {
			rl.close();
			resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
		});
	});
}

function validateForkFlags(parsed: Args): void {
	if (!parsed.fork) return;

	const conflictingFlags = [
		parsed.session ? "--session" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
		parsed.noSession ? "--no-session" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --fork cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}
}

function validateSessionIdFlags(parsed: Args): void {
	if (parsed.sessionId === undefined) return;

	const conflictingFlags = [
		parsed.session ? "--session" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
		parsed.noSession ? "--no-session" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --session-id cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}

	try {
		assertValidSessionId(parsed.sessionId);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

async function forkSessionOrExit(
	source: Extract<ResolvedSession, { type: "path" | "local" | "global" }>,
	cwd: string,
	sessionDir?: string,
	sessionId?: string,
): Promise<SessionManager> {
	try {
		return source.type === "path"
			? await SessionManager.importFromJsonl(source.path, cwd, sessionDir, { id: sessionId })
			: await SessionManager.forkFrom(source.ref, cwd, sessionDir, { id: sessionId });
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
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
				return forkSessionOrExit(resolved, cwd, sessionDir, parsed.sessionId);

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
				console.log(chalk.yellow(`Session found in different project: ${resolved.cwd}`));
				const shouldFork = await promptConfirm("Fork this session into current directory?");
				if (!shouldFork) {
					console.log(chalk.dim("Aborted."));
					process.exit(0);
				}
				return forkSessionOrExit(resolved, cwd, sessionDir);
			}

			case "not_found":
				console.error(chalk.red(`No session found matching '${resolved.arg}'`));
				process.exit(1);
		}
	}

	if (parsed.resume) {
		initTheme(settingsManager.getTheme(), true);
		try {
			const selectedRef = await selectSession(
				(onProgress, query) =>
					query ? SessionManager.search(cwd, query, sessionDir) : SessionManager.list(cwd, sessionDir, onProgress),
				(onProgress, query) =>
					query ? SessionManager.searchAll(query, sessionDir) : SessionManager.listAll(sessionDir, onProgress),
				settingsManager.getScratchRoot(),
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

interface InteractiveStartupContext {
	readonly cwd: string;
	readonly agentDir: string;
	readonly sessionDir: string | undefined;
	readonly startupSettingsManager: SettingsManager;
	readonly requestedProfile: string | undefined;
	readonly requestedSessionName: string | undefined;
	readonly extensionFactories: ExtensionDefinition[] | undefined;
	/** The terminal's OSC 7577 token, when the TUI may report its resume command. */
	readonly programResumeToken: string | undefined;
}

/**
 * Run the interactive TUI as a client of a daemon worker (Phase 7 plan §9
 * row 8): resolve the conversation it opens read-only, then attach through
 * the daemon connector, which starts the daemon when none runs. The worker
 * decides the conversation's project trust, asking the TUI its trust prompt
 * (P7-8b), and creates a new conversation's log only then, in the store a
 * trusted project names (#1127). A lookup of a stored conversation in a
 * project that may name its own store waits for a worker to decide that
 * trust first, asking on the terminal. The TUI renders and takes typing
 * before its worker is ready.
 */
async function runInteractive(parsed: Args, context: InteractiveStartupContext): Promise<void> {
	const { cwd, agentDir, startupSettingsManager, requestedProfile } = context;
	// The daemon and its workers run elsewhere: a relative store is this directory's, as in-process.
	const sessionDir = context.sessionDir === undefined ? undefined : resolvePath(context.sessionDir, cwd);
	if (context.extensionFactories !== undefined && context.extensionFactories.length > 0) {
		console.error(
			chalk.red(
				"Error: extension factories run in this process; an interactive TUI runs its conversations in daemon workers. Build InteractiveMode over an InProcessConnector instead.",
			),
		);
		process.exitCode = 1;
		return;
	}
	const connector = new DaemonConnector({
		agentDir,
		spawn: createWorkerSpawnOptions(parsed, {
			cwd,
			env: process.env,
			...(requestedProfile === undefined ? {} : { profile: requestedProfile }),
		}),
		...(sessionDir === undefined ? {} : { sessionDir }),
	});
	// The store the user named holds every session; otherwise a new one's worker chooses it once it decided the trust.
	const newSessionDir = hasExplicitSessionDir(parsed) ? sessionDir : undefined;
	let lookupSessionDir = sessionDir;
	if (
		startupLooksUpStore(parsed) &&
		newSessionDir === undefined &&
		hasTrustRequiringProjectResources(resolveConversationProject(agentDir, cwd).projectCwd)
	) {
		// The project may name its own store, which counts only once trusted: a worker decides that first.
		// Its questions end with it, and the terminal is free again before anything else uses it.
		const terminal = new StartupTerminal(startupSettingsManager);
		try {
			lookupSessionDir = await connector
				.preflightProjectTrust(cwd, {
					askHostRequest: (request, signal) => answerHostPrompt(terminal, request, signal),
					askWorkspaceRegistration: (directory) => askStartupWorkspaceRegistration(terminal, directory),
				})
				.finally(() => terminal.dispose());
		} catch (error) {
			await connector.dispose();
			console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
			process.exitCode = 1;
			return;
		}
	}
	const startup = await resolveTuiStartupTarget(parsed, {
		cwd,
		sessionDir: lookupSessionDir,
		newSessionDir,
		agentDir,
		settingsManager: startupSettingsManager,
		confirm: promptConfirm,
	});
	if ("exit" in startup) {
		await connector.dispose();
		if (startup.message !== undefined) console.error(chalk.red(`Error: ${startup.message}`));
		process.exitCode = startup.exit;
		return;
	}
	connector.start(startup);
	time("resolveStartupTarget");
	// The project its conversation loads, as its worker resolves it: the workspace's for a pull request review checkout.
	const project = resolveConversationProject(agentDir, startup.cwd);
	// Until the worker decides, the TUI reads a project's settings only when nothing in it needs trust, or
	// `--approve` trusts it: the worker's `project_trust` hooks may decide otherwise than the saved decision.
	const projectTrusted =
		!hasTrustRequiringProjectResources(project.projectCwd) ||
		(parsed.projectTrustOverride === true && project.trustPath !== undefined);
	const displaySettings = SettingsManager.create(project.projectCwd, agentDir, {
		projectTrusted,
		profile: requestedProfile,
	});
	reportDiagnostics(collectSettingsDiagnostics(displaySettings, "interactive startup"));
	const { initialMessage, initialImages } = await prepareInitialMessage(parsed, displaySettings.getImageAutoResize());
	const interactiveMode = new InteractiveMode(connector, {
		// The TUI reads its own settings in the project its conversation starts in, then with the trust its worker decided.
		settingsScope: {
			cwd: project.projectCwd,
			projectTrusted,
			...(requestedProfile === undefined ? {} : { profile: requestedProfile }),
		},
		autoTrustOnReloadCwd:
			parsed.projectTrustOverride === undefined && !hasTrustRequiringProjectResources(project.projectCwd)
				? startup.cwd
				: undefined,
		initialMessage,
		initialImages,
		initialMessages: parsed.messages,
		...(context.requestedSessionName === undefined ? {} : { sessionName: context.requestedSessionName }),
		...(context.programResumeToken === undefined ? {} : { programResumeToken: context.programResumeToken }),
		verbose: parsed.verbose,
		...(parsed.tuiMode !== undefined ? { tuiMode: parsed.tuiMode } : {}),
	});
	if (isTruthyEnvFlag(process.env.VOLT_STARTUP_BENCHMARK)) {
		// Startup ends once the TUI shows its conversation: attached to its worker, caught up with its log.
		await interactiveMode.init();
		time("interactiveMode.init");
		printTimings();
		interactiveMode.stop();
		await connector.dispose();
		stopThemeWatcher();
		if (process.stdout.writableLength > 0) {
			await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
		}
		if (process.stderr.writableLength > 0) {
			await new Promise<void>((resolve) => process.stderr.once("drain", resolve));
		}
		return;
	}
	printTimings();
	await interactiveMode.run();
}

export interface MainOptions {
	extensionFactories?: ExtensionDefinition[];
}

export async function main(args: string[], options?: MainOptions) {
	// What Volt never carries, a terminal's Program Resume (OSC 7577) token among it, leaves this process's
	// environment before anything inherits it: a daemon, a worker, a tool, an editor. Only the interactive TUI
	// keeps the token, to report its own resume command.
	const resumeToken = process.env.OSC7577_TOKEN;
	removeUncarriedEnvironment(process.env);
	resetTimings();
	const offlineMode = args.includes("--offline") || isTruthyEnvFlag(process.env.VOLT_OFFLINE);
	if (offlineMode) {
		process.env.VOLT_OFFLINE = "1";
		process.env.VOLT_SKIP_VERSION_CHECK = "1";
	}

	cleanupSelfUpdateQuarantine(getPackageDir());

	const commandProfileArgs = stripCommandProfileArgs(args);
	if (commandProfileArgs.error) {
		console.error(chalk.red(`Error: ${commandProfileArgs.error}`));
		process.exitCode = 1;
		return;
	}
	const commandRuntimeOptions = {
		extensionFactories: options?.extensionFactories,
		profile:
			commandProfileArgs.profile !== undefined
				? commandProfileArgs.profile.trim() || undefined
				: process.env.VOLT_PROFILE?.trim() || undefined,
	};

	if (await handleDaemonCommand(commandProfileArgs.args)) {
		return;
	}

	if (await handleRemoteControlCommand(commandProfileArgs.args)) {
		return;
	}

	const cwd = process.cwd();
	const agentDir = getAgentDir();
	const bootstrapSettingsManager = SettingsManager.create(cwd, agentDir, {
		projectTrusted: false,
		profile: commandProfileArgs.profile,
	});
	applyHttpProxySettings(bootstrapSettingsManager.getGlobalSettings().httpProxy);
	configureHttpDispatcher();

	if (await handleStoreCommand(commandProfileArgs.args, commandRuntimeOptions)) {
		return;
	}

	if (await handlePackageCommand(commandProfileArgs.args, commandRuntimeOptions)) {
		const exitCode = process.exitCode ?? 0;
		if (process.platform === "win32" && exitCode === 0 && commandProfileArgs.args[0] === "update") {
			// We normally prefer process.exit(0) for package commands so bad extensions cannot keep
			// one-shot commands alive. On Windows, Node can assert after fetch() if process.exit(0)
			// runs during teardown; let successful `volt update` drain naturally instead.
			// https://github.com/nodejs/node/issues/56645
			return;
		}
		process.exit(exitCode);
		return;
	}

	if (await handleConfigCommand(commandProfileArgs.args, commandRuntimeOptions)) {
		return;
	}

	if (await handleMcpCommand(commandProfileArgs.args, commandRuntimeOptions)) {
		return;
	}

	const parsed = parseArgs(args);
	const requestedProfile = resolveRequestedProfile(parsed);
	if (parsed.diagnostics.length > 0) {
		for (const d of parsed.diagnostics) {
			const color = d.type === "error" ? chalk.red : chalk.yellow;
			console.error(color(`${d.type === "error" ? "Error" : "Warning"}: ${d.message}`));
		}
		if (parsed.diagnostics.some((d) => d.type === "error")) {
			process.exit(1);
		}
	}
	time("parseArgs");

	if (parsed.version) {
		console.log(VERSION);
		process.exit(0);
	}

	if (parsed.export) {
		let result: string;
		try {
			const outputPath = parsed.messages.length > 0 ? parsed.messages[0] : undefined;
			result = await exportFromFile(parsed.export, outputPath);
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : "Failed to export session";
			console.error(chalk.red(`Error: ${message}`));
			process.exit(1);
		}
		console.log(`Exported to: ${result}`);
		process.exit(0);
	}

	const appMode = resolveAppMode(parsed, process.stdin.isTTY, process.stdout.isTTY);
	const shouldTakeOverStdout = appMode !== "interactive" && !isPlainRuntimeMetadataCommand(parsed);
	if (shouldTakeOverStdout) {
		takeOverStdout();
	}

	if (parsed.mode === "rpc" && parsed.fileArgs.length > 0) {
		console.error(chalk.red("Error: @file arguments are not supported in RPC mode"));
		process.exit(1);
	}

	validateForkFlags(parsed);
	validateSessionIdFlags(parsed);
	const requestedSessionName = parsed.name?.trim();
	if (parsed.name !== undefined && !requestedSessionName) {
		console.error(chalk.red("Error: --name requires a non-empty value"));
		process.exit(1);
	}

	// Startup settings are user-only until project trust is decided: an untrusted
	// project's settings must not choose the session store.
	const startupSettingsManager = SettingsManager.create(cwd, agentDir, {
		projectTrusted: false,
		profile: requestedProfile,
	});
	reportDiagnostics(collectSettingsDiagnostics(startupSettingsManager, "startup session lookup"));

	// Experimental first-time setup: theme choice and analytics opt-in.
	// Runs before any runtime services are created so the chosen settings apply everywhere.
	if (appMode === "interactive" && !parsed.help && parsed.listModels === undefined && shouldRunFirstTimeSetup()) {
		await showFirstTimeSetup(startupSettingsManager);
		time("firstTimeSetup");
	}

	// The interactive TUI is a client of a daemon worker: it opens no session itself, and starts
	// from the CLI/env/user store. Its workers decide project trust, and with it a trusted
	// project's store.
	const sessionDir = resolveSessionDir(parsed, startupSettingsManager);
	if (appMode === "interactive" && !parsed.help && parsed.listModels === undefined) {
		await runInteractive(parsed, {
			cwd,
			agentDir,
			sessionDir,
			startupSettingsManager,
			requestedProfile,
			requestedSessionName,
			extensionFactories: options?.extensionFactories,
			programResumeToken: programResumeToken(resumeToken, process.env, agentDir),
		});
		return;
	}

	const trustStore = new ProjectTrustStore(agentDir);
	const projectTrustByCwd = new Map<string, boolean>();
	const trustPromptMode: AppMode = parsed.help || parsed.listModels !== undefined ? "print" : appMode;
	const resourceLoaderOptions = buildResourceLoaderOptions(parsed, cwd, options?.extensionFactories);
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
		// Another process has the session open for writing.
		if (!(error instanceof ConversationLockedError)) throw error;
		console.error(chalk.red(`Error: ${error.message}`));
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

		const { initialMessage, initialImages } = await prepareInitialMessage(
			parsed,
			settingsManager.getImageAutoResize(),
			stdinContent,
		);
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
			initialMessage,
			initialImages,
		});
		stopThemeWatcher();
		restoreStdout();
		if (exitCode !== 0) {
			process.exitCode = exitCode;
		}
	});
}
