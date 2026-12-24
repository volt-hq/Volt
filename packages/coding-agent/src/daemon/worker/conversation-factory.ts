/**
 * The conversations a worker hosts, created as the CLI creates its own: a
 * phone-opened worker's with the phone's tool policy (D9) and the project
 * trust the daemon read for it, a TUI-opened worker's from the TUI's
 * spawn-only and session-level options (Phase 7 plan §1, "Spawn"), which the
 * in-process modes' factory in `main.ts` builds from the same CLI arguments
 * (`cli/agent-options.ts`).
 *
 * A TUI-opened conversation decides its project trust here, as the CLI's
 * in-process host decided it (P7-8b): the TUI's `--approve`/`--no-approve`
 * for the project its conversation opened in; else a decision made for the
 * project before (in the conversation's group, or for the group's top-level
 * conversation in its opener's earlier conversations in this worker, the
 * TUI's session); else trusted when nothing in the project needs trust,
 * untrusted in a managed worktree the daemon has no record of; else
 * resolved as its resources load: the user/global and `-e` extensions'
 * `project_trust` hooks first, then the saved decision, then
 * `defaultProjectTrust`, then the trust prompt. The top-level conversation's
 * dialogs ask the TUI whose open it is, through the daemon; a conversation a
 * client's move opens here asks that client, if local, and its decision
 * stays that conversation's; others ask nobody. A prompt closed without an
 * answer decides nothing: the conversation runs untrusted, and the next one
 * asks again. A top-level conversation whose TUI left before it answered
 * does not open.
 *
 * A TUI-opened conversation's project is resolved where it runs
 * (`resolveConversationProject`, #1041): its own directory, or for a pull
 * request review checkout the repository in its workspace, with the trust of
 * a managed worktree's workspace. Its language servers stay in its own
 * directory.
 *
 * A TUI's new conversation is created only once its project trust is
 * decided (#1127): in the TUI's `--session-dir`, else in the store its
 * settings name with that trust (a trusted project's own), else the default
 * store. The decision is made before its log exists, as its resources would
 * make it (`decideTuiSessionStore`), and its resources then reuse it.
 */

import { join } from "node:path";
import { buildSessionOptions } from "../../cli/agent-options.ts";
import { getAgentDir } from "../../config.ts";
import {
	type AgentSessionDiagnostic,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "../../core/agent-session-services.ts";
import { formatNoModelsAvailableMessage } from "../../core/auth-guidance.ts";
import { AuthStorage } from "../../core/auth-storage.ts";
import type { ProjectTrustContext, SessionStartEvent } from "../../core/extensions/index.ts";
import { GitContextProviderPool } from "../../core/git-context-provider-pool.ts";
import { ConversationHost } from "../../core/host/conversation-host.ts";
import type { ConversationFactory, HostedConversation } from "../../core/host/hosted-conversation.ts";
import { LspServerPool } from "../../core/lsp/server-pool.ts";
import { resolveModelScope } from "../../core/model-resolver.ts";
import {
	type ConversationProject,
	decideProjectTrust,
	projectTrustPath,
	resolveConversationProject,
	resolveConversationProjectTrust,
} from "../../core/project-trust.ts";
import { type IrohRemoteRuntimeToolPolicy, parseIrohRemoteAllowTools } from "../../core/remote/iroh/protocol.ts";
import { DefaultResourceLoader } from "../../core/resource-loader.ts";
import { getDefaultSessionDir, SessionManager, type SessionReference } from "../../core/session-manager.ts";
import {
	SubagentManager,
	type SubagentRuntimeCreatedEvent,
	type SubagentRuntimeRegistration,
} from "../../core/subagents/index.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "../../core/trust-manager.ts";
import { bindConversationEnvironment } from "../../utils/conversation-environment.ts";
import { resolvePath } from "../../utils/paths.ts";
import type { ProjectTrustDecision, WorkerAgentConfig, WorkerSessionOptions } from "../control-protocol.ts";
import {
	createSessionManagerTargetStore,
	type IrohRemoteSessionTarget,
	type ResolvedSessionTargetWithManager,
	resolveIrohRemoteSessionTarget,
} from "../session-target.ts";
import type { SessionWorktreeDaemon } from "../session-worktree.ts";
import { createConversationSettings } from "./conversation-settings.ts";

/** What a TUI opened its worker with: every conversation the worker creates is built from it. */
export interface WorkerCliOptions {
	readonly config: WorkerAgentConfig;
	readonly sessionOptions: WorkerSessionOptions;
	readonly modelScopePatterns?: readonly string[];
	/** How the conversations decide project trust where no override applies. */
	readonly trust: WorkerTrustOptions;
}

/** Where a TUI-opened conversation's project trust prompts go, and what its opener decided before. */
export interface WorkerTrustOptions {
	/** The top-level conversation's prompts in `cwd`: asked of the TUI whose open it is. */
	readonly opener: (cwd: string) => ProjectTrustContext;
	/** The project trust decided for the opener's earlier conversations in this worker, by project; written here. */
	readonly session: Map<string, boolean>;
}

export interface IrohRemoteAgentRuntimeOptions {
	/** Pre-composed client/workspace/daemon policy. Preserves an explicit deny-all. Defaults to the default remote grant. */
	toolPolicy?: IrohRemoteRuntimeToolPolicy;
	agentDir?: string;
	conversationTarget?: IrohRemoteAgentRuntimeConversationTarget;
	/** Runtime working directory for tools/session state. */
	cwd: string;
	/** Project/config root for .volt resources. Defaults to cwd. */
	projectCwd?: string;
	/** Root of the tree a phone's conversations work in: their language servers' project root. Defaults to projectCwd. */
	workRoot?: string;
	/** Host-owned workspace display name for Git context. */
	workspaceName?: string;
	/** Trusted managed-worktree base ref for Git context. */
	baseRef?: string;
	onSubagentRuntimeCreated?: (
		event: IrohRemoteSubagentRuntimeCreatedEvent,
	) => SubagentRuntimeRegistration | Promise<SubagentRuntimeRegistration> | Promise<void> | void;
	profile?: string;
	projectTrusted?: boolean;
	/**
	 * Pre-resolved session target (daemon path); skips internal target resolution.
	 * The runtime factory consumes its manager and preserves every committed row on failure.
	 */
	resolvedSessionTarget?: ResolvedSessionTargetWithManager<SessionManager>;
	resumeSessionId?: string;
	sessionDir?: string;
	/**
	 * A TUI's new conversation, created in `cwd` once its project trust is decided: in `sessionDir`, else the
	 * store its settings name with that trust, else the default store. Takes the place of `resolvedSessionTarget`.
	 */
	createSession?: { readonly sessionId: string; readonly sessionDir?: string };
	/** Validate the resolved session cwd before services/tools are created. */
	validateCwd?: (cwd: string) => Promise<void> | void;
	/** The worker's route to its daemon for managed checkouts. */
	worktreeDaemon?: SessionWorktreeDaemon;
	/** Gives each conversation its own hold on the computer's sleep, which an active goal takes. */
	createKeepAwake?: () => (awake: boolean) => void;
	/** A TUI-opened worker's options, in place of a phone's `toolPolicy`. */
	cli?: WorkerCliOptions;
	/** The `session_start` the conversation's extensions see: why its opener opened it, `startup` by default. */
	sessionStartEvent?: SessionStartEvent;
}

export interface IrohRemoteSubagentRuntimeCreatedEvent extends SubagentRuntimeCreatedEvent {
	parentSessionId: string;
	parentSessionRef?: SessionReference;
}

export type IrohRemoteAgentRuntimeConversationTarget =
	| {
			target: "last";
			resumeSessionId?: string;
	  }
	| {
			target: "new";
			sessionId?: string;
	  }
	| {
			target: "session";
			sessionId: string;
	  };

export type IrohRemoteAgentRuntimeSessionSelection =
	| {
			kind: "created";
			sessionRef?: SessionReference;
			sessionId: string;
	  }
	| {
			kind: "created_after_missing";
			requestedSessionId: string;
			sessionRef?: SessionReference;
			sessionId: string;
	  }
	| {
			kind: "resumed";
			requestedSessionId: string;
			sessionRef?: SessionReference;
			sessionId: string;
	  };

/**
 * A conversation the daemon hosts, in the host it opened in. The host keeps
 * its conversations open until the daemon closes them; conversations a phone's
 * structural intents open come from the same host.
 */
export interface IrohRemoteAgentRuntime {
	readonly host: ConversationHost;
	readonly conversation: HostedConversation;
	/** Whether the project of the host's conversation in `cwd` is trusted now: as decided for it, else as it holds nothing that needs trust or its saved decision. */
	readonly projectTrusted: (cwd: string) => boolean;
}

export interface IrohRemoteAgentRuntimeResult {
	runtime: IrohRemoteAgentRuntime;
	sessionSelection: IrohRemoteAgentRuntimeSessionSelection;
}

export async function createIrohRemoteAgentRuntime(
	options: IrohRemoteAgentRuntimeOptions,
): Promise<IrohRemoteAgentRuntime> {
	return (await createIrohRemoteAgentRuntimeWithSessionSelection(options)).runtime;
}

export async function createIrohRemoteAgentRuntimeWithSessionSelection(
	options: IrohRemoteAgentRuntimeOptions,
): Promise<IrohRemoteAgentRuntimeResult> {
	const suppliedSessionManager = options.resolvedSessionTarget?.sessionManager;
	const { agentDir, projectCwd, authStorage, tools, allowUnlistedExtensionTools, projectTrusted } =
		await (async () => {
			try {
				const agentDir = resolvePath(options.agentDir ?? getAgentDir());
				const projectCwd = resolvePath(options.projectCwd ?? options.cwd);
				const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
				const tools = options.toolPolicy ? [...options.toolPolicy.tools] : parseIrohRemoteAllowTools(undefined);
				const allowUnlistedExtensionTools = options.toolPolicy?.allowUnlistedExtensionTools ?? true;
				return {
					agentDir,
					projectCwd,
					authStorage,
					tools,
					allowUnlistedExtensionTools,
					projectTrusted: options.projectTrusted ?? false,
				};
			} catch (error) {
				return cleanupFailedIrohRemoteAgentRuntime(error, undefined, suppliedSessionManager);
			}
		})();

	// Sessions of this attach (root, subagents, replacements) share language servers and,
	// per cwd, Git context tracking.
	const lspServerPool = new LspServerPool();
	const gitContextProviderPool = new GitContextProviderPool();
	const cli = options.cli;
	/**
	 * The project trust decided for this host's conversations, by project: the TUI's override for the
	 * project its conversation opened in, never elsewhere, and each decision made here.
	 */
	const decisions = cliTrustDecisions(agentDir, options.cwd, cli);
	/** What deciding the trust of a new conversation before its log existed warned about: its diagnostics. */
	const storeTrustDiagnostics: AgentSessionDiagnostic[] = [];
	/** Whether the host opened its top-level conversation: the first conversation this factory creates. */
	let topOpened = false;
	const createRuntime: ConversationFactory = async (runtimeOptions) => {
		const top = !topOpened;
		topOpened = true;
		const profile = Object.hasOwn(runtimeOptions, "profile") ? runtimeOptions.profile : options.profile;
		// A TUI's conversation reads its settings and resources from the project of the directory it runs in, as
		// the CLI's do; a phone's, from the project the daemon resolved for it.
		const project =
			cli === undefined
				? undefined
				: resolveConversationProject(runtimeOptions.agentDir, runtimeOptions.projectCwd ?? runtimeOptions.cwd);
		const settingsCwd = project === undefined ? projectCwd : project.projectCwd;
		const trust: ConversationTrust =
			cli === undefined || project === undefined
				? { trusted: projectTrusted }
				: conversationTrust(project, decisions, top ? cli.trust.session : undefined);
		const settingsManager = createConversationSettings(settingsCwd, runtimeOptions.agentDir, {
			profile,
			projectTrusted: trust.trusted,
		});
		const projectTrustDiagnostics: AgentSessionDiagnostic[] = top ? [...storeTrustDiagnostics] : [];
		const trustPath = trust.resolve;
		const services = await createAgentSessionServices({
			authStorage,
			cwd: runtimeOptions.cwd,
			projectCwd: settingsCwd,
			// A conversation may work in another tree than its project: its language servers run there, a TUI's
			// in its own directory.
			...(cli !== undefined
				? { workRoot: runtimeOptions.cwd }
				: options.workRoot !== undefined
					? { workRoot: options.workRoot }
					: {}),
			agentDir: runtimeOptions.agentDir,
			settingsManager,
			workspaceName: runtimeOptions.workspaceName ?? options.workspaceName,
			baseRef: runtimeOptions.baseRef ?? options.baseRef,
			gitContextProviderPool,
			...(cli === undefined || trustPath === undefined
				? {}
				: {
						resourceLoaderReloadOptions: {
							resolveProjectTrust: async ({ extensionsResult }) => {
								const opener = top && runtimeOptions.projectTrustContext === undefined;
								const projectTrustContext =
									runtimeOptions.projectTrustContext ??
									(opener ? cli.trust.opener(trustPath) : trustContextWithoutUI(trustPath));
								const decided = await decideProjectTrust({
									cwd: trustPath,
									resourcesCwd: settingsCwd,
									trustStore: new ProjectTrustStore(runtimeOptions.agentDir),
									defaultProjectTrust: settingsManager.getDefaultProjectTrust(),
									extensionsResult,
									projectTrustContext,
									onExtensionError: (message) => projectTrustDiagnostics.push({ type: "warning", message }),
								});
								// The TUI whose open this is left before it answered: nothing opens, and its next open asks again.
								if (decided === undefined && opener && !projectTrustContext.hasUI) {
									throw new Error(
										"The terminal that opened the conversation left before it answered the trust prompt",
									);
								}
								// What a client asked as its move opened a conversation decided answers for that conversation
								// only: the group's other clients (another TUI, a phone) inherit no answer they did not give.
								if (decided !== undefined && (top || runtimeOptions.projectTrustContext === undefined)) {
									decisions.set(trustPath, decided);
									if (top) cli.trust.session.set(trustPath, decided);
								}
								return decided ?? false;
							},
						},
					}),
			...(cli === undefined
				? {}
				: {
						// `registerFlag` values from the TUI's arguments.
						extensionFlagValues: new Map(Object.entries(cli.config.flags ?? {})),
						resourceLoaderOptions: {
							additionalExtensionPaths: cli.config.extensions,
							additionalSkillPaths: cli.config.skills,
							additionalPromptTemplatePaths: cli.config.promptTemplates,
							additionalThemePaths: cli.config.themes,
							noExtensions: cli.config.noExtensions,
							noSkills: cli.config.noSkills,
							noPromptTemplates: cli.config.noPromptTemplates,
							noThemes: cli.config.noThemes,
							noContextFiles: cli.config.noContextFiles,
							systemPrompt: cli.config.systemPrompt,
							appendSystemPrompt: cli.config.appendSystemPrompt,
						},
					}),
		});
		const subagentManager = new SubagentManager({
			createRuntime,
			cwd: runtimeOptions.cwd,
			...(runtimeOptions.projectCwd === undefined ? {} : { projectCwd: runtimeOptions.projectCwd }),
			agentDir: runtimeOptions.agentDir,
			workspaceName: services.workspaceName,
			baseRef: services.baseRef,
			resourceLoader: services.resourceLoader,
			parentSessionManager: runtimeOptions.sessionManager,
			...(runtimeOptions.subagentContext ? { subagentContext: runtimeOptions.subagentContext } : {}),
			retainRuntimeOnDispose: options.onSubagentRuntimeCreated !== undefined,
			...(options.worktreeDaemon === undefined ? {} : { worktreeDaemon: options.worktreeDaemon }),
			onRuntimeCreated: options.onSubagentRuntimeCreated
				? (event) =>
						options.onSubagentRuntimeCreated?.({
							...event,
							parentSessionId: runtimeOptions.sessionManager.getSessionId(),
							...(runtimeOptions.sessionManager.getSessionRef() === undefined
								? {}
								: { parentSessionRef: runtimeOptions.sessionManager.getSessionRef() }),
						})
				: undefined,
		});
		try {
			const diagnostics: AgentSessionDiagnostic[] = [...projectTrustDiagnostics, ...services.diagnostics];
			let created: Awaited<ReturnType<typeof createAgentSessionFromServices>>;
			if (cli === undefined) {
				created = await createAgentSessionFromServices({
					services,
					sessionManager: runtimeOptions.sessionManager,
					sessionStartEvent: runtimeOptions.sessionStartEvent,
					// A subagent runs a model its log names that the registry does not list as its parent runs it.
					model: runtimeOptions.subagentContext?.unlistedModel,
					// A grant activates every tool it names, so it names `run_code` only where `codeMode.enabled` is on.
					tools: settingsManager.getCodeModeEnabled() ? tools : tools.filter((name) => name !== "run_code"),
					allowUnlistedExtensionTools,
					excludeTools: options.toolPolicy?.denyTools,
					subagentToolManager: subagentManager,
					lspServerPool,
					// The worker's extensions reach its workspace's managed worktrees through the daemon.
					...(options.worktreeDaemon === undefined ? {} : { worktreeDaemon: options.worktreeDaemon }),
					...(options.createKeepAwake === undefined ? {} : { keepAwake: options.createKeepAwake() }),
				});
			} else {
				const { modelRegistry, resourceLoader } = services;
				if (cli.config.lsp) settingsManager.applyOverrides({ lsp: { enabled: true } });
				// As the CLI fails to start, an extension that does not load fails the open.
				diagnostics.push(
					...resourceLoader.getExtensions().errors.map(({ path, error }) => ({
						type: "error" as const,
						message: `Failed to load extension "${path}": ${error}`,
					})),
				);
				const modelPatterns = cli.modelScopePatterns ?? settingsManager.getEnabledModels();
				const scopedModels =
					modelPatterns && modelPatterns.length > 0
						? await resolveModelScope([...modelPatterns], modelRegistry)
						: [];
				const { sessionStartEvent, sessionManager } = runtimeOptions;
				const hasExistingSession = sessionStartEvent?.reason !== "new" && sessionManager.getBranch().length > 0;
				const built = buildSessionOptions(
					{ ...cli.config, ...cli.sessionOptions },
					scopedModels,
					hasExistingSession,
					modelRegistry,
					settingsManager,
				);
				diagnostics.push(...built.diagnostics);
				const sessionOptions = built.options;
				if (cli.config.apiKey !== undefined) {
					if (sessionOptions.model) authStorage.setRuntimeApiKey(sessionOptions.model.provider, cli.config.apiKey);
					else {
						diagnostics.push({
							type: "error",
							message: "--api-key requires a model to be specified via --model, --provider/--model, or --models",
						});
					}
				}
				created = await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					// A subagent runs with the model and thinking level its log names: its parent's as it started, its
					// own on a resume, and a model the registry does not list as the parent runs it. The TUI's `--model`
					// and `--thinking` select them for its own conversations.
					model: runtimeOptions.subagentContext
						? runtimeOptions.subagentContext.unlistedModel
						: sessionOptions.model,
					thinkingLevel: runtimeOptions.subagentContext ? undefined : sessionOptions.thinkingLevel,
					agentMode: sessionStartEvent ? undefined : sessionOptions.agentMode,
					scopedModels: sessionOptions.scopedModels,
					tools: sessionOptions.tools,
					allowUnlistedExtensionTools: sessionOptions.allowUnlistedExtensionTools,
					excludeTools: sessionOptions.excludeTools,
					noTools: sessionOptions.noTools,
					subagentToolManager: subagentManager,
					lspServerPool,
					// The worker's extensions reach its workspace's managed worktrees through the daemon.
					...(options.worktreeDaemon === undefined ? {} : { worktreeDaemon: options.worktreeDaemon }),
					...(options.createKeepAwake === undefined ? {} : { keepAwake: options.createKeepAwake() }),
				});
			}
			return {
				...created,
				services,
				diagnostics,
			};
		} catch (error) {
			const cleanupErrors: unknown[] = [];
			try {
				await subagentManager.dispose();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
			try {
				services.releaseGitContextProvider();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
			if (cleanupErrors.length > 0) {
				throw new AggregateError(
					[error, ...cleanupErrors],
					"Remote agent session creation failed and its untransferred services could not be disposed",
				);
			}
			throw error;
		}
	};

	let sessionTarget: Awaited<ReturnType<typeof createIrohRemoteSessionManager>>;
	try {
		const create = options.createSession;
		if (create !== undefined && cli !== undefined) {
			const store = await decideTuiSessionStore({
				agentDir,
				cwd: options.cwd,
				cli,
				decisions,
				profile: options.profile,
				sessionDir: create.sessionDir,
				onExtensionError: (message) => storeTrustDiagnostics.push({ type: "warning", message }),
			});
			const sessionManager = await SessionManager.create(options.cwd, store.sessionDir, { id: create.sessionId });
			const sessionRef = sessionManager.getSessionRef();
			sessionTarget = {
				sessionManager,
				selection: {
					kind: "created",
					sessionId: create.sessionId,
					...(sessionRef === undefined ? {} : { sessionRef }),
				},
			};
		} else {
			sessionTarget = await createIrohRemoteSessionManager(options, agentDir);
		}
	} catch (error) {
		return cleanupFailedIrohRemoteAgentRuntime(error, undefined, suppliedSessionManager);
	}
	let runtime: IrohRemoteAgentRuntime | undefined;
	let managerTransferred = false;
	try {
		const runtimeCwd = sessionTarget.sessionManager.getCwd();
		await options.validateCwd?.(runtimeCwd);
		managerTransferred = true;
		// Phones attach as clients; the daemon closes each conversation itself.
		const host = new ConversationHost({
			// A resumed subagent or move can originate outside the opener's relay.
			factory: bindConversationEnvironment(createRuntime),
			agentDir,
			extensionMode: "rpc",
			whenUnattached: "keep",
			...(options.worktreeDaemon === undefined ? {} : { worktreeDaemon: options.worktreeDaemon }),
		});
		const opened = await host.open(
			{ kind: "adopt", sessionManager: sessionTarget.sessionManager, cwd: runtimeCwd },
			{
				profile: options.profile,
				...(options.sessionStartEvent === undefined ? {} : { sessionStartEvent: options.sessionStartEvent }),
			},
		);
		if (opened.cancelled) throw new Error("Remote conversation open was cancelled");
		runtime = {
			host,
			conversation: opened.conversation,
			// A phone's conversations all load the project the daemon resolved; a TUI's, the project of its directory.
			projectTrusted: (cwd) =>
				resolveConversationProjectTrust(agentDir, cli === undefined ? projectCwd : cwd, decisions),
		};
		const errors = opened.conversation.diagnostics.filter((diagnostic) => diagnostic.type === "error");
		if (errors.length > 0) {
			throw new Error(errors.map((diagnostic) => diagnostic.message).join("\n"));
		}
		// A TUI opens without a model, as the CLI starts without one: its user logs in first.
		if (cli === undefined && !opened.conversation.session.model) {
			throw new Error(formatNoModelsAvailableMessage());
		}
		return { runtime, sessionSelection: sessionTarget.selection };
	} catch (error) {
		return cleanupFailedIrohRemoteAgentRuntime(
			error,
			runtime,
			managerTransferred ? undefined : sessionTarget.sessionManager,
		);
	}
}

/** The project trust a conversation opens with; with `resolve`, untrusted until its resources load and decide it for that project. */
interface ConversationTrust {
	readonly trusted: boolean;
	readonly resolve?: string;
}

/**
 * The project trust a TUI-opened conversation of `project` opens with: a
 * decision made for its project (`decisions`, else the opener's `session`
 * for a top-level conversation, which joins `decisions`), trusted when
 * nothing in it needs trust, untrusted in a managed worktree the daemon has
 * no record of; else resolved as its resources load.
 */
function conversationTrust(
	project: ConversationProject,
	decisions: Map<string, boolean>,
	session: ReadonlyMap<string, boolean> | undefined,
): ConversationTrust {
	const { projectCwd, trustPath } = project;
	const known = trustPath === undefined ? undefined : (decisions.get(trustPath) ?? session?.get(trustPath));
	if (trustPath !== undefined && known !== undefined) {
		decisions.set(trustPath, known);
		return { trusted: known };
	}
	if (!hasTrustRequiringProjectResources(projectCwd)) return { trusted: true };
	return trustPath === undefined ? { trusted: false } : { trusted: false, resolve: trustPath };
}

/** The project trust decisions a TUI-opened host starts with: its `--approve`/`--no-approve`, for the project of `cwd` only. */
export function cliTrustDecisions(
	agentDir: string,
	cwd: string,
	cli: WorkerCliOptions | undefined,
): Map<string, boolean> {
	const decisions = new Map<string, boolean>();
	const overrideProject = cli?.config.trust === undefined ? undefined : projectTrustPath(agentDir, cwd);
	if (overrideProject !== undefined && cli?.config.trust !== undefined)
		decisions.set(overrideProject, cli.config.trust);
	return decisions;
}

/** Where a TUI's conversation in a project is stored once that project's trust is decided, and the decision. */
export interface TuiSessionStore {
	readonly sessionDir: string;
	/** The project's trust as decided for the opener; none when the project has no trust path or nothing decided it. */
	readonly projectTrust?: ProjectTrustDecision;
}

/**
 * Decide the project trust of the TUI's top-level conversation in `cwd` before its log exists, as its resources
 * would as they load: a decision made for the project before (`decisions`, else the opener's session), trusted
 * when nothing in it needs trust, else the user/global and `-e` extensions' `project_trust` hooks, the saved
 * decision, `defaultProjectTrust`, then the prompt the opener answers. A decision joins `decisions` and the
 * opener's session; a prompt closed without one leaves the project untrusted for this host only. Resolves the store
 * the conversation is stored in: `sessionDir`, else the one its settings name with that trust, else the default.
 */
export async function decideTuiSessionStore(options: {
	readonly agentDir: string;
	readonly cwd: string;
	readonly cli: WorkerCliOptions;
	readonly decisions: Map<string, boolean>;
	readonly profile: string | undefined;
	readonly sessionDir: string | undefined;
	readonly onExtensionError: (message: string) => void;
}): Promise<TuiSessionStore> {
	const { agentDir, cli, decisions } = options;
	const project = resolveConversationProject(agentDir, options.cwd);
	const trust = conversationTrust(project, decisions, cli.trust.session);
	let trusted = trust.trusted;
	const trustPath = trust.resolve;
	if (trustPath !== undefined) {
		const settingsManager = createConversationSettings(project.projectCwd, agentDir, {
			profile: options.profile,
			projectTrusted: false,
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd: project.projectCwd,
			agentDir,
			settingsManager,
			additionalExtensionPaths: cli.config.extensions,
			noExtensions: cli.config.noExtensions,
		});
		const projectTrustContext = cli.trust.opener(trustPath);
		const decided = await decideProjectTrust({
			cwd: trustPath,
			resourcesCwd: project.projectCwd,
			trustStore: new ProjectTrustStore(agentDir),
			defaultProjectTrust: settingsManager.getDefaultProjectTrust(),
			extensionsResult: await resourceLoader.loadProjectTrustExtensions(),
			projectTrustContext,
			onExtensionError: options.onExtensionError,
		});
		// The terminal whose open this is left before it answered: nothing opens, and its next open asks again.
		if (decided === undefined && !projectTrustContext.hasUI) {
			throw new Error("The terminal that opened the conversation left before it answered the trust prompt");
		}
		if (decided !== undefined) cli.trust.session.set(trustPath, decided);
		trusted = decided ?? false;
		decisions.set(trustPath, trusted);
	}
	const settingsDir = createConversationSettings(project.projectCwd, agentDir, {
		profile: options.profile,
		projectTrusted: trusted,
	}).getSessionDir();
	// Only what the opener's session holds is a decision: a prompt closed without an answer asks again next time.
	const decided = project.trustPath === undefined ? undefined : cli.trust.session.get(project.trustPath);
	return {
		// A relative store is the conversation's directory's, as in-process: the worker runs in its workspace's root.
		sessionDir: resolvePath(options.sessionDir ?? settingsDir ?? getDefaultSessionDir(agentDir), options.cwd),
		...(project.trustPath === undefined || decided === undefined
			? {}
			: { projectTrust: { path: project.trustPath, trusted: decided } }),
	};
}

/** The trust prompts of a conversation no client asked for (a subagent's, a remote client's move): nobody answers. */
function trustContextWithoutUI(cwd: string): ProjectTrustContext {
	return {
		cwd,
		mode: "rpc",
		hasUI: false,
		ui: {
			select: async () => undefined,
			confirm: async () => false,
			input: async () => undefined,
			notify: () => {},
		},
	};
}

async function cleanupFailedIrohRemoteAgentRuntime(
	error: unknown,
	runtime: IrohRemoteAgentRuntime | undefined,
	ownedSessionManager: SessionManager | undefined,
): Promise<never> {
	const cleanupErrors: unknown[] = [];
	if (runtime) {
		try {
			await runtime.host.close(runtime.conversation);
		} catch (cleanupError) {
			cleanupErrors.push(cleanupError);
		}
	} else if (ownedSessionManager) {
		try {
			await ownedSessionManager.closePersistence();
		} catch (cleanupError) {
			cleanupErrors.push(cleanupError);
		}
	}
	if (cleanupErrors.length === 0) throw error;

	const aggregate = new AggregateError(
		[error, ...cleanupErrors],
		error instanceof Error ? error.message : String(error),
	);
	if (typeof error === "object" && error !== null) {
		const metadata = error as {
			outcome?: unknown;
			retryAfterMs?: unknown;
			sessionId?: unknown;
			workspace?: unknown;
		};
		Object.assign(aggregate, {
			...(typeof metadata.outcome === "string" ? { outcome: metadata.outcome } : {}),
			...(typeof metadata.retryAfterMs === "number" ? { retryAfterMs: metadata.retryAfterMs } : {}),
			...(typeof metadata.sessionId === "string" ? { sessionId: metadata.sessionId } : {}),
			...(typeof metadata.workspace === "string" ? { workspace: metadata.workspace } : {}),
		});
	}
	throw aggregate;
}

async function createIrohRemoteSessionManager(
	options: IrohRemoteAgentRuntimeOptions,
	agentDir: string,
): Promise<{ sessionManager: SessionManager; selection: IrohRemoteAgentRuntimeSessionSelection }> {
	const resolved =
		options.resolvedSessionTarget ??
		(await resolveIrohRemoteSessionTarget(
			getSessionTarget(options),
			{ name: "", path: options.cwd },
			createSessionManagerTargetStore(options.cwd, options.sessionDir ?? getDefaultSessionDir(agentDir), {
				listAll: true,
				preserveSessionCwd: true,
			}),
		));
	return {
		sessionManager: resolved.sessionManager,
		selection: toSessionSelection(resolved),
	};
}

function toSessionSelection(
	resolved: ResolvedSessionTargetWithManager<SessionManager>,
): IrohRemoteAgentRuntimeSessionSelection {
	if (resolved.selection === "created") {
		return {
			kind: "created",
			...(resolved.sessionRef === undefined ? {} : { sessionRef: resolved.sessionRef }),
			sessionId: resolved.sessionId,
		};
	}
	return {
		kind: resolved.selection,
		requestedSessionId: resolved.requestedSessionId ?? resolved.sessionId,
		...(resolved.sessionRef === undefined ? {} : { sessionRef: resolved.sessionRef }),
		sessionId: resolved.sessionId,
	};
}

function getSessionTarget(options: IrohRemoteAgentRuntimeOptions): IrohRemoteSessionTarget {
	const target = getConversationTarget(options);
	if (target.target === "last") {
		return target.resumeSessionId === undefined
			? { kind: "last" }
			: { kind: "last", resumeSessionId: target.resumeSessionId };
	}
	if (target.target === "session") {
		return { kind: "session", sessionId: target.sessionId };
	}
	return target.sessionId === undefined ? { kind: "last" } : { kind: "new", sessionId: target.sessionId };
}

function getConversationTarget(options: IrohRemoteAgentRuntimeOptions): IrohRemoteAgentRuntimeConversationTarget {
	if (options.conversationTarget !== undefined) {
		return options.conversationTarget;
	}
	if (options.resumeSessionId !== undefined) {
		return { target: "last", resumeSessionId: options.resumeSessionId };
	}
	return { target: "new" };
}
