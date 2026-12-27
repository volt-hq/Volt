/**
 * Deleting a stored session keeps a recovery snapshot: once the session's lock
 * is found free, the session is exported as JSONL into
 * `deleted-session-snapshots` under its session directory and deleted as of the
 * snapshot's last entry, and then the snapshot goes to the system trash when a
 * `trash` command takes it. A delete refused by the lock leaves no snapshot;
 * one that fails otherwise leaves it where it was written.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { programPath } from "../utils/find-program.ts";
import { ensurePrivateDirectorySync } from "../utils/private-files.ts";
import {
	ConversationLock,
	ConversationLockedError,
	changeStoredConversation,
} from "./conversation-log/conversation-lock.ts";
import { SessionManager, type SessionReference } from "./session-manager.ts";
import { removeSessionScratch } from "./session-scratch.ts";

/** How long a `trash` command may take before the snapshot stays where it is. */
const TRASH_TIMEOUT_MS = 10_000;

/** Whether a `trash` command moved `path` to the system trash. */
function moveToTrash(path: string): Promise<boolean> {
	return new Promise((resolve) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(programPath("trash"), path.startsWith("-") ? ["--", path] : [path], {
				stdio: "ignore",
				windowsHide: true,
			});
		} catch {
			resolve(false);
			return;
		}
		const timer = setTimeout(() => child.kill("SIGKILL"), TRASH_TIMEOUT_MS);
		timer.unref?.();
		child.once("error", () => {
			clearTimeout(timer);
			resolve(false);
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			resolve(code === 0);
		});
	});
}

/**
 * Delete the stored session `ref` after snapshotting it, and its scratch directory under the scratch root
 * `scratchRoot` (the `scratch.root` setting): whether it was deleted, and whether its snapshot went to the trash.
 * Throws `ConversationLockedError` while the session is open for writing.
 */
export async function deleteStoredSession(
	ref: SessionReference,
	scratchRoot: string | undefined,
): Promise<{ deleted: boolean; trashed: boolean }> {
	return changeStoredConversation(async () => {
		ConversationLock.acquire(ref.sessionDirectory, ref.sessionId).close();
		const recoveryDirectory = join(ref.sessionDirectory, "deleted-session-snapshots");
		ensurePrivateDirectorySync(recoveryDirectory);
		const snapshotPath = join(recoveryDirectory, `volt-session-${ref.sessionId}-${randomUUID()}.jsonl`);
		const snapshot = await SessionManager.exportJsonlSnapshot(ref, snapshotPath);
		try {
			if (!(await SessionManager.delete(ref, snapshot.lastOrdinal))) return { deleted: false, trashed: false };
		} catch (error) {
			// Opened since the check: nothing was deleted. After any other failure that is not certain.
			if (error instanceof ConversationLockedError) rmSync(snapshotPath, { force: true });
			throw error;
		}
		const trashed = await moveToTrash(snapshotPath);
		await removeSessionScratch(ref.sessionId, scratchRoot);
		return { deleted: true, trashed };
	});
}
