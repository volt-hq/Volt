import type { RpcGitContext } from "@hansjm10/volt-protocol/git-context";
import { tryAcquireWorktreeLock } from "../../daemon/worktree-lock.ts";
import { resolvePath } from "../../utils/paths.ts";
import type { FileLock } from "../file-lock.ts";
import type { GitContextProvider } from "../git-context-provider.ts";
import type { GitContextProviderFactory, GitContextProviderLease } from "../git-context-provider-pool.ts";
import type { WorkDirectoryEntryData } from "../work-directory.ts";
import type { SessionGitContext } from "./git-context.ts";

/** The shared lock on a worktree, which keeps the daemon from removing it while the session works there. */
export interface WorktreeLock {
	readonly root: string;
	readonly lock: FileLock;
}

export interface SessionWorkDirectoryHost {
	readonly agentDir: string;
	/** The language servers' project root at home. */
	readonly homeWorkRoot: string;
	readonly gitContext: SessionGitContext;
	/** The Git context provider of the home directory, which the session holds for its life. */
	readonly homeGitContextProvider: GitContextProvider;
	/** Leases the Git context provider of a worktree. */
	readonly gitContextProviderFor: GitContextProviderFactory;
	/** Point the cwd-bound tools at `workRoot`. */
	retargetTools(workRoot: string): void;
	/** Tell the session's observers the Git context of the directory it moved to. */
	gitContextChanged(gitContext: RpcGitContext | null): void;
	/** Tell the session's observers it works in the worktree `state` now (home for undefined). */
	workDirectoryChanged(state: WorkDirectoryEntryData | undefined): void;
}

/**
 * The worktree the conversation works in, and what the session holds while it
 * does: the shared lock that keeps the daemon from removing it, and the lease
 * on its Git context provider. Commands and background jobs started in a
 * worktree hold its lock too (`hold`), so it stays locked after the
 * conversation leaves until they finish. Every path that ends the session's
 * hold on a worktree goes through `moveTo`, a hold's release, or `close`, so
 * none can leave either behind.
 */
export class SessionWorkDirectory {
	private readonly host: SessionWorkDirectoryHost;
	private _state: WorkDirectoryEntryData | undefined;
	/** The lock on the worktree the conversation works in. */
	private lock: WorktreeLock | undefined;
	/** The worktrees commands and jobs of the session still run in, by resolved root: one lock each, shared with `lock`. */
	private readonly holds = new Map<string, { lock: WorktreeLock; count: number }>();
	private lease: (GitContextProviderLease & { cwd: string; baseRef?: string }) | undefined;

	constructor(host: SessionWorkDirectoryHost) {
		this.host = host;
	}

	/** The worktree the conversation works in, as its log records it; undefined at home. */
	get state(): WorkDirectoryEntryData | undefined {
		return this._state;
	}

	/** Take the recorded state of the worktree the conversation already works in. */
	updateState(state: WorkDirectoryEntryData): void {
		this._state = { ...state };
	}

	/**
	 * The shared lock on `target`'s worktree: the one held when it is the same,
	 * else a new one. Throws when the worktree is being removed. Pass a new one
	 * to `moveTo`, or to `discard` when the move does not happen.
	 */
	lockFor(target: WorkDirectoryEntryData | undefined): WorktreeLock | undefined {
		const root = target?.worktreeRoot;
		if (root === undefined) return undefined;
		return this.heldLock(root) ?? this.acquire(root);
	}

	/** Release a lock `lockFor` returned for a move that did not happen. */
	discard(lock: WorktreeLock | undefined): void {
		this.closeUnheld(lock);
	}

	/**
	 * Keep the worktree at `root` locked while a command or background job of
	 * the session runs there, also after the conversation leaves it. Throws
	 * when the worktree is being removed. Returns the release, which is
	 * idempotent. Nothing to hold for undefined (home).
	 */
	hold(root: string | undefined): () => void {
		if (root === undefined) return () => {};
		const key = resolvePath(root);
		const lock = this.heldLock(root) ?? this.acquire(root);
		const entry = this.holds.get(key);
		if (entry === undefined) this.holds.set(key, { lock, count: 1 });
		else entry.count++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const current = this.holds.get(key);
			// `close` already released it.
			if (current?.lock !== lock) return;
			if (--current.count > 0) return;
			this.holds.delete(key);
			this.closeUnheld(lock);
		};
	}

	/** How many commands and background jobs of the session still hold the worktree at `root`. */
	holders(root: string): number {
		return this.holds.get(resolvePath(root))?.count ?? 0;
	}

	/**
	 * Point the cwd-bound runtime at `target` (home for undefined), holding
	 * `lock` (by default, one taken here) on its worktree. A worktree it leaves
	 * is unlocked once nothing of the session runs there any longer: at once,
	 * or when the last `hold` on it is released.
	 */
	async moveTo(target: WorkDirectoryEntryData | undefined, lock = this.lockFor(target)): Promise<void> {
		this._state = target === undefined || target.worktreeRoot === undefined ? undefined : { ...target };
		const state = this._state;
		const previousLock = this.lock;
		this.lock = lock;
		try {
			this.host.workDirectoryChanged(state);
			this.host.retargetTools(state === undefined ? this.host.homeWorkRoot : state.path);
			await this.retargetGitContext(state);
		} finally {
			if (previousLock !== lock) this.closeUnheld(previousLock);
		}
	}

	/**
	 * Release what the session holds on worktrees: the provider lease at once,
	 * the locks, those of commands and jobs still running included, once a
	 * provider the release disposed stopped its scans, which hold the worktree
	 * as their cwd. The state stays. Idempotent.
	 */
	async close(): Promise<void> {
		const lease = this.lease;
		const locks = new Set([this.lock, ...[...this.holds.values()].map((entry) => entry.lock)]);
		this.lease = undefined;
		this.lock = undefined;
		this.holds.clear();
		try {
			lease?.release();
			await lease?.provider.waitForClosed();
		} finally {
			for (const lock of locks) lock?.lock.close();
		}
	}

	/** The lock the session holds on the worktree at `root`, for its work or a hold. */
	private heldLock(root: string): WorktreeLock | undefined {
		const key = resolvePath(root);
		if (this.lock !== undefined && resolvePath(this.lock.root) === key) return this.lock;
		return this.holds.get(key)?.lock;
	}

	/** A new shared lock on the worktree at `root`; throws when it is being removed. */
	private acquire(root: string): WorktreeLock {
		let lock: FileLock | undefined;
		try {
			lock = tryAcquireWorktreeLock(this.host.agentDir, root, true);
		} catch (error) {
			throw new Error(`Cannot lock the worktree ${root}: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (lock === undefined) throw new Error(`The worktree ${root} is being removed.`);
		return { root, lock };
	}

	/** Close `lock` unless the conversation works there or a hold keeps it. */
	private closeUnheld(lock: WorktreeLock | undefined): void {
		if (lock === undefined || lock === this.lock) return;
		if (this.holds.get(resolvePath(lock.root))?.lock === lock) return;
		lock.lock.close();
	}

	/**
	 * Observe the Git context of the work directory `state` (home for
	 * undefined): lease its provider, move the session's Git context there, and
	 * release the previous lease. Resolves once a provider the release disposed
	 * stopped its scans.
	 */
	private async retargetGitContext(state: WorkDirectoryEntryData | undefined): Promise<void> {
		const previous = this.lease;
		const cwd = state === undefined ? undefined : resolvePath(state.path);
		if (cwd === previous?.cwd && state?.baseRef === previous?.baseRef) return;
		const baseRef = state?.baseRef === undefined ? {} : { baseRef: state.baseRef };
		this.lease =
			cwd === undefined ? undefined : { ...this.host.gitContextProviderFor({ cwd, ...baseRef }), cwd, ...baseRef };
		let replaceError: unknown;
		try {
			this.host.gitContext.replace(this.lease?.provider ?? this.host.homeGitContextProvider);
		} catch (error) {
			replaceError = error;
		}
		previous?.release();
		const provider = this.host.gitContext.provider;
		this.host.gitContextChanged(provider.getSnapshot());
		void provider.refresh();
		if (previous?.provider.isDisposed) await previous.provider.waitForClosed();
		if (replaceError !== undefined) throw replaceError;
	}
}
