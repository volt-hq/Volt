/** Private to one extension instance. No message can select a conversation or an environment. */
import { serialize } from "node:v8";
import type { MessagePort } from "node:worker_threads";
import type { ExecOptions } from "../exec.ts";
import type { ExtensionContext, RegisteredCommand, ToolDefinition } from "./types.ts";

export type ThreadRegistration =
	| { kind: "event"; name: string; callback: number }
	| { kind: "command"; options: Pick<RegisteredCommand, "name" | "description" | "remoteSafe">; callback: number }
	| { kind: "tool"; options: Omit<ToolDefinition, "execute">; callback: number };

export type ThreadRequest =
	| { kind: "start"; entry: string; settings: unknown }
	| {
			kind: "invoke";
			callback: number;
			args: unknown[];
			settings: unknown;
			context: Pick<ExtensionContext, "cwd" | "mode" | "hasUI"> & { invokedBy?: unknown };
			tool: boolean;
	  }
	| { kind: "exec"; command: string; args: string[]; options: Omit<ExecOptions, "signal"> };

export type ThreadUpdate =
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

export class ThreadPort {
	private readonly port: MessagePort;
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

	constructor(port: MessagePort, receive: Receiver) {
		this.port = port;
		port.on("close", () => this.close());
		port.on("messageerror", () => this.close());
		port.on("message", (frame: Frame) => {
			if (this.closed) return;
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
		if (serialize(frame).byteLength > MAX_BYTES) throw new Error("Extension thread message exceeds 4 MiB");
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
