/** This entry point deliberately has no runtime dependency on the SDK or extension loader. */
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { compileFunction } from "node:vm";
import { type MessagePort, parentPort } from "node:worker_threads";
import type { ExecOptions } from "../exec.ts";
import type { PromptPanel, TextPage } from "./thread-panel.ts";
import {
	THREAD_BUILTINS,
	type ThreadCode,
	ThreadPort,
	type ThreadRegistration,
	type ThreadUpdate,
} from "./thread-port.ts";
import type { RegisteredCommand, ReviewEngineOptions, ToolDefinition } from "./types.ts";

type Callback = (...args: unknown[]) => unknown;

const reviewScope = new AsyncLocalStorage<{ load: (name: string) => unknown; settings: unknown }>();
const factories = new Map<number, Callback>();

/** Run precisely the bytes inspected by the compiler, with a fresh module namespace. */
async function evaluate(entry: string, compiled?: ThreadCode) {
	const load = createRequire(entry);
	let result: unknown;
	if (compiled) {
		const sdk = { defineManifest: (value: unknown) => value, defineTool: (value: unknown) => value };
		// Most extensions do not build schemas. Keep TypeBox out of those threads.
		const typebox = compiled.types ? { Type: (await import("typebox")).Type } : undefined;
		const resolve = (name: string) => {
			if (name === "@hansjm10/volt-coding-agent") return sdk;
			if (typebox && (name === "typebox" || name === "@hansjm10/volt-ai")) return typebox;
			if (THREAD_BUILTINS.has(name)) return load(name);
			throw new Error("Unsupported thread import");
		};
		result = {};
		const execute = compileFunction(compiled.code, ["require", "exports", "__filename", "__dirname", "jitiImport"], {
			filename: entry,
		});
		execute(resolve, result, entry, dirname(entry), async (name: string) => {
			const scope = reviewScope.getStore();
			if (!scope || compiled.mode !== "review-engine") throw new Error("Review module outside a run");
			return scope.load(name);
		});
	} else {
		delete load.cache[entry];
		result = load(entry);
	}
	const module = result as { default?: unknown; manifest?: unknown } | undefined;
	const factory = typeof result === "function" ? result : module?.default;
	if (typeof factory !== "function") throw new Error("Expected an extension factory");
	return { factory: factory as Callback, manifest: module?.manifest };
}

parentPort?.on("message", ({ port, typescript }: { port: MessagePort; typescript: boolean }) => {
	const callbacks: Callback[] = [];
	const registrations: ThreadRegistration[] = [];
	const scope = new AsyncLocalStorage<AbortSignal>();
	let settings: unknown;
	let loading = true;
	function register(fn: unknown): number {
		if (!loading) throw new Error("Thread extensions register only during initialization");
		if (typeof fn !== "function") throw new Error("Expected an extension callback");
		return callbacks.push(fn as Callback) - 1;
	}
	const api = {
		get settings() {
			return reviewScope.getStore()?.settings ?? settings;
		},
		on(name: string, handler: Callback) {
			registrations.push({ kind: "event", name, callback: register(handler) });
		},
		registerReviewEngine(name: string, engine: ReviewEngineOptions) {
			const { run, ...options } = engine;
			registrations.push({ kind: "review", name, options, callback: register(run) });
		},
		registerCommand(name: string, options: RegisteredCommand) {
			const { handler, ...metadata } = options;
			registrations.push({ kind: "command", options: { ...metadata, name }, callback: register(handler) });
		},
		registerTool(tool: ToolDefinition) {
			const { execute, ...options } = tool;
			registrations.push({ kind: "tool", options, callback: register(execute) });
		},
		exec(command: string, args: string[], { signal, ...options }: ExecOptions = {}): Promise<unknown> {
			const owner = scope.getStore();
			return channel.call(
				{ kind: "exec", command, args, options },
				signal && owner ? AbortSignal.any([signal, owner]) : (signal ?? owner),
			);
		},
	};
	const channel = new ThreadPort(
		port,
		(request, signal, update) =>
			scope.run(signal, async () => {
				if (request.kind === "review") {
					// Only a running engine needs repository tools, schemas and pass callbacks.
					const { executeReview } = await import("./thread-review-worker.ts");
					return executeReview(request, signal, update, async (load, ctx) =>
						reviewScope.run({ load, settings: request.settings }, () => callbacks[request.callback](ctx)),
					);
				}
				if (
					request.kind === "exec" ||
					request.kind === "history" ||
					request.kind === "show" ||
					request.kind === "file" ||
					request.kind === "execute" ||
					request.kind === "action"
				)
					throw new Error("Unexpected extension request");
				if (request.kind === "declare") {
					const { moduleId } = request;
					const module = await evaluate(request.entry, request.compiled);
					signal.throwIfAborted();
					factories.set(moduleId, module.factory);
					port.once("close", () => factories.delete(moduleId));
					return module.manifest;
				}
				settings = request.settings;
				if (request.kind === "start") {
					const factory =
						request.moduleId === undefined
							? (await evaluate(request.entry, request.compiled)).factory
							: factories.get(request.moduleId);
					if (!factory) throw new Error("Extension declaration retired");
					await factory(api);
					loading = false;
					return registrations;
				}
				const token = request.panelToken;
				const promptPanel: PromptPanel | undefined =
					token === undefined
						? undefined
						: {
								async *userText() {
									let prefix = "";
									for (;;) {
										const page = await channel.call<TextPage>({ kind: "history", token }, signal);
										if (page.partial) {
											prefix += page.text[0];
											continue;
										}
										for (const text of page.text) {
											yield prefix + text;
											prefix = "";
										}
										if (!page.more) return;
									}
								},
								show: (update) => channel.call<void>({ kind: "show", token, update }, signal),
							};
				const context = {
					...(promptPanel && { promptPanel }),
					...request.context,
					signal,
					ui: {
						setPanel: (...args: Extract<ThreadUpdate, { kind: "panel" }>["args"]) =>
							update({ kind: "panel", args }),
						setStatus: (...args: Extract<ThreadUpdate, { kind: "status" }>["args"]) =>
							update({ kind: "status", args }),
						setTitle: (...args: Extract<ThreadUpdate, { kind: "title" }>["args"]) =>
							update({ kind: "title", args }),
						notify: (...args: Extract<ThreadUpdate, { kind: "notify" }>["args"]) =>
							update({ kind: "notify", args }),
					},
				};
				const args = request.tool
					? [
							...request.args.slice(0, 2),
							signal,
							(result: Extract<ThreadUpdate, { kind: "progress" }>["result"]) =>
								update({ kind: "progress", result }),
							context,
							request.args[2],
						]
					: [...request.args, context];
				return callbacks[request.callback](...args);
			}),
		typescript,
	);
});
