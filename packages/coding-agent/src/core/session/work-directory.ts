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
}

/**
 * The worktree the conversation works in, and what the session holds while it
 * does: the shared lock that keeps the daemon from removing it, and the lease
 * on its Git context provider. Every path that ends the session's hold on a
 * worktree goes through `moveTo` or `close`, so none can leave either behind.
 */
export class SessionWorkDirectory {
	private readonly host: SessionWorkDirectoryHost;
	private _state: WorkDirectoryEntryData | undefined;
	private lock: WorktreeLock | undefined;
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
		const held = this.lock;
		if (held !== undefined && resolvePath(held.root) === resolvePath(root)) return held;
		let lock: FileLock | undefined;
		try {
			lock = tryAcquireWorktreeLock(this.host.agentDir, root, true);
		} catch (error) {
			throw new Error(`Cannot lock the worktree ${root}: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (lock === undefined) throw new Error(`The worktree ${root} is being removed.`);
		return { root, lock };
	}

	/** Release a lock `lockFor` returned for a move that did not happen. */
	discard(lock: WorktreeLock | undefined): void {
		if (lock !== undefined && lock !== this.lock) lock.lock.close();
	}

	/**
	 * Point the cwd-bound runtime at `target` (home for undefined), holding
	 * `lock` (by default, one taken here) on its worktree. A worktree it leaves
	 * is unlocked once nothing of the session runs there any longer.
	 */
	async moveTo(target: WorkDirectoryEntryData | undefined, lock = this.lockFor(target)): Promise<void> {
		this._state = target === undefined || target.worktreeRoot === undefined ? undefined : { ...target };
		const state = this._state;
		const previousLock = this.lock;
		this.lock = lock;
		try {
			this.host.retargetTools(state === undefined ? this.host.homeWorkRoot : state.path);
			await this.retargetGitContext(state);
		} finally {
			if (previousLock !== undefined && previousLock !== lock) previousLock.lock.close();
		}
	}

	/**
	 * Release what the session holds on its worktree: the provider lease at
	 * once, the lock once a provider the release disposed stopped its scans,
	 * which hold the worktree as their cwd. The state stays. Idempotent.
	 */
	async close(): Promise<void> {
		const lease = this.lease;
		const lock = this.lock;
		this.lease = undefined;
		this.lock = undefined;
		try {
			lease?.release();
			await lease?.provider.waitForClosed();
		} finally {
			lock?.lock.close();
		}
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
