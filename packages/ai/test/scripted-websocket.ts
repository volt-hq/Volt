import { vi } from "vitest";

export type WebSocketInit = string | string[] | { headers?: Record<string, string> };

export interface ScriptedWebSocketOptions {
	respond?: (
		request: number,
		body: Record<string, unknown>,
		socket: ScriptedWebSocket,
	) => Record<string, unknown>[] | undefined;
	autoOpen?: boolean | ((socketIndex: number) => boolean);
	onConnect?: (socket: ScriptedWebSocket) => void;
	onSend?: (body: Record<string, unknown>, socket: ScriptedWebSocket) => void;
	onClose?: (socket: ScriptedWebSocket) => void;
}

export class ScriptedWebSocket extends EventTarget {
	static OPEN = 1;
	readyState = 0;
	readonly url: string;
	readonly headers: Record<string, string> | undefined;
	readonly sent: Record<string, unknown>[] = [];
	private readonly handleSend: (body: Record<string, unknown>) => void;
	private readonly handleClose: () => void;

	constructor(
		url: string,
		protocols: WebSocketInit | undefined,
		callbacks: {
			onSend: (body: Record<string, unknown>) => void;
			onClose: () => void;
		},
	) {
		super();
		this.url = url;
		this.headers =
			protocols && typeof protocols === "object" && !Array.isArray(protocols) ? protocols.headers : undefined;
		this.handleSend = callbacks.onSend;
		this.handleClose = callbacks.onClose;
	}

	open(): void {
		this.readyState = ScriptedWebSocket.OPEN;
		this.dispatchEvent(new Event("open"));
	}

	send(data: string): void {
		const body = JSON.parse(data) as Record<string, unknown>;
		this.sent.push(body);
		this.handleSend(body);
	}

	emit(events: Record<string, unknown>[]): void {
		for (const event of events) {
			this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
		}
	}

	close(): void {
		this.readyState = 3;
		this.handleClose();
	}
}

export function stubScriptedWebSockets(options: ScriptedWebSocketOptions = {}): ScriptedWebSocket[] {
	const sockets: ScriptedWebSocket[] = [];
	let requests = 0;

	class StubWebSocket extends ScriptedWebSocket {
		constructor(url: string, protocols?: WebSocketInit) {
			super(url, protocols, {
				onSend: (body) => {
					options.onSend?.(body, this);
					const events = options.respond?.(++requests, body, this);
					if (events && events.length > 0) {
						queueMicrotask(() => this.emit(events));
					}
				},
				onClose: () => {
					options.onClose?.(this);
				},
			});
			sockets.push(this);
			options.onConnect?.(this);
			const shouldOpen =
				typeof options.autoOpen === "function" ? options.autoOpen(sockets.length) : (options.autoOpen ?? true);
			if (shouldOpen) {
				queueMicrotask(() => this.open());
			}
		}
	}

	vi.stubGlobal("WebSocket", StubWebSocket);
	return sockets;
}
