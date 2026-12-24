/**
 * Local test harness for the new coding-agent test suite.
 */

import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentTool,
	CONVERSATION_LOG_READ_LIMIT_MAX,
	type ConversationLog,
	type ConversationLogEntry,
	fold,
	InMemoryConversationLog,
	uuidv7,
} from "@hansjm10/volt-agent-core";
import {
	createFauxProvider,
	type DeepReadonly,
	type FauxModelDefinition,
	type FauxPromptCacheRefresh,
	type FauxProvider,
	type FauxResponseStep,
	type Model,
	type PromptCacheRefreshCheck,
} from "@hansjm10/volt-ai";
import { expect } from "vitest";
import { AgentSession, type AgentSessionConfig, type AgentSessionEvent } from "../../src/core/agent-session.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { SqliteConversationLog } from "../../src/core/conversation-log/sqlite-conversation-log.ts";
import type { ExtensionRunner } from "../../src/core/extensions/index.ts";
import type { LspServerPool } from "../../src/core/lsp/server-pool.ts";
import type { McpManager } from "../../src/core/mcp/manager.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import { ModelRegistry } from "../../src/core/model-registry.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import type { Settings } from "../../src/core/settings-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import type { SubagentToolManager } from "../../src/core/tools/subagent.ts";
import type { SessionWorktreeDaemon } from "../../src/daemon/session-worktree.ts";
import type { ExtensionFactory, ExtensionServicesLimits, ResourceLoader } from "../../src/index.ts";
import { createAgentSessionTestControl } from "../agent-session-test-control.ts";
import { FaultyConversationLog, injectFaultyLog } from "../utilities/faulty-log.ts";
import { type SeedLogBuild, type SeedModel, seedLog } from "../utilities/seed-log.ts";
import {
	type CreateTestExtensionsResultInput,
	createTestExtensionsResult,
	createTestResourceLoader,
} from "../utilities.ts";

type MessageTextPart = { type: "text"; text: string };

export function getMessageText(message: unknown): string {
	if (!message || typeof message !== "object" || !("content" in message)) {
		return "";
	}
	const content = (message as { content?: string | Array<{ type: string; text?: string }> }).content;
	if (content === undefined) {
		return "";
	}
	if (typeof content === "string") {
		return content;
	}
	return content
		.filter((part): part is MessageTextPart => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

export function getUserTexts(harness: Harness): string[] {
	return harness.session.messages
		.filter((message) => message.role === "user")
		.map((message) => getMessageText(message));
}

export function getAssistantTexts(harness: Harness): string[] {
	return harness.session.messages
		.filter((message) => message.role === "assistant")
		.map((message) => getMessageText(message));
}

export interface HarnessOptions {
	agentDir?: string;
	/** Provider identity for tests of provider-specific runtime policy; requests still use faux. */
	provider?: string;
	/** Exercise an adapter-specific request path with a scripted faux transport. */
	api?: string;
	/** Optional faux streaming pace for tests that interrupt an unfinished provider response. */
	tokensPerSecond?: number;
	models?: FauxModelDefinition[];
	settings?: Partial<Settings>;
	extensionServicesLimits?: Partial<ExtensionServicesLimits>;
	systemPrompt?: string;
	tools?: AgentTool[];
	initialActiveToolNames?: string[];
	allowedToolNames?: string[];
	excludedToolNames?: string[];
	subagentToolManager?: SubagentToolManager;
	resourceLoader?: ResourceLoader;
	extensionFactories?: Array<ExtensionFactory | CreateTestExtensionsResultInput>;
	withConfiguredAuth?: boolean;
	/** Select the faux model for the session (the default); without it the log names no model. */
	selectModel?: boolean;
	/** Inject a persisted manager when a test needs to exercise session reload behavior. */
	sessionManager?: SessionManager;
	/**
	 * Build the session from a conversation log instead: `"memory"` (the default
	 * with `seed`) for an in-memory log, `"sqlite"` for a persisted session in
	 * the harness temp directory, or a log to use as given, such as an
	 * `InMemoryConversationLog`. The session writes through a
	 * `FaultyConversationLog`, exposed as `harness.log`.
	 */
	log?: "memory" | "sqlite" | ConversationLog;
	/** Entries committed to the log before the session opens; assistant messages name the faux model. */
	seed?: SeedLogBuild;
	/** The session's working directory. Defaults to the harness temp dir. */
	cwd?: string;
	/** Project root for project-scoped services such as LSP. Defaults to the harness temp dir. */
	projectCwd?: string;
	/** Share language servers with other sessions using the same pool. */
	lspServerPool?: LspServerPool;
	/** The session's MCP servers, whose tools it offers unless `tools` replaces them. The session disposes it. */
	mcpManager?: McpManager;
	/** The daemon's managed worktrees, as a daemon-hosted session reaches them. */
	worktreeDaemon?: SessionWorktreeDaemon;
	/** Give the faux provider a prompt-cache refresh and wire the session to it. */
	refreshPromptCache?: true | FauxPromptCacheRefresh;
	/** Which request options the faux refresh supports; omitted means all of them. */
	canRefreshPromptCache?: PromptCacheRefreshCheck;
	/** What opens the session that checks a finished goal; its requests take the harness's responses in turn. */
	createSession?: AgentSessionConfig["createSession"];
}

export interface Harness {
	session: AgentSession;
	control: ReturnType<typeof createAgentSessionTestControl>;
	sessionManager: SessionManager;
	/** The log the session writes, for fault injection, when it was built from a log (`log` or `seed`). */
	log: FaultyConversationLog | undefined;
	settingsManager: SettingsManager;
	authStorage: AuthStorage;
	faux: FauxProvider;
	models: [Model<string>, ...Model<string>[]];
	getModel(): Model<string>;
	getModel(modelId: string): Model<string> | undefined;
	setResponses: (responses: FauxResponseStep[]) => void;
	appendResponses: (responses: FauxResponseStep[]) => void;
	getPendingResponseCount: () => number;
	events: DeepReadonly<AgentSessionEvent>[];
	eventsOfType<T extends AgentSessionEvent["type"]>(type: T): Extract<DeepReadonly<AgentSessionEvent>, { type: T }>[];
	tempDir: string;
	/** The `scratch.root` of the harness's sessions: outside `tempDir`, which tests use as a repository. */
	scratchRoot: string;
	cleanup: () => Promise<void>;
}

/**
 * A model registry over the harness's credentials whose client streams the harness's faux provider,
 * for sessions created outside the harness (the registry `createAgentSession` would create for `agentDir`).
 */
export function createFauxModelRegistry(harness: Harness, agentDir = harness.tempDir): ModelRegistry {
	const registry = ModelRegistry.create(harness.authStorage, join(agentDir, "models.json"));
	registry.client.registerProvider(harness.faux);
	return registry;
}

/** A session manager over a (seeded) conversation log, writing through a fault-injecting wrapper. */
async function openLogSession(
	options: HarnessOptions,
	tempDir: string,
	model: SeedModel,
): Promise<{ sessionManager: SessionManager; log: FaultyConversationLog }> {
	if (options.sessionManager) throw new Error("A harness takes either a session manager or a log");
	const seed = options.seed;
	if (options.log === "sqlite") {
		const created = await SqliteConversationLog.create({ sessionDirectory: join(tempDir, "sessions"), cwd: tempDir });
		try {
			if (seed) await seedLog(created, seed, { model });
		} finally {
			await created.close();
		}
		const sessionManager = await SessionManager.open(created.ref);
		return { sessionManager, log: injectFaultyLog(sessionManager) };
	}
	const log =
		options.log === undefined || options.log === "memory" ? new InMemoryConversationLog(uuidv7()) : options.log;
	if (seed) await seedLog(log, seed, { model });
	const faulty = log instanceof FaultyConversationLog ? log : new FaultyConversationLog(log);
	return { sessionManager: await SessionManager.openInMemory(faulty), log: faulty };
}

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
	// Leave room for nested worktree/quarantine paths within Git for Windows' path limit.
	const tempDir = mkdtempSync(join(tmpdir(), "volt-"));
	const scratchRoot = mkdtempSync(join(tmpdir(), "volt-scratch-"));
	const fauxProvider = createFauxProvider({
		provider: options.provider,
		api: options.api,
		models: options.models,
		tokensPerSecond: options.tokensPerSecond,
		...(options.refreshPromptCache === undefined ? {} : { refreshPromptCache: options.refreshPromptCache }),
		...(options.canRefreshPromptCache === undefined ? {} : { canRefreshPromptCache: options.canRefreshPromptCache }),
	});
	fauxProvider.setResponses([]);
	const model = fauxProvider.getModel();
	const toolMap = options.tools ? Object.fromEntries(options.tools.map((tool) => [tool.name, tool])) : undefined;
	const withConfiguredAuth = options.withConfiguredAuth ?? true;
	const extensionRunnerRef: { current?: ExtensionRunner } = {};

	const fromLog =
		options.log !== undefined || options.seed !== undefined
			? await openLogSession(options, tempDir, model)
			: undefined;
	const sessionManager = fromLog?.sessionManager ?? options.sessionManager ?? SessionManager.inMemory();
	// Faux bash calls name only what the test needs, so a description is optional unless a test requires one.
	const settingsManager = SettingsManager.inMemory({
		scratch: { root: scratchRoot },
		requireBashDescription: false,
		...options.settings,
	});

	const authStorage = AuthStorage.inMemory();
	if (withConfiguredAuth) {
		authStorage.setRuntimeApiKey(model.provider, "faux-key");
	}
	const modelRegistry = ModelRegistry.inMemory(authStorage);
	modelRegistry.client.registerProvider(fauxProvider);
	if (withConfiguredAuth) {
		modelRegistry.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			apiKey: "faux-key",
			api: fauxProvider.api,
			models: fauxProvider.models.map((registeredModel) => ({
				id: registeredModel.id,
				name: registeredModel.name,
				api: registeredModel.api,
				reasoning: registeredModel.reasoning,
				input: registeredModel.input,
				cost: registeredModel.cost,
				contextWindow: registeredModel.contextWindow,
				maxTokens: registeredModel.maxTokens,
				baseUrl: registeredModel.baseUrl,
			})),
		});
	}

	const extensionsResult = options.extensionFactories
		? await createTestExtensionsResult(options.extensionFactories, tempDir)
		: undefined;
	const resourceLoader =
		options.resourceLoader ??
		createTestResourceLoader({
			...(extensionsResult === undefined ? {} : { extensionsResult }),
			systemPrompt: options.systemPrompt ?? "You are a test assistant.",
		});

	const session = await AgentSession.create({
		sessionManager,
		...(options.selectModel === false ? {} : { model }),
		thinkingLevel: "off",
		streamFn: modelRegistry.client.streamSimple,
		...(options.refreshPromptCache === undefined ? {} : { promptCacheRefresh: modelRegistry.client }),
		convertToLlm,
		settingsManager,
		extensionServicesLimits: options.extensionServicesLimits,
		cwd: options.cwd ?? tempDir,
		...(options.projectCwd === undefined ? {} : { workRoot: options.projectCwd }),
		agentDir: options.agentDir ?? tempDir,
		modelRegistry,
		resourceLoader,
		baseToolsOverride: toolMap,
		initialActiveToolNames: options.initialActiveToolNames,
		allowedToolNames: options.allowedToolNames,
		excludedToolNames: options.excludedToolNames,
		subagentToolManager: options.subagentToolManager,
		...(options.lspServerPool === undefined ? {} : { lspServerPool: options.lspServerPool }),
		...(options.mcpManager === undefined ? {} : { mcpManager: options.mcpManager }),
		...(options.worktreeDaemon === undefined ? {} : { worktreeDaemon: options.worktreeDaemon }),
		...(options.createSession === undefined ? {} : { createSession: options.createSession }),
		extensionRunnerRef,
	});
	const control = createAgentSessionTestControl(session);

	const events: DeepReadonly<AgentSessionEvent>[] = [];
	session.subscribe((event) => {
		events.push(event);
	});

	const harness: Harness = {
		session,
		control,
		sessionManager,
		log: fromLog?.log,
		settingsManager,
		authStorage,
		faux: fauxProvider,
		models: fauxProvider.models,
		getModel: fauxProvider.getModel,
		setResponses: fauxProvider.setResponses,
		appendResponses: fauxProvider.appendResponses,
		getPendingResponseCount: fauxProvider.getPendingResponseCount,
		events,
		eventsOfType<T extends AgentSessionEvent["type"]>(type: T) {
			return events.filter(
				(event): event is Extract<DeepReadonly<AgentSessionEvent>, { type: T }> => event.type === type,
			);
		},
		tempDir,
		scratchRoot,
		async cleanup() {
			assertSessionViewMatchesLog(harness, await rereadSessionLog(harness));
			session.dispose();
			try {
				await session.waitForClosed();
			} finally {
				for (const directory of [tempDir, scratchRoot]) {
					await rm(directory, {
						recursive: true,
						force: true,
						...(process.platform === "win32" ? { maxRetries: 10, retryDelay: 50 } : {}),
					});
				}
			}
		},
	};
	return harness;
}

/** Hold the MCP preparation that a session's switch out of Plan mode awaits. */
export function holdBuildPreparation(session: AgentSession): { reached: Promise<void>; release: () => void } {
	const tools = (session as unknown as { _tools: { prepareUnrestrictedMcpForBuild(): Promise<void> } })._tools;
	const reached = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	tools.prepareUnrestrictedMcpForBuild = async () => {
		reached.resolve();
		await released.promise;
	};
	return { reached: reached.promise, release: released.resolve };
}

/** Whether the harness session still serves its log: not disposed, not lost, and quiescent. */
function servesLog(harness: Harness): boolean {
	const session = harness.session as unknown as { _disposed: boolean; _lostError: Error | undefined };
	return !session._disposed && session._lostError === undefined && !harness.session.isBusy;
}

/** Every entry of the log the session's conversation writes, read back from the log. */
async function rereadSessionLog(harness: Harness): Promise<ConversationLogEntry[] | undefined> {
	if (!servesLog(harness)) return undefined;
	const log = (harness.control.conversation as unknown as { log: ConversationLog }).log;
	const entries: ConversationLogEntry[] = [];
	for (;;) {
		const page = await log.read(entries.length, CONVERSATION_LOG_READ_LIMIT_MAX);
		entries.push(...page.entries);
		if (page.entries.length === 0 || entries.length >= page.lastOrdinal) return entries;
	}
}

/**
 * The suite invariant: folding the session's log yields the session's view
 * of it, both the conversation's state and the session manager's projection.
 */
export function assertSessionViewMatchesLog(
	harness: Harness,
	entries: readonly ConversationLogEntry[] | undefined,
): void {
	if (entries === undefined || !servesLog(harness)) return;
	const folded = fold(entries);
	const state = harness.control.conversation.state;
	const { sessionManager } = harness;
	const managerState = sessionManager.getConversationState();
	const context = managerState.context;
	const view = {
		ordinal: state.ordinal,
		managerOrdinal: sessionManager.getOrdinal(),
		leafId: state.leafId,
		managerLeafId: sessionManager.getLeafId(),
		messages: state.context.messages,
		managerMessages: context.messages,
		model: state.context.model,
		managerModel: context.model,
		thinkingLevel: state.context.thinkingLevel,
		managerThinkingLevel: context.thinkingLevel,
		fastMode: state.context.fastMode,
		managerFastMode: context.fastMode,
		managerPlanning: managerState.planning,
		managerName: sessionManager.getSessionName() ?? null,
		managerLabels: [...managerState.labels],
		clientInputs: [...state.clientInputs.inputs.values()].map((record) => [record.clientMessageId, record.state]),
		managerClientInputs: [...folded.clientInputs.inputs.keys()].map((id) => [
			id,
			sessionManager.getClientInput(id)?.state,
		]),
	};
	const expected = {
		ordinal: folded.ordinal,
		managerOrdinal: folded.ordinal,
		leafId: folded.leafId,
		managerLeafId: folded.leafId,
		messages: folded.context.messages,
		managerMessages: folded.context.messages,
		model: folded.context.model,
		managerModel: folded.context.model,
		thinkingLevel: folded.context.thinkingLevel,
		managerThinkingLevel: folded.context.thinkingLevel,
		fastMode: folded.context.fastMode,
		managerFastMode: folded.context.fastMode,
		managerPlanning: folded.planning,
		managerName: folded.name,
		managerLabels: [...folded.labels],
		clientInputs: [...folded.clientInputs.inputs.values()].map((record) => [record.clientMessageId, record.state]),
		managerClientInputs: [...folded.clientInputs.inputs.values()].map((record) => [
			record.clientMessageId,
			record.state,
		]),
	};
	expect(view, "the fold of the session's log equals the session's view").toEqual(expected);
}
