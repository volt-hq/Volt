/** The TUI's connector for tests of a lost connection: a test ends the connection, and says when it opens again. */

import type {
	ConnectorOpenOptions,
	ConnectorTarget,
	ConversationConnector,
	OpenedConversation,
} from "../../src/client/conversation-connector.ts";
import type { InProcessConnector } from "../../src/client/in-process-connector.ts";
import { terminalProfile } from "../../src/core/protocol/profiles.ts";
import { serveConnection } from "../../src/core/protocol/server/connection.ts";
import { createLoopbackRpcTransportPair } from "../../src/core/protocol/transport/index.ts";
import type {
	RpcCloseHandler,
	RpcLineHandler,
	RpcTransport,
	RpcValueHandler,
} from "../../src/core/protocol/transport/transport.ts";

/** A connection that can end unannounced, as a crashed worker's does. */
class LosableTransport implements RpcTransport {
	private readonly inner: RpcTransport;
	private readonly closeHandlers = new Set<RpcCloseHandler>();

	constructor(inner: RpcTransport) {
		this.inner = inner;
		inner.onClose?.((error) => this.closed(error));
	}

	write(value: object): void | Promise<void> {
		return this.inner.write(value);
	}

	onLine(handler: RpcLineHandler): () => void {
		return this.inner.onLine(handler);
	}

	onValue(handler: RpcValueHandler): () => void {
		const onValue = this.inner.onValue;
		if (onValue === undefined) throw new Error("The connection passes no values");
		return onValue.call(this.inner, handler);
	}

	onClose(handler: RpcCloseHandler): () => void {
		this.closeHandlers.add(handler);
		return () => this.closeHandlers.delete(handler);
	}

	close(): void | Promise<void> {
		return this.inner.close();
	}

	/** End the connection for the client before the host hears of it. */
	lose(): void {
		this.closed(new Error("The connection was lost"));
	}

	private closed(error: Error | undefined): void {
		for (const handler of [...this.closeHandlers]) handler(error);
	}
}

/**
 * The harness's connector, as a connector to a host that runs elsewhere: the
 * client resumes on a connection it opens again, once `reopen` lets it. With
 * `keepsOpen`, its conversations stay open without the client and go on, as a
 * conversation worker's do; the harness's connector closes the one it leaves.
 */
export class ResumingConnector implements ConversationConnector {
	readonly reconnects = true;
	/** Opens wait for it. */
	reopen: Promise<void> = Promise.resolve();
	private readonly inner: InProcessConnector;
	private readonly keepsOpen: boolean;
	private connection: LosableTransport | undefined;

	constructor(inner: InProcessConnector, options: { keepsOpen?: boolean } = {}) {
		this.inner = inner;
		this.keepsOpen = options.keepsOpen === true;
	}

	async open(target: ConnectorTarget, options?: ConnectorOpenOptions): Promise<OpenedConversation> {
		await this.reopen;
		const opened = this.keepsOpen ? this.serve(target) : await this.inner.open(target, options);
		this.connection = new LosableTransport(opened.transport);
		return { ...opened, transport: this.connection };
	}

	private serve(target: ConnectorTarget): OpenedConversation {
		const { host } = this.inner;
		const conversation = target.kind === "startup" ? this.inner.conversation : host.get(target.sessionId);
		if (!conversation || conversation.closed) throw new Error("The conversation is not open in this host");
		const pair = createLoopbackRpcTransportPair();
		serveConnection(pair.server, terminalProfile, {
			host,
			conversation,
			anchor: false,
			clientKey: "the-tui",
			redirect: {
				// A stored conversation that is still open is not opened again: the client reconnects to it.
				hostTarget: async ({ sessionId, conversation: opened }) =>
					opened === undefined && host.get(sessionId) ? undefined : { async commit() {}, async abort() {} },
				hostsClientMoves: true,
				hostsStoredSessions: true,
			},
		});
		return { transport: pair.client, sessionId: conversation.id, notices: [] };
	}

	/** Lose the client's connection. */
	lose(): void {
		if (this.connection === undefined) throw new Error("Nothing is served");
		this.connection.lose();
	}

	stopServing(): void {
		this.inner.stopServing();
	}

	dispose(options?: { beforeDispose?: () => void }): Promise<void> {
		return this.inner.dispose(options);
	}

	daemonWorkspaceName(): string | undefined {
		return this.inner.daemonWorkspaceName();
	}

	onThemeSnapshot(listener: (themeName: string) => void): () => void {
		return this.inner.onThemeSnapshot(listener);
	}
}
