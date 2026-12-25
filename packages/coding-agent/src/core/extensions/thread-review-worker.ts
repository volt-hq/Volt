/** Loaded only during a review. Each invocation evaluates its own pinned graph and owns a private host port. */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { compileFunction } from "node:vm";
import { Type } from "typebox";
import { normalizeReviewPath, reviewPathFromUtf8, reviewPathToUtf8 } from "../review-path.ts";
import type { CreateAgentSessionOptions } from "../sdk.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "../tools/truncate.ts";
import { THREAD_BUILTINS, ThreadPort, type ThreadUpdate } from "./thread-port.ts";
import type {
	FileOperation,
	FileToolName,
	ReviewAction,
	ReviewStart,
	ReviewTool,
	ReviewUpdate,
} from "./thread-review-types.ts";
import type { ExtensionContext, ToolDefinition } from "./types.ts";

type Listener = (event: Extract<ReviewUpdate, { kind: "sessionEvent" }>["event"]) => void;
type Load = (name: string) => unknown;
type Phase = NonNullable<Extract<ReviewAction, { op: "open" }>["phase"]>;

export async function executeReview(
	start: ReviewStart,
	signal: AbortSignal,
	update: (event: ThreadUpdate) => void,
	run: (load: Load, ctx: unknown) => Promise<unknown>,
) {
	const sessions = new Map<number, ToolDefinition[]>();
	const passes = new WeakMap<object, number>();
	const phases = new WeakMap<object, Phase>();
	const checkouts = new Map<string, number>();
	const fileDefs = new Map<number, ReviewTool[]>();
	type Operations = Partial<Record<FileOperation, (path: string) => unknown>>;
	const operations = new Map<number, Operations>();
	let next = 0;
	const port = new ThreadPort(
		start.port,
		async (request, abort, progress) => {
			signal.throwIfAborted();
			if (request.kind === "file") {
				const fn = operations.get(request.invocation)?.[request.method];
				if (!fn) throw new Error("Expired file operation");
				const value = await fn(request.path);
				return request.method === "stat" ? (value as { isDirectory(): boolean }).isDirectory() : value;
			}
			if (request.kind !== "execute") throw new Error("Expected a review tool invocation");
			const tool = sessions.get(request.session)?.[request.index];
			if (!tool) throw new Error("Review tool is no longer live");
			return tool.execute(
				request.id,
				request.args as never,
				abort,
				(result) => progress({ kind: "progress", result }),
				{} as ExtensionContext,
			);
		},
		true,
	);
	const call = <T>(action: ReviewAction, listener?: Listener, abort = signal) =>
		port.call<T>({ kind: "action", action }, abort, (event) => {
			if (event.kind === "sessionEvent") listener?.(event.event);
		});
	function pass() {
		const id = ++next;
		// In a session the host installs all its own tools. Direct access is limited to reading the base.
		const file = {
			name: "review_file",
			execute: (_id: string, args: unknown, abort?: AbortSignal) =>
				call({ op: "base", pass: id, args }, undefined, abort),
		};
		passes.set(file, id);
		return {
			tools: () => [file],
			diff: (ids: string[], bytes: number) => call({ op: "diff", pass: id, ids, bytes }),
			coverage: () => call({ op: "coverage", pass: id }),
		};
	}
	const context = {
		...start.context,
		signal,
		model: start.model,
		modelRegistry: { getAvailable: () => start.models },
		isProjectTrusted: () => start.projectTrusted,
		progress: (...args: Extract<ReviewUpdate, { kind: "report" | "checkpoint" }>["args"]) =>
			update({ kind: "report", args }),
		checkpoint: (...args: Extract<ReviewUpdate, { kind: "report" | "checkpoint" }>["args"]) =>
			update({ kind: "checkpoint", args }),
		output: (text: string) => update({ kind: "output", text }),
		pass,
		// No function crosses the thread: this one only stands for its phase, which the host checks as a session opens.
		inferenceAccounting: (phase: Phase) => {
			const marker = () => {
				throw new Error(
					"The host accounts an isolated engine's sessions: pass ctx.inferenceAccounting(phase) to createAgentSession",
				);
			};
			phases.set(marker, phase);
			return marker;
		},
		changedFiles: () => call({ op: "inventory" }),
		checkout: async () => {
			const { id, path, files } = await call<{ id: number; path: string; files: ReviewTool[] }>({ op: "checkout" });
			checkouts.set(path, id);
			fileDefs.set(id, files);
			return {
				path,
				release: async () => {
					if (checkouts.get(path) !== id) return;
					checkouts.delete(path);
					fileDefs.delete(id);
					await call({ op: "release", checkout: id });
				},
			};
		},
		hasTextFile: (...args: Extract<ReviewAction, { op: "hasTextFile" }>["args"]) => call({ op: "hasTextFile", args }),
		validate: (...args: Extract<ReviewAction, { op: "validate" }>["args"]) => call({ op: "validate", args }),
		submit: (...args: Extract<ReviewAction, { op: "submit" }>["args"]) => call({ op: "submit", args }),
	};

	async function createSession(options: CreateAgentSessionOptions) {
		const checkout = options.cwd && checkouts.get(options.cwd);
		if (!checkout || !options.model || !options.disableMcp || !options.resourceLoader)
			throw new Error("Expected an isolated review session");
		const accounting = options.inferenceAccounting;
		const phase = accounting && phases.get(accounting);
		if (accounting !== undefined && phase === undefined)
			throw new Error(
				"An isolated engine's session takes its inferenceAccounting from ctx.inferenceAccounting(phase)",
			);
		const session = ++next;
		const local: ToolDefinition[] = [];
		const tools: ReviewTool[] = [];
		let passId: number | undefined;
		for (const tool of options.customTools ?? []) {
			const source = passes.get(tool);
			if (source !== undefined) {
				passId = source;
				continue;
			}
			const { name, label, description, parameters, promptSnippet, promptGuidelines, executionMode } = tool;
			tools.push({
				name,
				label,
				description,
				parameters,
				promptSnippet,
				promptGuidelines,
				// No function crosses the thread, so a tool that decides per call runs in order.
				executionMode: typeof executionMode === "function" ? "sequential" : executionMode,
			});
			local.push(tool);
		}
		await call({
			op: "open",
			session,
			checkout,
			model: options.model,
			thinking: options.thinkingLevel,
			tools,
			pass: passId,
			phase,
			bash: options.tools?.includes("bash") ?? false,
			systemPrompt: options.resourceLoader.getSystemPrompt() ?? "",
			agentsFiles: options.resourceLoader.getAgentsFiles().agentsFiles,
		});
		sessions.set(session, local);
		let listener: Listener | undefined;
		let only: string[] | undefined;
		let messages: unknown[] = [];
		let closing: Promise<void> | undefined;
		return {
			session: {
				get messages() {
					return messages;
				},
				subscribe: (fn: Listener) => {
					listener = fn;
					return () => {
						listener = undefined;
					};
				},
				setSessionName: (text: string) => call({ op: "name", session, text }),
				prompt: async (text: string) => {
					messages = await call<unknown[]>({ op: "prompt", session, text, only }, listener);
				},
				steer: (text: string) => call({ op: "steer", session, text }),
				abort: () => call({ op: "abort", session }).catch(() => {}),
				waitForIdle: () => call({ op: "idle", session }),
				setActiveToolsByName: (names: string[]) => {
					only = names;
				},
				dispose: () => {
					sessions.delete(session);
					closing ??= call<void>({ op: "close", session });
				},
				waitForClosed: () => closing,
			},
		};
	}

	// Keep the extension's checks on both raw arguments and each path the built-in tool actually opens.
	const fileTool = (name: FileToolName) => (cwd: string, options?: { operations: Operations }) => {
		const checkout = checkouts.get(cwd);
		const definition = checkout && fileDefs.get(checkout)?.find((t) => t.name === name);
		if (!checkout || !definition) throw new Error("Missing review checkout tool");
		return {
			...definition,
			execute: async (id: string, args: unknown, abort?: AbortSignal) => {
				const invocation = ++next;
				if (options) operations.set(invocation, options.operations);
				try {
					return await call({ op: "inspect", invocation, id, args, checkout, name }, undefined, abort);
				} finally {
					operations.delete(invocation);
				}
			},
		};
	};
	const sdk = {
		defineTool: (tool: unknown) => tool,
		getAgentDir: () => start.agentDir,
		loadProjectContextFiles: () => start.contextFiles,
		SettingsManager: {
			create: () => ({ getReviewModel: () => start.reviewModel, getReviewVerifierModel: () => start.verifierModel }),
		},
		createAgentSession: createSession,
		// The actual in-memory manager and empty extension runtime are created in the host.
		SessionManager: { inMemory: (cwd: string) => checkouts.get(cwd) },
		createExtensionRuntime: () => ({}),
		createFindToolDefinition: fileTool("find"),
		createGrepToolDefinition: fileTool("grep"),
		createLsToolDefinition: fileTool("ls"),
		createReadToolDefinition: fileTool("read"),
		DEFAULT_MAX_BYTES,
		DEFAULT_MAX_LINES,
		truncateHead,
		normalizeReviewPath,
		reviewPathFromUtf8,
		reviewPathToUtf8,
	};
	const modules = new Map<string, object>();
	const builtin = createRequire(start.entry);
	const load: Load = (name) => {
		if (name === "@hansjm10/volt-coding-agent") return sdk;
		if (name === "typebox") return { Type };
		if (name === "@hansjm10/volt-ai")
			return { StringEnum: (values: string[]) => Type.Unsafe({ type: "string", enum: values }) };
		if (THREAD_BUILTINS.has(name) || name === "node:crypto" || name === "node:url") return builtin(name);
		const code = start.modules.get(name);
		if (!code) throw new Error("Uninspected review dependency");
		if (modules.has(name)) return modules.get(name);
		const exports = {};
		modules.set(name, exports);
		const filename = join(dirname(start.entry), name);
		compileFunction(code, ["require", "exports", "__filename", "__dirname"], { filename })(
			load,
			exports,
			filename,
			dirname(filename),
		);
		return exports;
	};
	try {
		signal.throwIfAborted();
		return await run(load, context);
	} finally {
		port.close();
	}
}
