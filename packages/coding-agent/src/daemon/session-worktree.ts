import { existsSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { getCliCommand, getProjectCliCommand, quoteCliPath, VERSION } from "../config.ts";
import { resumedSessionLocation, type SessionManager, type SessionReference } from "../core/session-manager.ts";
import { SESSION_STORE_DATABASE_FILENAME, SQLiteSessionStoreClient } from "../core/session-store/index.ts";
import type { NativeFileLock } from "../core/workspace-fs/native-loader.ts";
import { canonicalizePath } from "../utils/paths.ts";
import { createDaemonClient } from "./control-client.ts";
import type { ControlWorktreeStatus } from "./control-protocol.ts";
import { getDaemonPaths } from "./paths.ts";
import { ensureDaemonRunning } from "./spawn.ts";
import { readVoltdWorktreeRecords } from "./state.ts";
import { WorkspacePlacementIndex } from "./workspace-sessions.ts";
import { tryAcquireWorktreeLock } from "./worktree-lock.ts";
import { getWorktreesRootSpellings, isOtherRuntimeWorktree, worktreesRootForPath } from "./worktree-path.ts";

/** A local client can tell whether an existing directory still needs daemon restoration. */
export function localWorktreePlacements(agentDir: string): Promise<WorkspacePlacementIndex> {
	const state = readVoltdWorktreeRecords(getDaemonPaths(agentDir).statePath);
	return WorkspacePlacementIndex.build(state.workspaces, state.worktrees, agentDir);
}

/** Only on a local failure: don't suggest a file import, a different store, or a source-linked fork. */
export async function unavailableWorktreeMessage(ref: SessionReference): Promise<string> {
	const message = "Cannot restore the session's managed worktree: the original checkout is unavailable.";
	const { sessionId, sessionDirectory, sessionGeneration } = ref;
	if (sessionId.endsWith(".jsonl") || !existsSync(join(sessionDirectory, SESSION_STORE_DATABASE_FILENAME)))
		return message;
	try {
		const store = await SQLiteSessionStoreClient.open(sessionDirectory);
		try {
			if (store.info.storeId !== ref.storeId) return message;
			// A discussion's first entry is its permanent link, even if the source has since reset it.
			const first = await store.readEntries({ sessionId, sessionGeneration, afterOrdinal: 0, limit: 1 });
			if (!first || first.entries[0]?.type === "review_discussion_link") return message;
		} finally {
			await store.close();
		}
	} catch {
		return message;
	}
	return `${message} To copy its history, run \`${getProjectCliCommand()} --fork ${sessionId} --session-dir ${quoteCliPath(sessionDirectory)}\` from the checkout you want as the fork's home. A recorded move can make another worktree active. Check the footer before editing. If needed, ask the agent to use \`worktree exit\` to return home.`;
}

export class LocalSessionWorktreeRestoreError extends Error {
	readonly outcome = "session_unavailable";

	constructor(message: string, cause: unknown) {
		super(`${message} ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
		this.name = "LocalSessionWorktreeRestoreError";
	}
}

/** A managed worktree to create: its id (`name`), branch, and base ref, the daemon's defaults when omitted. */
export interface SessionWorktreeCreateOptions {
	readonly name?: string;
	readonly branch?: string;
	readonly baseRef?: string;
	/** Check out `branch` when it already exists, instead of failing. */
	readonly reuseBranch?: boolean;
	/**
	 * The conversation creating the worktree for itself. The daemon records it
	 * as the creator: `list` reports it, and the daemon reclaims the worktree
	 * once that conversation is idle and restores it when it reopens there.
	 */
	readonly sessionId?: string;
}

/**
 * A conversation worker's route to its daemon for managed checkouts, over its
 * own control connection: the daemon restores the archived checkout of a
 * session of the worker's workspace and pins it until the release runs, and
 * creates, lists, and removes for the worker's extensions the worktrees of
 * the repository a conversation in `cwd` works in.
 */
export interface SessionWorktreeDaemon {
	restore(sessionRef: SessionReference, cwd: string): Promise<() => Promise<void>>;
	create?(cwd: string, options: SessionWorktreeCreateOptions): Promise<ControlWorktreeStatus>;
	list?(cwd: string): Promise<ControlWorktreeStatus[]>;
	/** Remove the worktree `id`, keeping its branch; refused while it is dirty or busy. */
	remove?(cwd: string, id: string): Promise<void>;
	/**
	 * Close the finished subagents of the conversation `sessionId` in the worktree at `root`, which they keep
	 * busy while they are open. Resolves within a bounded time with how many keep it: `open` ones still run, or
	 * a client is viewing them, and then none closes; `closing` ones have not finished closing yet.
	 */
	closeSubagents?(sessionId: string, root: string): Promise<{ open: number; closing: number }>;
}

interface LocalWorktreeOwnership {
	lock: NativeFileLock;
	/** Release the daemon's pin, when the daemon restored the checkout. */
	release?: () => Promise<void>;
	owners: Set<SessionManager>;
}

// Ownership follows the manager from CLI preparation into the runtime. Same-cwd
// replacements retain it before disposing the old session, without a protection gap.
const localWorktrees = new WeakMap<SessionManager, LocalWorktreeOwnership>();

/** This process is a conversation worker: it reaches its daemon only over its own connection. */
let conversationWorkerProcess = false;

/**
 * Mark this process as a conversation worker. A managed checkout opened
 * without the worker's route then fails instead of reaching for a daemon
 * (which, its own daemon gone, would start another from inside the worker).
 */
export function markConversationWorkerProcess(): void {
	conversationWorkerProcess = true;
}

export function retainLocalSessionWorktree(source: SessionManager, target: SessionManager): void {
	const ownership = localWorktrees.get(source);
	if (!ownership || localWorktrees.has(target) || source.getCwd() !== target.getCwd()) return;
	// A shared cwd is not authorization to resume a stored session. Only new sessions inherit the lock.
	if (resumedSessionLocation(target)) return;
	ownership.owners.add(target);
	localWorktrees.set(target, ownership);
}

export async function releaseLocalSessionWorktree(manager: SessionManager): Promise<void> {
	const ownership = localWorktrees.get(manager);
	if (!ownership) return;
	localWorktrees.delete(manager);
	ownership.owners.delete(manager);
	if (ownership.owners.size === 0) {
		try {
			await ownership.release?.();
		} finally {
			ownership.lock.close();
		}
	}
}

export async function closeLocalSessionManager(manager: SessionManager): Promise<void> {
	try {
		await manager.closePersistence();
	} finally {
		await releaseLocalSessionWorktree(manager);
	}
}

/**
 * Restore through the daemon, then retain process-owned protection through
 * teardown. A conversation worker passes its own route to its daemon
 * (`daemon`): it asks only for a missing or archived checkout.
 */
export async function restoreLocalSessionWorktree(
	sessionManager: SessionManager,
	agentDir: string,
	daemon?: SessionWorktreeDaemon,
): Promise<void> {
	const cwd = sessionManager.getCwd();
	const sessionRef = sessionManager.getSessionRef();
	if (localWorktrees.has(sessionManager)) return;
	const stored = resumedSessionLocation(sessionManager);
	const roots = getWorktreesRootSpellings(agentDir);
	const storedRoot = stored && worktreesRootForPath(roots, stored.cwdKey);
	const managedHome = storedRoot ? stored : undefined;
	const physical = canonicalizePath(cwd);
	const directory = managedHome?.cwdKey ?? (worktreesRootForPath(roots, cwd) ? cwd : physical);
	const root = storedRoot ?? worktreesRootForPath(roots, directory);
	if (!root) return;

	try {
		if (
			isOtherRuntimeWorktree(agentDir, directory) ||
			(physical !== directory && isOtherRuntimeWorktree(agentDir, physical))
		) {
			throw new Error("This checkout is managed by the other Volt runtime.");
		}
		if (
			managedHome &&
			cwd !== managedHome.cwdKey &&
			(existsSync(cwd) ? realpathSync.native(cwd) !== managedHome.cwdKey : cwd !== managedHome.cwd)
		) {
			throw new Error("A managed conversation cannot be redirected to another directory");
		}
		const placements = await localWorktreePlacements(agentDir);
		const selected = (managedHome ? placements.placeSession(managedHome) : placements.place(directory))?.worktree;
		if (daemon && managedHome && !selected && existsSync(cwd))
			throw new Error("Stored session does not belong to this checkout");
		// Use the registered checkout itself, including nested adoptions. An ephemeral or
		// daemon-pinned checkout without a local state snapshot uses the managed layout.
		const segments = relative(root, directory).split(sep);
		if (!selected && segments.length < 2) throw new Error("The session cwd is not inside a managed checkout");
		const checkoutPath = selected?.path ?? join(root, segments[0], segments[1]);
		const retain = async (release?: () => Promise<void>) => {
			const lock = tryAcquireWorktreeLock(agentDir, checkoutPath, true);
			if (!lock) throw new Error("Managed checkout is being reclaimed; retry the session.");
			try {
				if (!existsSync(cwd)) throw new Error("The session's managed checkout is unavailable; retry the session.");
				if (managedHome && realpathSync.native(cwd) !== managedHome.cwdKey)
					throw new Error("The session's managed checkout moved");
				if (daemon && managedHome) {
					// Recheck the selected record while protected against reclamation.
					const worktree = (await localWorktreePlacements(agentDir)).placeSession(managedHome)?.worktree;
					if (worktree?.path !== checkoutPath || worktree.checkoutArchive)
						throw new Error("Stored session does not belong to this checkout");
				}
				localWorktrees.set(sessionManager, { lock, release, owners: new Set([sessionManager]) });
			} catch (error) {
				lock.close();
				throw error;
			}
		};
		// Ephemeral sessions cannot request durable restoration, but must still
		// hold checkout protection before running in an existing managed cwd.
		if (!sessionRef) {
			await retain();
			return;
		}
		if (daemon) {
			// Never re-enter exclusive preparation. But an interrupted restore can leave a
			// directory on disk before the daemon has populated its tracked files.
			if (existsSync(cwd) && !selected?.checkoutArchive) {
				await retain();
				return;
			}
			const release = await daemon.restore(sessionRef, cwd);
			try {
				await retain(release);
			} catch (error) {
				await release().catch(() => undefined);
				throw error;
			}
			return;
		}
		if (conversationWorkerProcess) {
			throw new Error("A conversation worker restores a managed checkout only through its daemon connection");
		}
		const ensured = await ensureDaemonRunning(agentDir);
		if (!ensured.healthy) {
			throw new Error(
				`voltd is unavailable (${ensured.state}). Run \`${getCliCommand()} daemon start\` and retry; refusing to resume in another directory.`,
			);
		}
		const client = createDaemonClient({
			socketPath: ensured.socketPath,
			authToken: ensured.authToken,
			client: "cli",
			version: VERSION,
			reconnect: false,
		});
		try {
			const response = await client.request({
				type: "worktree_restore",
				path: cwd,
				sessionRef,
			});
			if (response.type !== "ok") {
				throw new Error(response.type === "error" ? response.message : "unexpected daemon response");
			}
			// The connection reservation bridges restoration into process-owned
			// protection. If disconnect raced reclamation, exclusive ownership or
			// the missing cwd rejects startup instead of publishing an unsafe runtime.
			await retain(() => client.close());
		} catch (error) {
			await client.close();
			throw error;
		}
	} catch (error) {
		const message = sessionRef
			? await unavailableWorktreeMessage(sessionRef)
			: "Cannot restore the session's managed worktree.";
		throw new LocalSessionWorktreeRestoreError(message, error);
	}
}
