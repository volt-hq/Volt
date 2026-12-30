// The source worker owns SQLite, including creation, writer locks and store
// generations. Return only the log identity and placement, never its contents.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ConversationLockedError } from "./src/core/conversation-log/conversation-lock.ts";
import { resolveIrohRemoteWorkspaceProjectTrusted } from "./src/core/remote/iroh/host-policy.ts";
import { isIrohRemoteHostStorageFullError } from "./src/core/remote/iroh/protocol.ts";
import { findSessionLocation, getDefaultSessionDir, SessionManager } from "./src/core/session-manager.ts";
import { classifyOperationalStoreError } from "./src/core/session-store/sqlite-errors.ts";
import { SessionStoreError } from "./src/core/session-store/types.ts";
import { ProjectTrustStore } from "./src/core/trust-manager.ts";

process.execArgv = ["--conditions=volt-source"];
const { root, resourcesRoot, cwd, target, requested, review } = JSON.parse(readFileSync(0, "utf8"));
const agent = process.env.VOLT_CODING_AGENT_DIR;
const directory = getDefaultSessionDir(agent);
const projectTrusted = resolveIrohRemoteWorkspaceProjectTrusted(
	{ path: root },
	{ resourcesRoot, trustStore: new ProjectTrustStore(agent) },
);

// Match session-target.ts without sending the cause (which can contain host paths).
function failureOutcome(error) {
	if (error instanceof ConversationLockedError) {
		return error.holder === "this_process" ? "duplicate_conversation_connection" : "conversation_locked";
	}
	const store = error instanceof SessionStoreError ? error : classifyOperationalStoreError(error);
	if (store?.code === "store_full" || isIrohRemoteHostStorageFullError(error)) return "host_storage_full";
	if (["closed", "invalid_response", "store_initialization_failed", "store_schema_mismatch", "store_busy", "store_io_error", "worker_failed"].includes(store?.code)) {
		return "workspace_unavailable";
	}
	return "session_unavailable";
}

try {
	const stored = requested && (await findSessionLocation(directory, requested));
	let result;
	if (stored) {
		let member;
		if (review && review.sessionId === requested) {
			if (stored.cwd !== cwd || stored.cwdKey !== cwd) throw new Error("Review checkout changed");
			const pending = review.sessionGeneration === undefined;
			if (!pending && (stored.ref.storeId !== review.storeId || stored.ref.sessionGeneration !== review.sessionGeneration)) {
				throw new Error("Review log changed");
			}
			const manager = pending ? await SessionManager.open(stored.ref) : await SessionManager.openReadOnly(stored.ref);
			try {
				if (manager.getCwd() !== cwd || !isDeepStrictEqual(manager.getSessionRef(), stored.ref)) throw new Error("Review changed");
				if (pending) await manager.logWriter.recordPrReviewBinding(review.placement);
				else if (!isDeepStrictEqual(manager.getPrReviewBinding(), review.placement)) throw new Error("Review binding changed");
			} finally {
				await manager.closePersistence();
			}
		} else if (stored.cwd !== root) {
			// openSessionIndex is embedded with this adapter. Re-read on the
			// second pass under the lease, not just before acquiring it.
			const index = openSessionIndex(join(directory, "sessions.sqlite"));
			try {
				member = index.lookup(requested, "")?.member;
			} finally {
				index.close();
			}
		}
		result = { reference: stored.ref, cwd: stored.cwd, cwdKey: stored.cwdKey, createdAt: stored.created.getTime(), selection: "resumed", member };
	} else if (target === "session" && !review) {
		// Only a successful lookup with no row can trigger a last-session replacement.
		result = { missing: true };
	} else if (target !== "session" && (!review || (target === "new" && review.sessionGeneration === undefined))) {
		const manager = await SessionManager.create(cwd, directory, target === "new" ? { id: requested } : undefined);
		try {
			if (review) await manager.logWriter.recordPrReviewBinding(review.placement);
			result = {
				reference: manager.getSessionRef(), cwd, cwdKey: cwd, createdAt: Date.parse(manager.getHeader().timestamp),
				selection: target === "last" && requested ? "created_after_missing" : "created",
			};
		} finally {
			await manager.closePersistence();
		}
	}
	process.stdout.write(JSON.stringify({ ...result, projectTrusted }));
} catch (error) {
	process.stdout.write(JSON.stringify({ failure: failureOutcome(error) }));
}
