import { changeStoredConversation } from "./conversation-log/conversation-lock.ts";
import { SessionManager, type SessionReference } from "./session-manager.ts";

/**
 * Name the stored session `ref`, whose log is open only while the name is written.
 * Throws `ConversationLockedError` while the session is open for writing.
 */
export async function renameStoredSession(ref: SessionReference, name: string): Promise<void> {
	const manager = await changeStoredConversation(() => SessionManager.open(ref));
	try {
		await manager.logWriter.appendSessionInfo(name);
	} finally {
		await manager.closePersistence();
	}
}
