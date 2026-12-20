/** This entry point deliberately has no runtime dependency on the SDK or extension loader. */
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { type MessagePort, parentPort } from "node:worker_threads";
import type { ExecOptions } from "../exec.ts";
import { ThreadPort, type ThreadRegistration, type ThreadUpdate } from "./thread-port.ts";
import type { RegisteredCommand, ToolDefinition } from "./types.ts";

type Callback = (...args: unknown[]) => unknown;

parentPort?.on("message", (port: MessagePort) => {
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
			return settings;
		},
		on(name: string, handler: Callback) {
			registrations.push({ kind: "event", name, callback: register(handler) });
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
	const channel = new ThreadPort(port, (request, signal, update) =>
		scope.run(signal, async () => {
			if (request.kind === "exec") throw new Error("Unexpected extension request");
			settings = request.settings;
			if (request.kind === "start") {
				const load = createRequire(request.entry);
				delete load.cache[request.entry];
				const module: unknown = load(request.entry);
				const factory = typeof module === "function" ? module : (module as { default?: unknown })?.default;
				if (typeof factory !== "function") throw new Error("Expected an extension factory");
				await factory(api);
				loading = false;
				return registrations;
			}
			const context = {
				...request.context,
				signal,
				ui: {
					notify: (...args: Extract<ThreadUpdate, { kind: "notify" }>["args"]) => update({ kind: "notify", args }),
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
	);
});
