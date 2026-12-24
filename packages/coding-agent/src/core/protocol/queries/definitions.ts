import type { ThinkingLevel } from "@hansjm10/volt-agent-core";
import type { Api, Model } from "@hansjm10/volt-ai";
import {
	CONTENT_TEXT_MAX_SCALARS,
	type IntentShortcut,
	type QueryName,
	type QueryResult,
	type RemoteCapability,
	type RpcSessionListItem,
} from "@hansjm10/volt-protocol";
import { remoteReviewEngineView, reviewEngineView, standardReviewOptions } from "../../extensions/inventory.ts";
import type { ExtensionRunner } from "../../extensions/runner.ts";
import type { SessionPage, SessionPageRange } from "../../host/session-summaries.ts";
import { getMcpRpcCapabilities, listMcpRpcServers } from "../../mcp/rpc.ts";
import type { McpGatewayExecutionContext } from "../../mcp/types.ts";
import { listAuthProviders } from "../../provider-auth.ts";
import { toIrohRemoteAgentOptionsCatalogModel } from "../../remote/iroh/agent-options.ts";
import { getReviewGeneral } from "../../review-links.ts";
import { projectReviewRun } from "../../review-projection.ts";
import { getCanonicalReviewRun, listCanonicalReviewRuns } from "../../review-state.ts";
import { createReviewFileMetadata } from "../../review-target-metadata.ts";
import { activeReviewFiles } from "../../review-work.ts";
import type { SubscriptionUsageReport } from "../../subscription-usage.ts";
import { plainOutput } from "../../ui/ansi-tokens.ts";
import type { WorkOutput } from "../../work/registry.ts";
import { targetOf } from "../intents/conversation.ts";
import { mcpManagerOf, workspaceService } from "../intents/host.ts";
import { intentRegistry } from "../intents/index.ts";
import { listReviewRefs, runReviewDiscussion } from "../intents/review.ts";
import { intentStateOf } from "../intents/state.ts";
import { type IntentContext, missingCapability, WorkspaceIntentError } from "../intents/types.ts";
import { conversationInfoQuery, resourcesQuery, toolsQuery } from "./conversation.ts";
import {
	editorCompletionsQuery,
	extensionRemoteCommandsQuery,
	extensionSettingsQuery,
	extensionsQuery,
} from "./extensions.ts";
import { contentQuery, historyQuery } from "./log.ts";
import { defineQuery, type QueryDefinition, QueryRejectedError } from "./types.ts";

const observe = ["conversation.observe.v1"] as const;
const integrations = ["integrations.manage.v1"] as const;
const hostManage = ["host.manage.v1"] as const;

// ============================================================================
// Intents
// ============================================================================

/**
 * The keys the active extensions bind, the last extension's binding of a key
 * winning, to intents the client may invoke. A client keeps them off its
 * reserved keys.
 */
function extensionShortcuts(runner: ExtensionRunner, invocable: ReadonlySet<string>): IntentShortcut[] {
	const byKey = new Map<string, IntentShortcut>();
	for (const extension of runner.getExtensions()) {
		for (const [key, shortcut] of extension.shortcuts) {
			const normalized = key.toLowerCase();
			byKey.delete(normalized);
			if (!invocable.has(shortcut.intent)) continue;
			byKey.set(normalized, {
				key: normalized,
				intent: shortcut.intent,
				...(shortcut.description === undefined ? {} : { description: shortcut.description }),
			});
		}
	}
	return [...byKey.values()];
}

/** The triggers of the completion providers the client may ask: a remote one only those that opted in. */
function completionTriggers(runner: ExtensionRunner, ctx: IntentContext): string[] {
	const providers = runner.getCompletionProviders();
	return [
		...new Set(
			providers
				.filter((provider) => ctx.profile.name === "local" || provider.remote)
				.map((provider) => provider.trigger),
		),
	];
}

export const intentsQuery = defineQuery({
	name: "intents",
	scope: "conversation",
	remote: "safe",
	requires: observe,
	async run(ctx) {
		const view = { state: intentStateOf(ctx.target?.session), services: ctx.services, profile: ctx.profile };
		const intents = intentRegistry.descriptors(view, ctx.target);
		const runner = ctx.target?.session.extensionRunner;
		return {
			intents,
			shortcuts: runner ? extensionShortcuts(runner, new Set(intents.map((intent) => intent.name))) : [],
			completionTriggers: runner ? completionTriggers(runner, ctx) : [],
		};
	},
});

export const intentCompletionsQuery = defineQuery({
	name: "intent_completions",
	scope: "conversation",
	remote: "safe",
	requires: observe,
	async run(ctx, params) {
		return { completions: await intentRegistry.complete(ctx, params.intent, params.field, params.prefix ?? "") };
	},
});

// ============================================================================
// Catalogs
// ============================================================================

export const modelsQuery = defineQuery({
	name: "models",
	scope: "conversation",
	remote: "safe",
	requires: ["model.select.v1"],
	async run(ctx) {
		const { session } = targetOf(ctx);
		// Reload credentials and models from disk so logins, logouts, and API keys
		// saved by other volt processes become selectable without a host restart.
		const registry = session.modelRegistry;
		registry.refreshFromDisk();
		const models = await registry.getAvailable();
		const scoped = session.scopedModels.filter((scopedModel) => registry.hasConfiguredAuth(scopedModel.model));
		const cycleScope: ReadonlyArray<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }> =
			session.scopedModels.length > 0 ? scoped : models.map((model) => ({ model }));
		// It names a path on this machine, so it stays with clients in the host's trust domain.
		const error = ctx.profile.name === "local" ? registry.getError() : undefined;
		return {
			models: models.map((model) => ({
				...toIrohRemoteAgentOptionsCatalogModel(model),
				auth: registry.isUsingOAuth(model) ? ("oauth" as const) : ("api_key" as const),
			})),
			cycleScope: cycleScope.map(({ model, thinkingLevel }) => ({
				provider: model.provider,
				modelId: model.id,
				...(thinkingLevel === undefined ? {} : { thinkingLevel }),
			})),
			...(error === undefined ? {} : { error }),
		};
	},
});

/** A session list item as a remote client sees it: without the host paths and lineage only local clients read. */
function remoteSessionItem(item: RpcSessionListItem): RpcSessionListItem {
	const { cwd: _cwd, parentSessionId: _parentSessionId, sessionDir: _sessionDir, ...rest } = item;
	return rest;
}

/** `scope` and `search` are local-only: a remote client lists its workspace's sessions alone. */
export const sessionsQuery = defineQuery({
	name: "sessions",
	// A remote host lists its workspace's sessions without a conversation (a workspace stream).
	scope: "host",
	remote: "safe",
	requires: observe,
	async run(ctx, params) {
		const remote = ctx.profile.name === "remote";
		if (remote && (params.scope !== undefined || params.search !== undefined)) {
			throw new QueryRejectedError("not_allowed", "Session scope and search are not available over remote host");
		}
		const listWorkspace = ctx.services.workspace?.listSessions;
		if (listWorkspace && (params.scope !== undefined || params.search !== undefined)) {
			throw new QueryRejectedError("invalid_input", "This host lists its workspace's sessions alone");
		}
		const start = params.cursor === undefined ? 0 : Number(params.cursor);
		if (
			!Number.isSafeInteger(start) ||
			start < 0 ||
			(String(start) !== params.cursor && params.cursor !== undefined)
		) {
			throw new QueryRejectedError("invalid_input", "Unknown sessions cursor");
		}
		const range: SessionPageRange = { start, ...(params.limit === undefined ? {} : { limit: params.limit }) };
		const { sessions, hasMore }: SessionPage<RpcSessionListItem> = listWorkspace
			? await listWorkspace(range)
			: await targetOf(ctx).conversation.listSessions(range, {
					...(params.scope === undefined ? {} : { scope: params.scope }),
					...(params.search === undefined ? {} : { search: params.search }),
				});
		return {
			sessions: remote ? sessions.map(remoteSessionItem) : sessions,
			hasMore,
			nextCursor: hasMore ? String(start + sessions.length) : null,
		};
	},
});

/** A setting the host could not read (an invalid stored value) is left out. */
function readable<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch {
		return undefined;
	}
}

export const settingsQuery = defineQuery({
	name: "settings",
	scope: "conversation",
	remote: "safe",
	requires: observe,
	async run(ctx) {
		const { session } = targetOf(ctx);
		const settings = session.settingsManager;
		const model = session.model;
		const shared = {
			steeringMode: session.steeringMode,
			followUpMode: session.followUpMode,
			autoCompaction: session.autoCompactionEnabled,
			autoRetry: session.autoRetryEnabled,
			profile: settings.getActiveProfile() ?? "",
		};
		// The rest stays with clients in the host's trust domain.
		if (ctx.profile.name !== "local") return shared;
		const keepAlive = settings.getPromptCacheKeepAlive();
		const httpIdleTimeoutMs = readable(() => settings.getHttpIdleTimeoutMs());
		return {
			...shared,
			compactionThresholdTokens: model ? settings.getCompactionThresholdTokens(`${model.provider}/${model.id}`) : 0,
			profiles: settings.getProfileNames(),
			personality: settings.getPersonality(),
			transport: settings.getTransport(),
			reviewModel: settings.getReviewModel() ?? null,
			reviewVerifierModel: settings.getReviewVerifierModel() ?? null,
			promptCacheKeepAlive: keepAlive.enabled ? keepAlive.idleWindowMs / 60_000 : ("off" as const),
			imageAutoResize: settings.getImageAutoResize(),
			blockImages: settings.getBlockImages(),
			...(httpIdleTimeoutMs === undefined ? {} : { httpIdleTimeoutMs }),
			enableInstallTelemetry: settings.getEnableInstallTelemetry(),
			warnings: settings.getWarnings(),
		};
	},
});

/** The provider usage a client sees: limits and errors, never provider metadata. */
export function projectSubscriptionUsageReport(report: SubscriptionUsageReport): QueryResult<"subscription_usage"> {
	if (report.status !== "providers") {
		return { status: report.status };
	}
	return {
		status: "providers",
		providers: report.providers.map((provider) => {
			if (provider.result.status === "error") {
				return {
					providerId: provider.providerId,
					result: {
						status: "error",
						error: {
							code: provider.result.error.code,
							message: provider.result.error.message,
						},
					},
				};
			}
			const snapshot = provider.result.snapshot;
			return {
				providerId: provider.providerId,
				result: {
					status: "success",
					snapshot: {
						providerId: provider.providerId,
						fetchedAt: snapshot.fetchedAt,
						...(snapshot.plan === undefined ? {} : { plan: snapshot.plan }),
						limits: snapshot.limits.map((limit) => ({
							id: limit.id,
							label: limit.label,
							usedPercent: limit.usedPercent,
							...(limit.resetsAt === undefined ? {} : { resetsAt: limit.resetsAt }),
							...(limit.windowDurationMs === undefined ? {} : { windowDurationMs: limit.windowDurationMs }),
							...(limit.limitReached === undefined ? {} : { limitReached: limit.limitReached }),
						})),
					},
				},
			};
		}),
	};
}

export const subscriptionUsageQuery = defineQuery({
	name: "subscription_usage",
	scope: "conversation",
	remote: "safe",
	requires: ["host.manage.v1"],
	async run(ctx) {
		const { session } = targetOf(ctx);
		const service = ctx.services.subscriptionUsage;
		if (!service) throw new QueryRejectedError("unavailable", "Subscription usage is not available in this host");
		return projectSubscriptionUsageReport(await service.fetch(session.modelRegistry, session.model?.provider));
	},
});

export const hostStatusQuery = defineQuery({
	name: "host_status",
	scope: "host",
	remote: "safe",
	requires: observe,
	async run(ctx) {
		const keepAwake = ctx.services.keepAwake;
		if (!keepAwake) throw new QueryRejectedError("unavailable", "unsupported_remote_command");
		const theme = ctx.services.hostTheme?.();
		const pushDelivery = ctx.services.pushDelivery?.();
		return {
			keepAwake: keepAwake.status(),
			...(pushDelivery === undefined ? {} : { pushDelivery }),
			...(theme === undefined ? {} : { theme: { themeName: theme.themeName, tokens: { ...theme.tokens } } }),
		};
	},
});

export const webSearchStatusQuery = defineQuery({
	name: "web_search_status",
	scope: "host",
	remote: "safe",
	requires: integrations,
	async run(ctx) {
		const webSearchKey = ctx.services.webSearchKey;
		if (!webSearchKey) throw new QueryRejectedError("unavailable", "unsupported_remote_command");
		return { webSearch: { configured: webSearchKey.configured } };
	},
});

export const subagentDefinitionsQuery = defineQuery({
	name: "subagent_definitions",
	scope: "conversation",
	remote: "unsafe",
	requires: observe,
	async run(ctx) {
		const subagents = ctx.services.subagents;
		if (!subagents) throw new QueryRejectedError("unavailable", "Subagents are not available in this host");
		return subagents.list();
	},
});

/**
 * The output of work `workId` and the capabilities a remote client needs to
 * read it: of the target conversation's work, or of a closed child's log,
 * whose records keep the output of their finished work and what their kind
 * required when they started.
 */
function workOutputOf(
	ctx: IntentContext,
	workId: string,
): { readonly requires: readonly RemoteCapability[]; readonly output: WorkOutput | undefined } {
	if (ctx.closedLog) {
		const record = ctx.closedLog.getConversationState().work.get(workId);
		if (!record) return { requires: [], output: undefined };
		const kept = record.result?.output;
		return {
			requires: record.requires ?? [],
			output: { text: kept?.text ?? "", truncated: kept?.truncated ?? false, final: record.outcome !== undefined },
		};
	}
	const { work } = targetOf(ctx).conversation;
	return { requires: work.requires(workId), output: work.output(workId) };
}

export const workOutputQuery = defineQuery({
	name: "work_output",
	scope: "conversation",
	remote: "safe",
	requires: observe,
	closedLogs: true,
	async run(ctx, params) {
		const { requires, output } = workOutputOf(ctx, params.workId);
		// A remote client needs what the work's kind requires too: a host action's output takes host management.
		if (ctx.profile.name !== "local") {
			const missing = missingCapability(ctx.profile.grant, requires);
			if (missing !== undefined) {
				throw new QueryRejectedError("not_allowed", `Remote capability required: ${missing}`, {
					requiredCapability: missing,
				});
			}
		}
		if (!output) throw new QueryRejectedError("invalid_input", `Unknown work ${JSON.stringify(params.workId)}`);
		// Plain text, its paths redacted for the subscriber before it is cut into chunks.
		let plain = plainOutput(output.text, output.final);
		if (output.truncated && ctx.subscriber?.projection.fidelity === "transcript") {
			// The kept tail starts mid-line, where a root may have been cut: a transcript projection starts at the next line.
			const lineEnd = plain.indexOf("\n");
			plain = lineEnd === -1 ? "" : plain.slice(lineEnd + 1);
		}
		const scalars = Array.from(ctx.subscriber ? ctx.subscriber.projection.source(plain) : plain);
		const offset = Math.min(params.offset ?? 0, scalars.length);
		const end = Math.min(scalars.length, offset + CONTENT_TEXT_MAX_SCALARS);
		return {
			workId: params.workId,
			text: scalars.slice(offset, end).join(""),
			offset,
			nextOffset: end < scalars.length ? end : null,
			totalScalars: scalars.length,
			truncated: output.truncated,
			final: output.final,
		};
	},
});

// ============================================================================
// Language servers, diagnostics, and provider credentials
// ============================================================================

export const lspStatusQuery = defineQuery({
	name: "lsp.status",
	scope: "conversation",
	remote: "unsafe",
	requires: hostManage,
	async run(ctx) {
		const status = targetOf(ctx).session.getLspStatus();
		return {
			enabled: status.enabled,
			...(status.workspaceRoot === undefined ? {} : { workspaceRoot: status.workspaceRoot }),
			servers: status.servers.map((server) => ({ ...server })),
			...(status.traceFile === undefined ? {} : { traceFile: status.traceFile }),
		};
	},
});

export const debugReportQuery = defineQuery({
	name: "debug_report",
	scope: "conversation",
	remote: "unsafe",
	requires: hostManage,
	async run(ctx) {
		return { path: await targetOf(ctx).session.captureToolProgressDiagnostics() };
	},
});

export const authProvidersQuery = defineQuery({
	name: "auth.providers",
	scope: "host",
	remote: "unsafe",
	requires: hostManage,
	async run(ctx) {
		const registry = targetOf(ctx).session.modelRegistry;
		// Logins saved by other volt processes count too.
		registry.refreshFromDisk();
		return { providers: listAuthProviders(registry) };
	},
});

// ============================================================================
// The connection's workspace
// ============================================================================

export const agentOptionsQuery = defineQuery({
	name: "agent_options",
	scope: "host",
	remote: "safe",
	requires: ["model.select.v1"],
	run: (ctx) => workspaceService(ctx, "agentOptions").operation(),
});

export const sessionContextsQuery = defineQuery({
	name: "session_contexts",
	scope: "host",
	remote: "safe",
	requires: observe,
	async run(ctx, params) {
		return { contexts: await workspaceService(ctx, "sessionContexts").operation(params.sessionIds) };
	},
});

export const worktreesQuery = defineQuery({
	name: "worktrees",
	scope: "host",
	remote: "safe",
	requires: observe,
	async run(ctx) {
		return { worktrees: await workspaceService(ctx, "listWorktrees").operation() };
	},
});

export const workspaceDirectoriesQuery = defineQuery({
	name: "workspace_directories",
	scope: "host",
	remote: "safe",
	requires: observe,
	run: (ctx, params) => workspaceService(ctx, "listDirectories").operation(params.path),
});

export const prReviewQuery = defineQuery({
	name: "pr_review",
	scope: "host",
	remote: "safe",
	requires: observe,
	run: (ctx, params) => workspaceService(ctx, "resolvePrReview").operation(params),
});

/** The open pull requests a numbered `pr_review` could resolve, with what the code host says of each. */
export const pullRequestsQuery = defineQuery({
	name: "pull_requests",
	scope: "host",
	remote: "safe",
	requires: observe,
	run: (ctx, params) => workspaceService(ctx, "listPullRequests").operation(params),
});

/** The open issues of the repository `pull_requests` lists for the same source: what names each, not what it says. */
export const issuesQuery = defineQuery({
	name: "issues",
	scope: "host",
	remote: "safe",
	requires: observe,
	run: (ctx, params) => workspaceService(ctx, "listIssues").operation(params),
});

/** The workspace's checkouts on a registered code host, each a `pull_requests` and `issues` source. */
export const repositoriesQuery = defineQuery({
	name: "repositories",
	scope: "host",
	remote: "safe",
	requires: observe,
	run: (ctx) => workspaceService(ctx, "listRepositories").operation(),
});

/** What the `review` intent's `base` and `ref` completions list at a checkout, before a conversation exists there. */
export const reviewRefsQuery = defineQuery({
	name: "review_refs",
	scope: "host",
	remote: "safe",
	requires: observe,
	async run(ctx, params) {
		const { name, operation } = workspaceService(ctx, "reviewSource");
		try {
			return { workspaceName: name, ...(await listReviewRefs(await operation(params), ctx.profile)) };
		} catch {
			// The client sees a stable code: what failed can name host paths.
			throw new WorkspaceIntentError("review_refs_failed");
		}
	},
});

/** What a new conversation in the workspace would load, on hosts that evaluate it without one (the daemon). */
export const extensionInventoryQuery = defineQuery({
	name: "extension_inventory",
	scope: "host",
	remote: "safe",
	requires: observe,
	run: (ctx, params) => workspaceService(ctx, "extensionInventory").operation(params.worktreeId),
});

// ============================================================================
// MCP
// ============================================================================

/** A client's MCP read: the caller is its profile's client. */
function mcpExecutionContext(ctx: IntentContext): McpGatewayExecutionContext {
	return { surface: ctx.profile.name, caller: "user" };
}

const mcp = { scope: "host", remote: "safe", requires: integrations } as const;

export const mcpCapabilitiesQuery = defineQuery({
	...mcp,
	name: "mcp.capabilities",
	run: async () => getMcpRpcCapabilities(),
});

export const mcpServersQuery = defineQuery({
	...mcp,
	name: "mcp.servers",
	run: async (ctx) => listMcpRpcServers(ctx.target?.session.getMcpManager()),
});

export const mcpServerQuery = defineQuery({
	...mcp,
	name: "mcp.server",
	run: async (ctx, params) => ({ server: mcpManagerOf(ctx).getServer(params.server) }),
});

export const mcpToolsQuery = defineQuery({
	...mcp,
	name: "mcp.tools",
	run: (ctx, params) => mcpManagerOf(ctx).listTools(params.server),
});

export const mcpToolQuery = defineQuery({
	...mcp,
	name: "mcp.tool",
	async run(ctx, params) {
		const tools = await mcpManagerOf(ctx).listTools(params.server);
		const tool = tools.tools.find((entry) => entry.name === params.tool);
		if (!tool) throw new Error(`MCP tool not found: ${params.server}.${params.tool}`);
		return { tool };
	},
});

export const mcpResourcesQuery = defineQuery({
	...mcp,
	name: "mcp.resources",
	run: (ctx, params) => mcpManagerOf(ctx).listResources(params.server, params.cursor),
});

export const mcpResourceQuery = defineQuery({
	...mcp,
	name: "mcp.resource",
	async run(ctx, params) {
		return {
			result: await mcpManagerOf(ctx).readResource(params.server, params.resourceUri, mcpExecutionContext(ctx)),
		};
	},
});

export const mcpPromptsQuery = defineQuery({
	...mcp,
	name: "mcp.prompts",
	run: (ctx, params) => mcpManagerOf(ctx).listPrompts(params.server, params.cursor),
});

export const mcpPromptQuery = defineQuery({
	...mcp,
	name: "mcp.prompt",
	async run(ctx, params) {
		const result = await mcpManagerOf(ctx).getPrompt(
			params.server,
			params.prompt,
			{ action: "get_prompt", arguments: params.arguments, argumentsJson: params.argumentsJson },
			mcpExecutionContext(ctx),
		);
		return { result };
	},
});

export const mcpRecentCallsQuery = defineQuery({
	...mcp,
	name: "mcp.recent_calls",
	async run(ctx, params) {
		const manager = ctx.target?.session.getMcpManager();
		if (!manager) return { calls: [] };
		const calls = params.server
			? manager.getServer(params.server).recentCalls
			: manager.listServers().flatMap((server) => server.recentCalls);
		return { calls };
	},
});

// ============================================================================
// Review
// ============================================================================

const review = { scope: "conversation", remote: "safe", requires: observe } as const;

export const reviewDiscussionsQuery = defineQuery({
	...review,
	name: "review.discussions",
	run: (ctx, params) => runReviewDiscussion(ctx, (service) => service.list(params.runId, params.cursor, params.limit)),
});

export const reviewDiscussionSourceQuery = defineQuery({
	...review,
	name: "review.discussion_source",
	run: (ctx) => runReviewDiscussion(ctx, async (service) => ({ discussion: await service.source() })),
});

/**
 * The review engines the conversation's extensions registered that this client may start: their local view, or
 * for a remote client their remote view (core/extensions/inventory.ts).
 */
export const reviewEnginesQuery = defineQuery({
	...review,
	name: "review.engines",
	async run(ctx) {
		const { session } = targetOf(ctx);
		const views = session.reviewEngines.list().map(reviewEngineView);
		return {
			...standardReviewOptions(session.settingsManager.isProjectTrusted()),
			engines: ctx.profile.name === "remote" ? views.flatMap((view) => remoteReviewEngineView(view) ?? []) : views,
		};
	},
});

export const reviewFilesQuery = defineQuery({
	...review,
	name: "review.files",
	async run(ctx, { runId }) {
		const { session } = targetOf(ctx);
		const files = activeReviewFiles(session.work, runId);
		if (files) return { runId, files };
		const record = await getCanonicalReviewRun(session.sessionManager, runId);
		if (!record) throw new QueryRejectedError("unavailable", "Review files are unavailable for this run");
		return { runId, files: createReviewFileMetadata(record.target.files, record.target.fileSummary) };
	},
});

export const reviewGeneralQuery = defineQuery({
	...review,
	name: "review.general",
	run: (ctx, params) => getReviewGeneral(targetOf(ctx).session.sessionManager, params.runId),
});

export const reviewResultQuery = defineQuery({
	...review,
	name: "review.result",
	async run(ctx, params) {
		const record = await getCanonicalReviewRun(targetOf(ctx).session.sessionManager, params.runId);
		if (!record) throw new Error(`Unknown durable review run: ${params.runId}`);
		return projectReviewRun(record, true) as QueryResult<"review.result">;
	},
});

export const reviewRunsQuery = defineQuery({
	...review,
	name: "review.runs",
	async run(ctx, params) {
		const page = await listCanonicalReviewRuns(targetOf(ctx).session.sessionManager, {
			cursor: params.cursor,
			limit: params.limit,
		});
		return {
			runs: page.runs.map((run) => projectReviewRun(run, false)),
			...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
		} as QueryResult<"review.runs">;
	},
});

/** Every query this host serves, in protocol order. */
export const BUILTIN_QUERIES = {
	intents: intentsQuery,
	intent_completions: intentCompletionsQuery,
	editor_completions: editorCompletionsQuery,
	history: historyQuery,
	content: contentQuery,
	models: modelsQuery,
	sessions: sessionsQuery,
	settings: settingsQuery,
	subscription_usage: subscriptionUsageQuery,
	extensions: extensionsQuery,
	extension_settings: extensionSettingsQuery,
	extension_remote_commands: extensionRemoteCommandsQuery,
	host_status: hostStatusQuery,
	web_search_status: webSearchStatusQuery,
	subagent_definitions: subagentDefinitionsQuery,
	"lsp.status": lspStatusQuery,
	debug_report: debugReportQuery,
	"auth.providers": authProvidersQuery,
	conversation_info: conversationInfoQuery,
	resources: resourcesQuery,
	tools: toolsQuery,
	work_output: workOutputQuery,
	agent_options: agentOptionsQuery,
	session_contexts: sessionContextsQuery,
	worktrees: worktreesQuery,
	workspace_directories: workspaceDirectoriesQuery,
	pr_review: prReviewQuery,
	pull_requests: pullRequestsQuery,
	issues: issuesQuery,
	repositories: repositoriesQuery,
	review_refs: reviewRefsQuery,
	extension_inventory: extensionInventoryQuery,
	"mcp.capabilities": mcpCapabilitiesQuery,
	"mcp.servers": mcpServersQuery,
	"mcp.server": mcpServerQuery,
	"mcp.tools": mcpToolsQuery,
	"mcp.tool": mcpToolQuery,
	"mcp.resources": mcpResourcesQuery,
	"mcp.resource": mcpResourceQuery,
	"mcp.prompts": mcpPromptsQuery,
	"mcp.prompt": mcpPromptQuery,
	"mcp.recent_calls": mcpRecentCallsQuery,
	"review.discussions": reviewDiscussionsQuery,
	"review.discussion_source": reviewDiscussionSourceQuery,
	"review.engines": reviewEnginesQuery,
	"review.files": reviewFilesQuery,
	"review.general": reviewGeneralQuery,
	"review.result": reviewResultQuery,
	"review.runs": reviewRunsQuery,
} as const satisfies { readonly [N in QueryName]: QueryDefinition<N> };
