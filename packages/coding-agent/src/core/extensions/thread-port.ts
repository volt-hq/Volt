/** Private to one extension instance. No message can select a conversation or an environment. */
import { deserialize, serialize } from "node:v8";
import type { MessagePort } from "node:worker_threads";
import type { ExecOptions } from "../exec.ts";
import type { PanelRequest } from "./thread-panel.ts";
import type { ReviewChannelRequest, ReviewStart, ReviewUpdate } from "./thread-review-types.ts";
import type { ExtensionContext, RegisteredCommand, ReviewEngineOptions, ToolDefinition } from "./types.ts";

export const THREAD_BUILTINS = new Set(["node:fs", "node:fs/promises", "node:path", "node:os", "node:child_process"]);
export const THREAD_EVENTS = new Set([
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

export interface ThreadCode {
	readonly code: string;
	readonly types: boolean;
	readonly imports?: string[];
	readonly mode?: "prompt-panel" | "review-engine";
}

export type ThreadRegistration =
	| { kind: "review"; name: string; options: Omit<ReviewEngineOptions, "run">; callback: number }
	| { kind: "event"; name: string; callback: number }
	| { kind: "command"; options: Pick<RegisteredCommand, "name" | "description" | "remoteSafe">; callback: number }
	| { kind: "tool"; options: Omit<ToolDefinition, "execute">; callback: number };

export type ThreadRequest =
	| PanelRequest
	| ReviewStart
	| ReviewChannelRequest
	| { kind: "declare"; entry: string; compiled: ThreadCode; moduleId: number }
	| { kind: "start"; entry: string; settings: unknown; compiled?: ThreadCode; moduleId?: number }
	| {
			kind: "invoke";
			callback: number;
			args: unknown[];
			settings: unknown;
			context: Pick<ExtensionContext, "cwd" | "mode" | "hasUI"> & { invokedBy?: unknown };
			tool: boolean;
			panelToken?: number;
	  }
	| { kind: "exec"; command: string; args: string[]; options: Omit<ExecOptions, "signal"> };

export type ThreadUpdate =
	| ReviewUpdate
	| { kind: "panel"; args: Parameters<ExtensionContext["ui"]["setPanel"]> }
	| { kind: "status"; args: Parameters<ExtensionContext["ui"]["setStatus"]> }
	| { kind: "title"; args: Parameters<ExtensionContext["ui"]["setTitle"]> }
	| { kind: "notify"; args: Parameters<ExtensionContext["ui"]["notify"]> }
	| { kind: "progress"; result: Parameters<NonNullable<Parameters<ToolDefinition["execute"]>[3]>>[0] };

type Frame =
	| { type: "request"; id: number; request: ThreadRequest }
	| { type: "cancel"; id: number }
	| { type: "update"; id: number; update: ThreadUpdate }
	| { type: "response"; id: number; result?: unknown; error?: string };

type Receiver = (
	request: ThreadRequest,
	signal: AbortSignal,
	update: (event: ThreadUpdate) => void,
) => Promise<unknown>;

const MAX_PENDING = 128;
const MAX_BYTES = 4 * 1024 * 1024;
// Allow the default 10 MiB per output stream plus envelope overhead for existing TS extensions.
const MAX_TRANSFER = 32 * 1024 * 1024;

export class ThreadPort {
	private readonly port: MessagePort;
	private readonly largeTransfers: boolean;
	private next = 0;
	private closed = false;
	private readonly incoming = new Map<number, AbortController>();
	private readonly pending = new Map<
		number,
		{
			resolve: (value: unknown) => void;
			reject: (reason: unknown) => void;
			update?: (event: ThreadUpdate) => void;
		}
	>();

	constructor(port: MessagePort, receive: Receiver, largeTransfers = false) {
		this.largeTransfers = largeTransfers;
		this.port = port;
		port.on("close", () => this.close());
		port.on("messageerror", () => this.close());
		port.on("message", (message: Frame | Uint8Array) => {
			if (this.closed) return;
			let frame: Frame;
			if (message instanceof Uint8Array) {
				if (!this.largeTransfers || message.byteLength > MAX_TRANSFER) return this.close();
				try {
					frame = deserialize(message);
				} catch {
					return this.close();
				}
			} else frame = message;
			const { id } = frame;
			switch (frame.type) {
				case "cancel":
					this.incoming.get(id)?.abort();
					break;
				case "request":
					void this.receive(id, frame.request, receive);
					break;
				case "update":
					try {
						this.pending.get(id)?.update?.(frame.update);
					} catch (error) {
						this.pending.get(id)?.reject(error);
						this.pending.delete(id);
						this.send({ type: "cancel", id });
					}
					break;
				case "response": {
					const call = this.pending.get(id);
					this.pending.delete(id);
					if (frame.error !== undefined) call?.reject(new Error(frame.error));
					else call?.resolve(frame.result);
					break;
				}
			}
		});
	}

	private send(frame: Frame): void {
		if (this.closed) return;
		if (frame.type === "request" && frame.request.kind === "review") {
			const { port, ...rest } = frame.request;
			if (!this.largeTransfers || serialize(rest).byteLength > MAX_TRANSFER) throw new Error("Invalid review start");
			this.port.postMessage(frame, [port]);
			return;
		}
		const encoded = serialize(frame);
		if (encoded.byteLength > MAX_BYTES) {
			if (!this.largeTransfers) throw new Error("Extension thread message exceeds 4 MiB");
			if (encoded.byteLength > MAX_TRANSFER) throw new Error("Extension thread message exceeds 32 MiB");
			// Transfer one bounded backing store instead of cloning a second large payload.
			this.port.postMessage(encoded, [encoded.buffer as ArrayBuffer]);
			return;
		}
		this.port.postMessage(frame);
	}

	private async receive(id: number, request: ThreadRequest, receive: Receiver): Promise<void> {
		if (this.incoming.size >= MAX_PENDING || this.incoming.has(id)) {
			this.send({ type: "response", id, error: "Too many extension requests" });
			return;
		}
		const controller = new AbortController();
		this.incoming.set(id, controller);
		try {
			const result = await receive(request, controller.signal, (update) => {
				if (this.incoming.get(id) === controller && !controller.signal.aborted)
					this.send({ type: "update", id, update });
			});
			if (!controller.signal.aborted) this.send({ type: "response", id, result });
		} catch (error) {
			this.send({
				type: "response",
				id,
				error: String(error instanceof Error ? error.message : error).slice(0, 2048),
			});
		} finally {
			this.incoming.delete(id);
		}
	}

	async call<T>(request: ThreadRequest, signal?: AbortSignal, update?: (event: ThreadUpdate) => void): Promise<T> {
		if (this.closed) throw new Error("Extension thread stopped");
		signal?.throwIfAborted();
		if (this.pending.size >= MAX_PENDING) throw new Error("Too many extension requests");
		const id = ++this.next;
		const result = Promise.withResolvers<unknown>();
		const abort = () => {
			if (!this.pending.delete(id)) return;
			result.reject(signal?.reason);
			this.send({ type: "cancel", id });
		};
		this.pending.set(id, { ...result, update });
		signal?.addEventListener("abort", abort, { once: true });
		try {
			this.send({ type: "request", id, request });
			return (await result.promise) as T;
		} finally {
			this.pending.delete(id);
			signal?.removeEventListener("abort", abort);
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.port.close();
		for (const controller of this.incoming.values()) controller.abort();
		this.incoming.clear();
		for (const call of this.pending.values()) call.reject(new Error("Extension thread stopped"));
		this.pending.clear();
	}
}
