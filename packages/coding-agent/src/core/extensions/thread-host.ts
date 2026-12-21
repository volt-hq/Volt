import { MessageChannel, Worker } from "node:worker_threads";
import { bindConversationEnvironment, type terminalEnvironment } from "../../utils/conversation-environment.ts";
import { LOCAL_EXTENSION_VERSION, type PackageExtension, readModuleManifest } from "./manifest.ts";
import { PanelHost } from "./thread-panel.ts";
import { THREAD_EVENTS, ThreadPort, type ThreadRegistration, type ThreadUpdate } from "./thread-port.ts";
import { extensionWorkerUrl, inspectThreadSource, type ThreadSource } from "./thread-source.ts";
import type { Extension, ExtensionAPI, ExtensionContext, ExtensionRuntime, ToolDefinition } from "./types.ts";

type Owner = NonNullable<ReturnType<typeof terminalEnvironment>>;
interface Group {
	worker: Worker;
	ports: Set<ThreadPort>;
}
export const processRequired = new WeakSet<Owner>();
const groups = new WeakMap<Owner, Group>();
const instances = new WeakMap<ExtensionRuntime, Set<Extension>>();
const declarations = new WeakMap<ExtensionRuntime, Set<() => void>>();
let nextModule = 0;

export function retireThreadInstances(runtime: ExtensionRuntime): void {
	for (const dispose of declarations.get(runtime) ?? []) dispose();
	declarations.delete(runtime);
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
	const worker = new Worker(extensionWorkerUrl("worker"), { env: { ...process.env, ...owner }, execArgv: [] });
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

export function requireProcess(owner: Owner): never {
	processRequired.add(owner);
	throw new Error("Extension change pending. This session needs to reconnect to a separate process when idle.");
}

export async function threadSource(path: string, owner: Owner, installed = false): Promise<ThreadSource> {
	try {
		const source = await inspectThreadSource(path, installed);
		if (source) return source;
	} catch {
		// The ordinary loader owns path and manifest diagnostics.
	}
	return requireProcess(owner);
}

function connect(owner: Owner, receive: ConstructorParameters<typeof ThreadPort>[1], typescript: boolean) {
	const group = groups.get(owner) ?? startGroup(owner);
	const { port1, port2 } = new MessageChannel();
	const port = new ThreadPort(port1, receive, typescript);
	group.ports.add(port);
	group.worker.postMessage({ port: port2, typescript }, [port2]);
	port1.unref();
	return {
		port,
		dispose() {
			port.close();
			group.ports.delete(port);
			if (!group.ports.size && groups.get(owner) === group) closeExtensionGroup(owner);
		},
	};
}

export interface ThreadDeclaration extends PackageExtension {
	readonly source: ThreadSource;
	readonly moduleId?: number;
	readonly discard?: () => void;
}

/** A loose file is evaluated once at declaration, even if disabled. Keep its factory in the
 * group's isolate until the owning runtime retires. A package stays unevaluated until enabled. */
export async function threadDeclaration(
	path: string,
	owner: Owner,
	installed = false,
	runtime?: ExtensionRuntime,
): Promise<ThreadDeclaration> {
	const source = await threadSource(path, owner, installed);
	if (source.pkg) return { ...source.pkg, source };
	const { entryPath, compiled } = source;
	if (!compiled) return requireProcess(owner);
	const moduleId = ++nextModule;
	const { port, dispose } = connect(
		owner,
		async () => {
			throw new Error("Unexpected declaration request");
		},
		true,
	);
	let discard: (() => void) | undefined;
	try {
		const manifest = await port.call<unknown>(
			{ kind: "declare", entry: entryPath, compiled, moduleId },
			AbortSignal.timeout(30000),
		);
		const checked = readModuleManifest({ manifest });
		if (runtime) {
			runtime.assertActive();
			const owned = declarations.get(runtime) ?? new Set<() => void>();
			declarations.set(runtime, owned);
			discard = () => {
				owned.delete(dispose);
				dispose();
			};
			owned.add(dispose);
		}
		return { manifest: checked, entryPath, version: LOCAL_EXTENSION_VERSION, source, moduleId, discard };
	} finally {
		if (!discard) dispose();
	}
}

/** The instance owns its channel. Only its captured, permission-checked API can answer calls. */
export async function startThreadExtension(
	owner: Owner,
	declared: ThreadDeclaration,
	extension: Extension,
	api: ExtensionAPI,
	runtime: ExtensionRuntime,
): Promise<void> {
	runtime.assertActive();
	const current = await threadSource(extension.resolvedPath, owner);
	if (
		current.entryPath !== declared.entryPath ||
		current.id !== declared.source.id ||
		current.pkg?.version !== declared.source.pkg?.version ||
		JSON.stringify(current.pkg?.manifest) !== JSON.stringify(declared.source.pkg?.manifest)
	) {
		throw new Error("Extension changed before activation. Reload to apply the change.");
	}
	const active = () => {
		runtime.assertActive();
		extension.lifetime.assertActive();
	};
	active();
	const panels = current.compiled?.mode === "prompt-panel" ? new PanelHost() : undefined;
	const { port, dispose } = connect(
		owner,
		bindConversationEnvironment(async (request, signal) => {
			active();
			if (panels && (request.kind === "history" || request.kind === "show"))
				return panels.receive(request, api, active);
			if (request.kind !== "exec") throw new Error("Unexpected host request");
			const { timeout, cwd, maxOutputBytes } = request.options;
			const result = await api.exec(request.command, request.args, { timeout, cwd, maxOutputBytes, signal });
			active();
			return result;
		}),
		!!current.compiled,
	);
	const owned = instances.get(runtime) ?? new Set<Extension>();
	instances.set(runtime, owned);
	owned.add(extension);
	extension.lifetime.onRetire(() => {
		owned.delete(extension);
		dispose();
	});
	const registrations = await port.call<ThreadRegistration[]>(
		{
			kind: "start",
			entry: declared.entryPath,
			settings: api.settings,
			moduleId: declared.moduleId,
			compiled: current.pkg ? current.compiled : undefined,
		},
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
				else if (event.kind === "panel") ctx.ui.setPanel(...event.args);
				else if (event.kind === "status") ctx.ui.setStatus(...event.args);
				else if (event.kind === "title") ctx.ui.setTitle(...event.args);
				else if (event.kind === "progress") progress?.(event.result);
			};
			const panelToken =
				hasUI && registration.kind === "event"
					? panels?.begin(ctx, registration.name === "session_start")
					: undefined;
			try {
				const result = await port.call<T>(
					{
						kind: "invoke",
						panelToken,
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
			} finally {
				if (panelToken !== undefined) panels?.end(panelToken);
			}
		};
		switch (registration.kind) {
			case "review": {
				const { modules, entryPath } = current;
				if (!modules || current.compiled?.mode !== "review-engine")
					throw new Error("Expected a verified review graph");
				api.registerReviewEngine(registration.name, {
					...registration.options,
					run: async (ctx) => {
						active();
						// Registration uses only metadata. Load session execution on the first review.
						const { runThreadReview } = await import("./thread-review-host.ts");
						await runThreadReview(port, registration.callback, api.settings, entryPath, modules, ctx, active);
					},
				});
				break;
			}
			case "command": {
				const { name, description, remoteSafe } = registration.options;
				api.registerCommand(name, { description, remoteSafe, handler: (args, ctx) => invoke([args], ctx) });
				break;
			}
			case "event": {
				if (!THREAD_EVENTS.has(registration.name))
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
