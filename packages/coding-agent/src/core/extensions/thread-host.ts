import { pathToFileURL } from "node:url";
import { MessageChannel, Worker } from "node:worker_threads";
import { isBundledCli, isStandaloneBinary } from "../../config.ts";
import { bindConversationEnvironment, type terminalEnvironment } from "../../utils/conversation-environment.ts";
import { type PackageExtension, readPackageManifest } from "./manifest.ts";
import { ThreadPort, type ThreadRegistration, type ThreadUpdate } from "./thread-port.ts";
import type { Extension, ExtensionAPI, ExtensionContext, ExtensionRuntime, ToolDefinition } from "./types.ts";

type Owner = NonNullable<ReturnType<typeof terminalEnvironment>>;
interface Group {
	worker: Worker;
	ports: Set<ThreadPort>;
}
export const processRequired = new WeakSet<Owner>();
const groups = new WeakMap<Owner, Group>();
const instances = new WeakMap<ExtensionRuntime, Set<Extension>>();

export function retireThreadInstances(runtime: ExtensionRuntime): void {
	for (const extension of instances.get(runtime) ?? []) extension.lifetime.retire("Extension runtime stopped");
}

export function closeExtensionGroup(owner: Owner): void {
	const group = groups.get(owner);
	if (!group) return;
	groups.delete(owner);
	for (const port of group.ports) port.close();
	void group.worker.terminate();
}

function startGroup(owner: Owner): Group {
	const moduleUrl: string | undefined = import.meta.url;
	const url = isStandaloneBinary
		? new URL("./extension-worker.cjs", pathToFileURL(process.execPath))
		: isBundledCli
			? new URL("./extension-worker.js", moduleUrl)
			: new URL(moduleUrl?.endsWith(".ts") ? "./thread-worker.ts" : "./thread-worker.js", moduleUrl);
	const worker = new Worker(url, { env: { ...process.env, ...owner }, execArgv: [] });
	const group: Group = { worker, ports: new Set() };
	groups.set(owner, group);
	const stopped = () => {
		if (groups.get(owner) === group) groups.delete(owner);
		for (const port of group.ports) port.close();
	};
	worker.once("error", stopped);
	worker.once("exit", stopped);
	worker.unref();
	return group;
}

const EVENTS = new Set([
	"activate",
	"deactivate",
	"session_start",
	"session_shutdown",
	"settings_changed",
	"input",
	"before_agent_start",
	"agent_start",
	"agent_end",
	"turn_start",
	"turn_end",
	"message_start",
	"message_end",
	"tool_execution_start",
	"tool_execution_end",
	"model_select",
	"thinking_level_select",
]);

export function requireProcess(owner: Owner): never {
	processRequired.add(owner);
	throw new Error("Extension change pending. This session needs to reconnect to a separate process when idle.");
}

export function threadDeclaration(path: string, owner: Owner): PackageExtension {
	const declared = readPackageManifest(path);
	if (!declared?.thread || !/\.[cm]?js$/.test(declared.entryPath)) {
		return requireProcess(owner);
	}
	return declared;
}

/** The instance owns its channel. Only its captured, permission-checked API can answer calls. */
export async function startThreadExtension(
	owner: Owner,
	declared: PackageExtension,
	extension: Extension,
	api: ExtensionAPI,
	runtime: ExtensionRuntime,
): Promise<void> {
	const current = threadDeclaration(extension.resolvedPath, owner);
	if (
		current.entryPath !== declared.entryPath ||
		current.version !== declared.version ||
		JSON.stringify(current.manifest) !== JSON.stringify(declared.manifest)
	) {
		throw new Error("Extension changed before activation. Reload to apply the change.");
	}
	const group = groups.get(owner) ?? startGroup(owner);
	const { port1, port2 } = new MessageChannel();
	const active = () => {
		runtime.assertActive();
		extension.lifetime.assertActive();
	};
	const port = new ThreadPort(
		port1,
		bindConversationEnvironment(async (request, signal) => {
			active();
			if (request.kind !== "exec") throw new Error("Unexpected host request");
			const { timeout, cwd, maxOutputBytes } = request.options;
			const result = await api.exec(request.command, request.args, { timeout, cwd, maxOutputBytes, signal });
			active();
			return result;
		}),
	);
	group.ports.add(port);
	const owned = instances.get(runtime) ?? new Set<Extension>();
	instances.set(runtime, owned);
	owned.add(extension);
	extension.lifetime.onRetire(() => {
		owned.delete(extension);
		port.close();
		group.ports.delete(port);
		if (!group.ports.size && groups.get(owner) === group) closeExtensionGroup(owner);
	});
	group.worker.postMessage(port2, [port2]);
	port1.unref();
	const registrations = await port.call<ThreadRegistration[]>(
		{ kind: "start", entry: declared.entryPath, settings: api.settings },
		AbortSignal.timeout(30000),
	);
	active();
	for (const registration of registrations) {
		const invoke = async <T>(
			args: unknown[],
			ctx: ExtensionContext,
			signal = ctx.signal,
			progress?: Parameters<ToolDefinition["execute"]>[3],
		): Promise<T> => {
			active();
			const { cwd, mode, hasUI } = ctx;
			const context = { cwd, mode, hasUI, ...("invokedBy" in ctx && { invokedBy: ctx.invokedBy }) };
			const update = (event: ThreadUpdate) => {
				active();
				if (event.kind === "notify") ctx.ui.notify(...event.args);
				else progress?.(event.result);
			};
			const result = await port.call<T>(
				{
					kind: "invoke",
					callback: registration.callback,
					args,
					context,
					tool: registration.kind === "tool",
					settings: api.settings,
				},
				signal,
				update,
			);
			active();
			signal?.throwIfAborted();
			return result;
		};
		switch (registration.kind) {
			case "command": {
				const { name, description, remoteSafe } = registration.options;
				api.registerCommand(name, { description, remoteSafe, handler: (args, ctx) => invoke([args], ctx) });
				break;
			}
			case "event": {
				if (!EVENTS.has(registration.name))
					throw new Error(`Unsupported extension thread event: ${registration.name}`);
				const on = api.on as (
					name: string,
					handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>,
				) => void;
				on(registration.name, (event, ctx) => invoke([event], ctx));
				break;
			}
			case "tool":
				api.registerTool({
					...registration.options,
					execute: (id, params, signal, progress, ctx, origin) =>
						invoke([id, params, origin], ctx, signal, progress),
				});
				break;
		}
	}
}
