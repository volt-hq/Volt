/** One port per engine invocation. The host owns all credentials, checkout leases, pass trackers and sessions. */

import { realpathSync } from "node:fs";
import { MessageChannel } from "node:worker_threads";
import { getAgentDir } from "../../config.ts";
import { bindConversationEnvironment } from "../../utils/conversation-environment.ts";
import type { AgentSession } from "../agent-session.ts";
import { loadProjectContextFiles, type ResourceLoader } from "../resource-loader.ts";
import type { ReviewEngineCheckout, ReviewEngineContext, ReviewEnginePass } from "../review-engine.ts";
import { createAgentSession } from "../sdk.ts";
import { SessionManager } from "../session-manager.ts";
import { SettingsManager } from "../settings-manager.ts";
import { createFindToolDefinition } from "../tools/find.ts";
import { createGrepToolDefinition } from "../tools/grep.ts";
import { createLsToolDefinition } from "../tools/ls.ts";
import { createReadToolDefinition } from "../tools/read.ts";
import { createExtensionRuntime } from "./loader.ts";
import { ThreadPort, type ThreadRequest, type ThreadUpdate } from "./thread-port.ts";
import type { FileOperation, ReviewAction, ReviewModel } from "./thread-review-types.ts";
import type { ToolDefinition } from "./types.ts";

function passResources(options: Extract<ReviewAction, { op: "open" }>): ResourceLoader {
	const extensions = { extensions: [], errors: [], runtime: createExtensionRuntime() };
	return {
		getExtensions: () => extensions,
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getSubagents: () => ({ definitions: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: options.agentsFiles }),
		getSystemPrompt: () => options.systemPrompt,
		getAppendSystemPrompt: () => [],
		extendResources: () => {},
		reload: async () => {},
	};
}

function modelRef(model: ReviewModel): ReviewModel {
	return { provider: model.provider, id: model.id };
}

/** The extension owns path confinement and supplies the actual filesystem operations. The host owns the tool implementations. */
function fileTools(cwd: string, io: <T>(method: FileOperation, path: string) => Promise<T>) {
	return [
		createReadToolDefinition(cwd, {
			operations: {
				access: (path) => io<void>("access", path),
				readFile: async (path) => Buffer.from(await io<Uint8Array>("readFile", path)),
			},
		}),
		createGrepToolDefinition(cwd, {
			operations: {
				isDirectory: (path) => io<boolean>("isDirectory", path),
				readFile: (path) => io<string>("readFile", path),
			},
		}),
		createLsToolDefinition(cwd, {
			operations: {
				exists: (path) => io<boolean>("exists", path),
				stat: async (path) => {
					const directory = await io<boolean>("stat", path);
					return { isDirectory: () => directory };
				},
				readdir: (path) => io<string[]>("readdir", path),
			},
		}),
		createFindToolDefinition(cwd),
	];
}

export async function runThreadReview(
	channel: ThreadPort,
	callback: number,
	settings: unknown,
	entry: string,
	modules: ReadonlyMap<string, string>,
	ctx: ReviewEngineContext,
	active: () => void,
): Promise<void> {
	active();
	ctx.signal.throwIfAborted();
	const agentDir = getAgentDir();
	const projectTrusted = ctx.isProjectTrusted();
	const settingsManager = SettingsManager.create(ctx.cwd, agentDir, { projectTrusted });
	const models = ctx.modelRegistry.getAvailable();
	const { cwd, target, workId, params, tools, previousFindings, followUps } = ctx;
	const contextFiles = loadProjectContextFiles({ cwd: realpathSync(cwd), agentDir });
	const passes = new Map<number, ReviewEnginePass>();
	const checkouts = new Map<number, ReviewEngineCheckout>();
	const sessions = new Map<number, { session: AgentSession; checkout: number; report: string }>();
	const opening = new Set<Promise<unknown>>();
	let next = 0;
	// The first checkout holds the frozen tree shared by every read-only pass.
	let frozen: ReviewEngineCheckout | undefined;
	let ended = false;
	const pass = (id: number) => {
		let value = passes.get(id);
		if (!value) {
			value = ctx.pass();
			passes.set(id, value);
		}
		return value;
	};
	function live() {
		active();
		ctx.signal.throwIfAborted();
		if (ended) throw new Error("Review has ended");
	}
	async function dispatch(
		action: ReviewAction,
		signal: AbortSignal,
		update: (event: ThreadUpdate) => void,
	): Promise<unknown> {
		live();
		switch (action.op) {
			case "inventory":
				return ctx.changedFiles();
			case "checkout": {
				const checkout = await ctx.checkout();
				const id = ++next;
				frozen ??= checkout;
				checkouts.set(id, checkout);
				const files = fileTools(checkout.path, async () => {
					throw new Error("No live tool call");
				}).map(({ name, label, description, parameters, promptSnippet, promptGuidelines, executionMode }) => ({
					name,
					label,
					description,
					parameters,
					promptSnippet,
					promptGuidelines,
					executionMode,
				}));
				return { id, path: checkout.path, files };
			}
			case "inspect": {
				const checkout = checkouts.get(action.checkout);
				if (!checkout) throw new Error("Review checkout released");
				const tool = fileTools(checkout.path, (method, path) =>
					bridge.call({ kind: "file", invocation: action.invocation, method, path }, signal),
				).find((t) => t.name === action.name);
				if (!tool) throw new Error("Unknown review file tool");
				return tool.execute(action.id, action.args as never, signal, undefined, {} as never);
			}
			case "release": {
				const checkout = checkouts.get(action.checkout);
				if (!checkout) return;
				if ([...sessions.values()].some((s) => s.checkout === action.checkout))
					throw new Error("Checkout is still in use");
				checkouts.delete(action.checkout);
				return checkout.release();
			}
			case "diff":
				return pass(action.pass).diff(action.ids, action.bytes);
			case "coverage":
				return pass(action.pass).coverage();
			case "base": {
				const file = pass(action.pass)
					.tools()
					.find((t) => t.name === "review_file");
				if (!file) throw new Error("Missing review_file");
				return file.execute("read-base", action.args as never, signal, undefined, {} as never);
			}
			case "hasTextFile":
				return ctx.hasTextFile(...action.args);
			case "validate":
				return ctx.validate(...action.args);
			case "submit":
				return ctx.submit(...action.args);
			case "open": {
				const checkout = checkouts.get(action.checkout);
				const model = models.find((m) => m.id === action.model.id && m.provider === action.model.provider);
				if (!checkout || !model || sessions.has(action.session)) throw new Error("Invalid review session");
				if (
					action.bash &&
					(!tools.includes("bash") ||
						checkout === frozen ||
						[...sessions.values()].some((s) => s.checkout === action.checkout))
				)
					throw new Error("A command requires a granted private checkout");
				const snapshot = action.pass === undefined ? [] : pass(action.pass).tools();
				const report = action.tools.at(-1)?.name;
				if (!report || action.tools.some((t) => t.name === "bash" || snapshot.some((s) => s.name === t.name)))
					throw new Error("Invalid review tools");
				const customTools: ToolDefinition[] = action.tools.map((t, index) => ({
					name: t.name,
					label: t.label,
					description: t.description,
					parameters: t.parameters,
					promptSnippet: t.promptSnippet,
					promptGuidelines: t.promptGuidelines,
					executionMode: t.executionMode,
					execute: (id, args, abort, progress) =>
						bridge.call({ kind: "execute", session: action.session, index, id, args }, abort, (event) => {
							if (event.kind === "progress") progress?.(event.result);
						}),
				}));
				customTools.push(...snapshot);
				const { session } = await createAgentSession({
					cwd: checkout.path,
					agentDir,
					modelRegistry: ctx.modelRegistry,
					authStorage: ctx.modelRegistry.authStorage,
					model,
					settingsManager,
					thinkingLevel: action.thinking,
					sessionManager: SessionManager.inMemory(checkout.path),
					resourceLoader: passResources(action),
					customTools,
					tools: [...customTools.map((t) => t.name), ...(action.bash ? ["bash"] : [])],
					disableMcp: true,
					// Checks the phase, so a wrong one opens no session.
					inferenceAccounting: action.phase === undefined ? undefined : ctx.inferenceAccounting(action.phase),
				});
				sessions.set(action.session, { session, checkout: action.checkout, report });
				return;
			}
		}
		const held = sessions.get(action.session);
		if (!held) throw new Error("Review session closed");
		const { session, report } = held;
		switch (action.op) {
			case "name":
				return session.setSessionName(action.text);
			case "abort":
				return session.abort();
			case "idle":
				return session.waitForIdle();
			case "steer":
				return session.steer(action.text);
			case "close": {
				session.dispose();
				await session.waitForClosed();
				sessions.delete(action.session);
				return;
			}
			case "prompt": {
				if (action.only) {
					if (action.only.length !== 1 || action.only[0] !== report)
						throw new Error("Expected a report-only repair");
					session.setActiveToolsByName([report]);
				}
				const off = session.subscribe(
					(event) => {
						if (event.type === "turn_end") update({ kind: "sessionEvent", event: { type: event.type } });
						if (event.type === "tool_execution_start")
							update({
								kind: "sessionEvent",
								event: {
									type: event.type,
									toolCallId: event.toolCallId,
									toolName: event.toolName,
									args: event.toolName === "bash" ? event.args : undefined,
								},
							});
						if (event.type === "tool_execution_end")
							update({
								kind: "sessionEvent",
								event: { type: event.type, toolCallId: event.toolCallId, isError: event.isError },
							});
					},
					{ monitorGitContext: false },
				);
				try {
					await session.prompt(action.text, { expandPromptTemplates: false });
					return session.messages.flatMap((m) =>
						m.role === "assistant"
							? [
									{
										role: m.role,
										stopReason: m.stopReason,
										usage: m.usage,
										error: m.error && { message: m.error.message },
									},
								]
							: [],
					);
				} finally {
					off();
				}
			}
		}
	}
	const { port1, port2 } = new MessageChannel();
	const bridge: ThreadPort = new ThreadPort(
		port1,
		bindConversationEnvironment(
			async (request: ThreadRequest, signal: AbortSignal, update: (event: ThreadUpdate) => void) => {
				if (request.kind !== "action") throw new Error("Unexpected review request");
				const task = dispatch(request.action, signal, update);
				if (["open", "checkout", "release", "close"].includes(request.action.op)) opening.add(task);
				try {
					return await task;
				} finally {
					opening.delete(task);
				}
			},
		),
		true,
	);
	try {
		await channel.call(
			{
				kind: "review",
				port: port2,
				callback,
				settings,
				entry,
				modules,
				agentDir,
				projectTrusted,
				reviewModel: settingsManager.getReviewModel(),
				verifierModel: settingsManager.getReviewVerifierModel(),
				contextFiles,
				models: models.map(modelRef),
				model: ctx.model && modelRef(ctx.model),
				context: { cwd, target, workId, params, tools, previousFindings, followUps },
			},
			ctx.signal,
			(event) => {
				live();
				if (event.kind === "output") ctx.output(event.text);
				if (event.kind === "report") ctx.progress(...event.args);
				if (event.kind === "checkpoint") ctx.checkpoint(...event.args);
			},
		);
	} finally {
		ended = true;
		bridge.close();
		await Promise.allSettled(opening);
		await Promise.allSettled(
			[...sessions.values()].map(async ({ session }) => {
				// Closing the run channel can race the worker's abort request.
				await session.abort().catch(() => {});
				session.dispose();
				await session.waitForClosed();
			}),
		);
		await Promise.allSettled([...checkouts.values()].map((c) => c.release()));
	}
}
