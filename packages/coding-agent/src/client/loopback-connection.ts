import type { ConversationHost } from "../core/host/conversation-host.ts";
import type { HostedConversation } from "../core/host/hosted-conversation.ts";
import { localProfile } from "../core/protocol/profiles.ts";
import { serveConnection } from "../core/protocol/server/connection.ts";
import { createLoopbackRpcTransportPair } from "../core/protocol/transport/loopback-transport.ts";

export function openLoopbackConnection(host: ConversationHost, conversation: HostedConversation, anchor?: boolean) {
	const pair = createLoopbackRpcTransportPair();
	const connection = serveConnection(pair.server, localProfile, {
		host,
		conversation,
		...(anchor === undefined ? {} : { anchor }),
	});
	return { transport: pair.client, connection };
}
