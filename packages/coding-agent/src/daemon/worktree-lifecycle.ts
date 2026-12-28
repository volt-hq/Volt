import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import ignore from "ignore";
import type { IrohRemoteAuditLogger } from "../core/remote/iroh/audit.ts";
import type { IrohRemoteWorkspace, IrohRemoteWorkspaceWorktree } from "../core/remote/iroh/state.ts";
import type { IrohRemoteHostStateManager } from "../core/remote/iroh/state-manager.ts";
import type { SessionReference } from "../core/session-manager.ts";
import { SESSION_STORE_DATABASE_FILENAME } from "../core/session-store/types.ts";
import { WorkspaceRoot } from "../core/workspace-fs/index.ts";
import type { NativeFileLock } from "../core/workspace-fs/native-loader.ts";
import { readPrReviewOperationPaths, readPrReviewRepositoryPaths } from "../utils/pr-review-git-paths.ts";
import { runPrReviewGit } from "./pr-review-git.ts";
import { DEFAULT_REGENERABLE_IGNORED } from "./state.ts";
import { isDaemonCreatedWorktree } from "./workspace-sessions.ts";
import { tryAcquireWorktreeLock } from "./worktree-lock.ts";
import type { WorktreeGitRunner } from "./worktree-manager.ts";
import { isGeneratedCheckout, type WorktreeLocation, worktreeKey } from "./worktree-path.ts";

/**
 * Whether the record holds a checkout on disk, the unit of worktree capacity.
 * A checkout deleted out of band no longer counts; prune drops its record.
 */
export function hasRetainedWorktreeCheckout(record: IrohRemoteWorkspaceWorktree): boolean {
	if (!record.checkoutArchive) return existsSync(record.path);
	return (
		record.checkoutArchive.restoring === true ||
		existsSync(record.path) ||
		existsSync(record.checkoutArchive.quarantinePath)
	);
}

/**
 * Classify `git status --porcelain=v1 -z --ignored=matching` output: clean when
 * every entry is ignored content a regenerable pattern covers. A pattern covers
 * a path it matches itself, or a path inside a directory it matches that holds
 * none of `trackedPaths`: a tracked folder named like build output covers
 * nothing. Matching is case-sensitive. Any other entry, a rename's source path
 * included, blocks. `regenerablePaths` are the covered repository-relative
 * paths, directories with a trailing slash.
 */
export function classifyWorktreeStatus(
	statusOutput: string,
	regenerablePatterns: readonly string[],
	trackedPaths: readonly string[],
): { clean: boolean; regenerablePaths: string[] } {
	// Git can collapse an ignored directory into one entry, hiding exceptions
	// below it. Fail closed on negation and on syntax `ignore` interprets
	// differently from Git (notably [!x], escapes and trailing whitespace).
	if (!statusOutput) return { clean: true, regenerablePaths: [] };
	for (const pattern of regenerablePatterns) {
		if (
			pattern.startsWith("!") ||
			pattern.includes("[") ||
			pattern.includes("//") ||
			pattern.includes(" /") ||
			pattern.replace(/^\\[!#]/, "").includes("\\") ||
			/[^\S ]|\0/.test(pattern)
		)
			return { clean: false, regenerablePaths: [] };
	}
	// Git's `?` consumes one byte, not a JavaScript UTF-16 code unit.
	const singleByteWildcard = regenerablePatterns.some((pattern) => pattern.includes("?"));
	// `ignore` judges a path through its ancestors first; the trailing `!*/`
	// re-includes every directory so only the tested path's own match counts.
	// A directory is tested in file form against patterns without their
	// directory-only slash, or `!*/` would re-include it too.
	const files = ignore({ ignoreCase: false }).add([...regenerablePatterns, "!*/"]);
	const directories = ignore({ ignoreCase: false }).add([
		...regenerablePatterns.map((pattern) => pattern.replace(/\/\s*$/, "")),
		"!*/",
	]);
	const matches = (path: string) =>
		path.endsWith("/") ? directories.ignores(path.slice(0, -1)) : files.ignores(path);
	// Compared without case: on a case-insensitive filesystem the folder on disk
	// can differ in case from the index. A false match only refuses.
	let trackedDirectories: Set<string> | undefined;
	const holdsTrackedFiles = (directory: string) => {
		if (!trackedDirectories) {
			trackedDirectories = new Set();
			for (const tracked of trackedPaths)
				for (let end = tracked.indexOf("/"); end !== -1; end = tracked.indexOf("/", end + 1))
					trackedDirectories.add(tracked.slice(0, end + 1).toLowerCase());
		}
		return trackedDirectories.has(directory.toLowerCase());
	};
	const covered = (path: string) => {
		if (path.endsWith("/") && holdsTrackedFiles(path)) return false;
		if (matches(path)) return true;
		for (let end = path.lastIndexOf("/", path.length - 2); end > 0; end = path.lastIndexOf("/", end - 1)) {
			const directory = path.slice(0, end + 1);
			if (holdsTrackedFiles(directory)) return false;
			if (matches(directory)) return true;
		}
		return false;
	};
	const regenerablePaths: string[] = [];
	for (const entry of statusOutput.split("\0")) {
		if (entry.length === 0) continue;
		const path = entry.startsWith("!! ") ? entry.slice(3) : undefined;
		let regenerable = false;
		try {
			// Git reports raw path bytes and the runner decodes them as UTF-8: a
			// replacement character may stand for bytes naming a different file.
			regenerable =
				path !== undefined &&
				!path.includes("\uFFFD") &&
				(!singleByteWildcard || Buffer.byteLength(path) === path.length) &&
				covered(path);
		} catch {
			// A path the matcher cannot judge (absolute, `..`) is never regenerable.
		}
		if (!regenerable || path === undefined) return { clean: false, regenerablePaths: [] };
		regenerablePaths.push(path);
	}
	return { clean: true, regenerablePaths };
}

/** Inspect the entire checkout, not just the ignored output Git happened to report. */
export async function checkRegenerableOutput(
	checkoutPath: string,
	paths: readonly string[],
	options: { remove?: boolean } = {},
): Promise<boolean> {
	let root: WorkspaceRoot | undefined;
	try {
		const original = lstatSync(checkoutPath, { bigint: true });
		if (!original.isDirectory() || realpathSync.native(checkoutPath) !== checkoutPath) return false;
		// Keep inspection and deletion relative to the same directory handle.
		// Even a parent swapped after lstat cannot route removal outside it.
		root = new WorkspaceRoot(checkoutPath);
		const current = lstatSync(checkoutPath, { bigint: true });
		if (current.dev !== original.dev || current.ino !== original.ino || !current.isDirectory()) return false;
		const targets: string[] = [];
		const parents = new Set<string>();
		for (const path of paths) {
			const target = path.replace(/\/$/, "");
			if (target.split("/").some((part) => part.toLowerCase() === ".git")) return false;
			if (posix.basename(target).toLowerCase() === SESSION_STORE_DATABASE_FILENAME) return false;
			// A reported path must not cross a link, even one inside the checkout.
			for (let end = target.indexOf("/"); end !== -1; end = target.indexOf("/", end + 1)) {
				const parent = target.slice(0, end);
				if (parents.has(parent)) continue;
				if ((await root.lstat(parent)).type !== "directory") return false;
				parents.add(parent);
			}
			const { type } = await root.lstat(target);
			if (path.endsWith("/") !== (type === "directory")) return false;
			targets.push(target);
		}
		// Even a status-clean tracked directory can hide independent local history.
		// Only the outer worktree's .git file is expected. Never follow links.
		const directories = ["."];
		const checkout = root;
		while (directories.length) {
			// Bound concurrent native reads without serializing a whole dependency tree.
			const batch = directories.splice(-8);
			const listings = await Promise.all(batch.map((directory) => checkout.readDirectory(directory)));
			for (const [index, entries] of listings.entries()) {
				const directory = batch[index];
				for (const entry of entries) {
					if (directory === "." && entry.name === ".git" && entry.type === "file") continue;
					const name = entry.name.toLowerCase();
					if (name === ".git" || name === SESSION_STORE_DATABASE_FILENAME) return false;
					if (entry.type === "directory") directories.push(posix.join(directory, entry.name));
				}
			}
		}
		// Validate the entire set before stripping anything from recovery.
		if (options.remove) {
			for (const target of targets) await root.remove(target, { recursive: true });
		}
		return true;
	} catch {
		// Unreadable, non-portable or raced paths must keep the checkout.
		return false;
	} finally {
		root?.close();
	}
}

export interface WorktreeLifecycleOptions {
	agentDir: string;
	stateManager: IrohRemoteHostStateManager;
	auditLogger: IrohRemoteAuditLogger;
	checkoutPath(workspace: IrohRemoteWorkspace, id: string): string;
	sourcePath(workspace: IrohRemoteWorkspace, record: IrohRemoteWorkspaceWorktree): Promise<string | undefined>;
	isPreparing(workspaceName: string, id: string): boolean;
	hasActiveSession?: (workspaceName: string, sessionId: string) => boolean;
	hasHostedWorktreeUser?: (record: IrohRemoteWorkspaceWorktree) => boolean;
	reserveSessions?: (workspaceName: string, sessionIds: string[]) => (() => void) | undefined;
	/**
	 * Stored sessions whose working directory is in the checkout, with that
	 * directory's real path and the store that holds them.
	 */
	storedSessions(
		workspace: IrohRemoteWorkspace,
		record: IrohRemoteWorkspaceWorktree,
	): Promise<StoredWorktreeSession[]>;
	/** The named path on the creator's active branch, even when the session is bound elsewhere. */
	creatorWorkDirectory?: (
		ref: NonNullable<IrohRemoteWorkspaceWorktree["createdBySessionRef"]>,
	) => Promise<string | undefined>;
	runGit?: WorktreeGitRunner;
	/** Ignored content that does not keep a checkout from being archived (default {@link DEFAULT_REGENERABLE_IGNORED}). */
	regenerableIgnored?: () => readonly string[];
	now?: () => number;
}

export interface StoredWorktreeSession {
	id: string;
	cwd: string;
	store: "default" | SessionReference;
	/** An association disproved by the session's creation time, not a holder of this checkout. */
	stale: boolean;
}

/** A stale binding in one store doesn't disprove another store's binding with the same id. */
export function worktreeBindings(
	record: IrohRemoteWorkspaceWorktree,
	discovered: StoredWorktreeSession[],
	purpose: "list" | "archive",
) {
	const staleIds = new Set<string>();
	const staleDefaults = new Set<string>();
	const staleCustom = new Set<string>();
	for (const { id, store, stale } of discovered) {
		if (!stale) continue;
		staleIds.add(id);
		if (store === "default") staleDefaults.add(id);
		else staleCustom.add(`${store.storeId}\0${id}`);
	}
	const defaults = new Set(record.defaultSessionIds?.filter((id) => !staleDefaults.has(id)));
	const customSessionRefs = record.customSessionRefs?.filter(
		(ref) => !staleCustom.has(`${ref.storeId}\0${ref.sessionId}`),
	);
	const qualified = new Set([...defaults, ...(customSessionRefs ?? []).map((ref) => ref.sessionId)]);
	const ids = new Set(record.sessionIds.filter((id) => !staleIds.has(id) || qualified.has(id)));
	// Only archival adopts unbound default-store sessions. Listing never adds a binding.
	if (purpose === "archive") {
		for (const { id, store, stale } of discovered) {
			if (stale) continue;
			if (store === "default" && !ids.has(id)) defaults.add(id);
			ids.add(id);
		}
	}
	return {
		sessionIds: [...ids],
		...(record.defaultSessionIds || defaults.size ? { defaultSessionIds: [...defaults] } : {}),
		...(customSessionRefs ? { customSessionRefs } : {}),
	};
}

/** Restoration rejected before any checkout mutation was attempted. */
export class WorktreeRestorePreflightError extends Error {}

export type WorktreeArchiveResult = { removed: true } | { removed: false; reason: string };
export type RetentionEligibility = (record: IrohRemoteWorkspaceWorktree) => boolean;

/** A checkout is expendable; its binding, branch and exact commit are not. */
export class WorktreeLifecycle {
	private readonly options: WorktreeLifecycleOptions;
	private readonly runGit: WorktreeGitRunner;
	private readonly now: () => number;
	/** The last skipped cleanup of each exact checkout since the daemon started. */
	private readonly skippedCleanups = new Map<string, string>();

	constructor(options: WorktreeLifecycleOptions) {
		this.options = options;
		this.runGit = options.runGit ?? runPrReviewGit;
		this.now = options.now ?? Date.now;
	}

	private async git(args: string[], cwd: string): Promise<string> {
		const result = await this.runGit(args, cwd);
		if (!result.ok) throw new Error("git_failed");
		return result.stdout;
	}

	/**
	 * The record's checkout path when the daemon manages it: today's layout, or
	 * an older per-workspace folder name (for example after the source moved);
	 * undefined when the daemon does not own that path.
	 */
	private ownedCheckoutPath(workspace: IrohRemoteWorkspace, record: IrohRemoteWorkspaceWorktree): string | undefined {
		const expected = this.options.checkoutPath(workspace, record.id);
		if (record.path === expected || isGeneratedCheckout(record.path, expected)) return record.path;
		const folder = dirname(record.path);
		const name = basename(record.path);
		return (name === record.id || isGeneratedCheckout(name, record.id)) &&
			dirname(folder) === dirname(dirname(expected)) &&
			basename(folder) !== "recovery"
			? record.path
			: undefined;
	}

	private quarantinePath(workspace: IrohRemoteWorkspace, record: IrohRemoteWorkspaceWorktree): string {
		const owned = this.ownedCheckoutPath(workspace, record);
		const path = record.checkoutArchive?.quarantinePath;
		if (
			!owned ||
			!path ||
			dirname(path) !== dirname(owned) ||
			!basename(path).startsWith(`.${record.id}.reclaim-`) ||
			!/^[0-9a-f-]{36}$/.test(basename(path).slice(`.${record.id}.reclaim-`.length))
		)
			throw new Error("ownership_changed");
		return path;
	}

	private async identity(workspace: IrohRemoteWorkspace, record: IrohRemoteWorkspaceWorktree, path = record.path) {
		const owned = this.ownedCheckoutPath(workspace, record);
		if (
			!owned ||
			(path !== owned && path !== this.quarantinePath(workspace, record)) ||
			(await realpath(path)) !== path
		)
			throw new Error("ownership_changed");
		if (!(await lstat(path)).isDirectory() || !(await lstat(join(path, ".git"))).isFile())
			throw new Error("ownership_changed");
		const source = await this.options.sourcePath(workspace, record);
		if (!source) throw new Error("source_unavailable");
		const sourcePaths = await readPrReviewRepositoryPaths((args) => this.git(args, source));
		const paths = await readPrReviewRepositoryPaths((args) => this.git(args, path));
		const commonDirectory = await realpath(sourcePaths.commonDirectory);
		if ((await realpath(paths.root)) !== path || (await realpath(paths.commonDirectory)) !== commonDirectory)
			throw new Error("ownership_changed");
		const head = (await this.git(["rev-parse", "--verify", "HEAD"], path)).trim();
		if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) throw new Error("ownership_changed");
		const branch = (await this.git(["symbolic-ref", "HEAD"], path)).trim();
		if (branch !== `refs/heads/${record.branch}`) throw new Error("ownership_changed");
		const listed = await this.git(["worktree", "list", "--porcelain", "-z"], source);
		const entries = listed.split("\0\0").filter((entry) => {
			const field = entry.split("\0")[0];
			return field.startsWith("worktree ") && resolve(field.slice("worktree ".length)) === path;
		});
		if (entries.length !== 1 || !entries[0].split("\0").includes(`branch ${branch}`))
			throw new Error("ownership_changed");
		if (entries[0].split("\0").some((field) => field === "locked" || field.startsWith("locked ")))
			throw new Error("locked");
		const operationPaths = await readPrReviewOperationPaths((args) => this.git(args, path));
		if (operationPaths.some((operationPath) => existsSync(operationPath))) throw new Error("operation_in_progress");
		return { source, commonDirectory, head };
	}

	/** Throws unless only regenerable ignored content would be lost; returns the tracked paths. */
	private async clean(path: string, unknownCreator = false): Promise<string[]> {
		// Explicit flags defeat status.showUntrackedFiles and ignored-file hiding;
		// only ignored content matching a regenerable pattern may remain.
		const status = await this.git(
			["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=all"],
			path,
		);
		const flags = await this.git(["ls-files", "-v", "-z"], path);
		const tracked = flags
			.split("\0")
			.filter((entry) => entry.length > 0)
			.map((entry) => entry.slice(2));
		const regenerable = this.options.regenerableIgnored?.() ?? DEFAULT_REGENERABLE_IGNORED;
		const classification = classifyWorktreeStatus(status, regenerable, tracked);
		if (!classification.clean) throw new Error("dirty");
		// Conservatively retain sparse/assume-unchanged files and all submodules.
		if (flags.split("\0").some((entry) => entry && !entry.startsWith("H "))) throw new Error("index_flags");
		const index = await this.git(["ls-files", "--stage", "-z"], path);
		if (index.split("\0").some((entry) => entry.startsWith("160000 "))) throw new Error("submodule");
		if (!(await checkRegenerableOutput(path, classification.regenerablePaths))) throw new Error("dirty");
		if (unknownCreator) {
			// An ID alone cannot locate the creator's cwd. Git must restore every directory
			// and link, including ignored ones. --directory also reports empty directories.
			const others = await this.git(["ls-files", "--others", "--directory", "-z"], path);
			const output = new Set(classification.regenerablePaths);
			for (const entry of others.split("\0")) {
				if (!entry) continue;
				if (entry.endsWith("/") || !output.has(entry) || !(await lstat(join(path, entry))).isFile())
					throw new Error("session_directory");
			}
		}
		return tracked;
	}

	/** A timer that is no longer eligible makes no attempt and produces no cleanup result. */
	async archive(
		workspaceName: string,
		id: string,
		eligible?: RetentionEligibility,
	): Promise<WorktreeArchiveResult | undefined> {
		let inspected: IrohRemoteWorkspaceWorktree | undefined;
		let release: (() => void) | undefined;
		let removalLock: NativeFileLock | undefined;
		let preserved = false;
		try {
			const state = this.options.stateManager;
			const attempted = await state.runWorkspaceWorktreeLifecycle(workspaceName, async (current) => {
				const record = current.worktrees.find((entry) => entry.id === id);
				if (eligible && (!record || !eligible(record))) return { result: false };
				inspected = record;
				if (!record) throw new Error("worktree_not_found");
				if (record.checkoutArchive)
					throw new Error(hasRetainedWorktreeCheckout(record) ? "recovery_required" : "already_archived");
				if (!isDaemonCreatedWorktree(record)) throw new Error("not_disposable");
				if (this.options.isPreparing(workspaceName, id)) throw new Error("busy");
				const discovered = await this.options.storedSessions(current.workspace, record);
				const bindings = worktreeBindings(record, discovered, "archive");
				const { sessionIds } = bindings;
				// The conversation that created the checkout from elsewhere counts as one of its sessions,
				// but is no binding: its cwd lives elsewhere, so the archived record does not bind it.
				const holders =
					record.createdBySessionId === undefined || sessionIds.includes(record.createdBySessionId)
						? sessionIds
						: [...sessionIds, record.createdBySessionId];
				// An unbound custom-store resume releases its shared lock before the daemon hears
				// its final close. Its placement still protects it from the previous deadline.
				if (
					holders.some((sessionId) => this.options.hasActiveSession?.(workspaceName, sessionId)) ||
					(eligible && this.options.hasHostedWorktreeUser?.(record))
				)
					throw new Error("busy");
				// An unbound checkout can still be awaiting its first agent attach, and a reused one its review.
				if (
					holders.length === 0 ||
					record.prReviewLaunches?.some((launch) => launch.sessionGeneration === undefined)
				)
					throw new Error("pending_launch");
				release = this.options.reserveSessions?.(workspaceName, holders);
				if (!release) throw new Error("busy");
				if (
					current.allWorktrees.some(
						(entry) =>
							(entry.workspaceName !== workspaceName || entry.id !== id) &&
							(resolve(entry.path) === resolve(record.path) ||
								resolve(entry.path).startsWith(`${resolve(record.path)}${sep}`) ||
								resolve(record.path).startsWith(`${resolve(entry.path)}${sep}`)),
					)
				)
					throw new Error("ownership_changed");
				removalLock = tryAcquireWorktreeLock(this.options.agentDir, record.path, false);
				if (!removalLock) throw new Error("busy");
				const identity = await this.identity(current.workspace, record);
				const ref = record.createdBySessionRef;
				const unknownCreator = record.createdBySessionId !== undefined && ref === undefined;
				const tracked = await this.clean(record.path, unknownCreator);
				// Restore recreates only directories that hold tracked files. Keep a checkout
				// rather than lose an existing directory a session works in.
				const directories = new Set(discovered.filter((session) => !session.stale).map((session) => session.cwd));
				if (ref) {
					if (ref.sessionId !== record.createdBySessionId || !this.options.creatorWorkDirectory)
						throw new Error("session_directory");
					const cwd = await this.options.creatorWorkDirectory(ref);
					if (cwd && existsSync(cwd)) {
						// Resume needs the link it entered as well as its target. A Windows
						// case-only spelling is the same path; check its on-disk casing once.
						const target = await realpath(cwd);
						directories.add(target);
						if (relative(cwd, target) !== "") directories.add(cwd);
					}
				}
				for (const cwd of directories) {
					const directory = relative(record.path, cwd).split(sep).join("/");
					if (
						!directory ||
						directory === ".." ||
						directory.startsWith("../") ||
						isAbsolute(directory) ||
						!existsSync(cwd)
					)
						continue;
					if (tracked.some((path) => path.startsWith(`${directory}/`))) continue;
					// Git also recreates tracked directory symlinks. Check each hop so
					// a tracked link through an ignored link does not hide a lost path.
					const link = tracked.find((path) => path === directory || directory.startsWith(`${path}/`));
					if (!link) throw new Error("session_directory");
					const path = join(record.path, link);
					directories.add(resolve(dirname(path), await readlink(path), directory.slice(link.length + 1)));
				}
				// A newer release can supersede this timer while Git inspection is in flight.
				if (eligible && !eligible(record)) return { result: false };
				// Merge state does not matter: the branch and this ref keep the exact commit,
				// and resume restores the checkout at it.
				await this.git(
					[
						"update-ref",
						`refs/volt/archives/${createHash("sha256").update(record.path).digest("hex")}/${identity.head}`,
						identity.head,
					],
					identity.source,
				);
				const quarantinePath = join(dirname(record.path), `.${record.id}.reclaim-${randomUUID()}`);
				const archived = {
					...record,
					...bindings,
					checkoutArchive: {
						head: identity.head,
						commonDirectory: identity.commonDirectory,
						archivedAt: this.now(),
						quarantinePath,
					},
				};
				if (eligible && !eligible(record)) return { result: false };
				return {
					result: true,
					worktree: archived,
					afterPersistWhileLocked: async () => {
						// Detach the advertised path BEFORE the final inspection. Writes through
						// that old path cannot introduce ignored data into the deletion target.
						try {
							await this.git(["worktree", "move", record.path, quarantinePath], identity.source);
							const final = await this.identity(current.workspace, archived, quarantinePath);
							if (
								final.head !== identity.head ||
								final.commonDirectory !== identity.commonDirectory ||
								final.source !== identity.source
							)
								throw new Error("ownership_changed");
							await this.clean(quarantinePath, unknownCreator);
							await this.git(["worktree", "remove", quarantinePath], identity.source);
						} catch {
							// Keep the intent even if Git lost its exit status or a raced edit
							// prevents deletion. Resume moves this exact checkout back, never resets it.
						} finally {
							preserved = existsSync(record.path) || existsSync(quarantinePath);
						}
					},
				};
			});
			if (!attempted) return undefined;
			if (preserved) {
				await this.audit(workspaceName, id, inspected, "recovery_required");
				return { removed: false, reason: "recovery_required" };
			}
			await this.audit(workspaceName, id, inspected);
			return { removed: true };
		} catch (error) {
			if (eligible && inspected && !eligible(inspected)) return undefined;
			const allowed = new Set([
				"worktree_not_found",
				"already_archived",
				"recovery_required",
				"not_disposable",
				"busy",
				"pending_launch",
				"ownership_changed",
				"source_unavailable",
				"locked",
				"operation_in_progress",
				"dirty",
				"index_flags",
				"submodule",
				"session_directory",
				"git_failed",
			]);
			const reason = error instanceof Error && allowed.has(error.message) ? error.message : "inspection_failed";
			await this.audit(workspaceName, id, inspected, reason);
			return { removed: false, reason };
		} finally {
			try {
				release?.();
			} finally {
				removalLock?.close();
			}
		}
	}

	/** Called only under the lifecycle lock. Never overwrite an unexpected checkout or move a branch. */
	async restore(
		workspace: IrohRemoteWorkspace,
		record: IrohRemoteWorkspaceWorktree,
	): Promise<IrohRemoteWorkspaceWorktree> {
		const archive = record.checkoutArchive;
		if (!archive) return record;
		let source: string;
		let quarantinePath: string;
		try {
			const owned = this.ownedCheckoutPath(workspace, record);
			if (!owned) throw new Error("Archived worktree ownership changed; inspect the checkout before resuming.");
			quarantinePath = this.quarantinePath(workspace, record);
			const selectedSource = await this.options.sourcePath(workspace, record);
			if (!selectedSource || (await realpath(dirname(owned))) !== dirname(owned))
				throw new Error("Archived worktree ownership changed; inspect the checkout before resuming.");
			source = selectedSource;
			const paths = await readPrReviewRepositoryPaths((args) => this.git(args, source));
			if ((await realpath(paths.commonDirectory)) !== archive.commonDirectory)
				throw new Error("Archived worktree repository changed; inspect the checkout before resuming.");
			const head = (
				await this.git(["rev-parse", "--verify", `refs/heads/${record.branch}^{commit}`], source)
			).trim();
			if (head !== archive.head)
				throw new Error("Archived worktree branch changed; restore its recorded commit before resuming.");
			if (!existsSync(record.path) && !existsSync(quarantinePath)) {
				// Reject occupied branches before attempting add so a nonexistent checkout
				// does not retain a durable restoration reservation after Git refuses it.
				const listed = await this.git(["worktree", "list", "--porcelain", "-z"], source);
				if (listed.split("\0").includes(`branch refs/heads/${record.branch}`))
					throw new Error("Archived worktree branch is checked out elsewhere; release it before resuming.");
			}
		} catch (error) {
			throw new WorktreeRestorePreflightError(
				error instanceof Error ? error.message : "Restoration preflight failed.",
				{
					cause: error,
				},
			);
		}
		if (existsSync(quarantinePath)) {
			if (existsSync(record.path))
				throw new Error("Archived worktree path is occupied; recover the preserved checkout before resuming.");
			const identity = await this.identity(workspace, record, quarantinePath);
			if (identity.head !== archive.head) throw new Error("Preserved checkout changed; inspect it before resuming.");
			await this.git(["worktree", "move", quarantinePath, record.path], source);
		} else if (!existsSync(record.path)) {
			if (!archive.restoring) throw new Error("Checkout restoration requires durable preparation.");
			await this.git(["worktree", "add", "--no-checkout", record.path, record.branch], source);
		}
		const identity = await this.identity(workspace, record);
		if (identity.head !== archive.head)
			throw new Error("Archived worktree checkout changed; inspect it before resuming.");
		if (archive.restoring) {
			// --no-checkout creates no index. Initialize it only once, then fill missing
			// tracked files WITHOUT --force. A crash at any point is retryable; existing
			// user files and staged edits are never replaced by reset --hard.
			if (await this.git(["ls-files", "--others", "-z"], record.path))
				throw new Error("Restoring checkout contains user files; inspect it before resuming.");
			const indexPath = (
				await this.git(["rev-parse", "--path-format=absolute", "--git-path", "index"], record.path)
			).trim();
			if (!existsSync(indexPath)) await this.git(["read-tree", "HEAD"], record.path);
			if (await this.git(["diff", "--cached", "--raw", "--no-ext-diff", "--no-textconv", "HEAD", "--"], record.path))
				throw new Error("Restoring checkout index changed; inspect it before resuming.");
			await this.runGit(["update-index", "--refresh"], record.path);
			if (await this.git(["diff-files", "--name-only", "--diff-filter=ACMRTUXB", "-z", "--"], record.path))
				throw new Error("Restoring checkout contains edits; inspect it before resuming.");
			// Existing tracked files yield a nonzero exit; the final clean check is authoritative.
			await this.runGit(["checkout-index", "--all"], record.path);
			await this.clean(record.path);
		}
		const { checkoutArchive: _archive, ...restored } = record;
		return restored;
	}

	/**
	 * Why cleanup last skipped the record's checkout; undefined once the checkout
	 * is gone, and for a skip of an earlier worktree with the same id.
	 */
	cleanupSkipReason(record: IrohRemoteWorkspaceWorktree): string | undefined {
		const reason = this.skippedCleanups.get(worktreeKey(record));
		return reason !== undefined && hasRetainedWorktreeCheckout(record) ? reason : undefined;
	}

	clearCleanupSkip(record: WorktreeLocation): void {
		this.skippedCleanups.delete(worktreeKey(record));
	}

	private async audit(
		workspace: string,
		worktreeId: string,
		inspected: WorktreeLocation | undefined,
		reason?: string,
	): Promise<void> {
		// Before the log write, so that a skip in the log is already in the list.
		const success = reason === undefined;
		if (inspected) {
			if (success || reason === "already_archived") this.clearCleanupSkip(inspected);
			else this.skippedCleanups.set(worktreeKey(inspected), reason);
		}
		await this.options.auditLogger
			.log({
				type: success ? "worktree_retention_removed" : "worktree_retention_skipped",
				workspace,
				success,
				details: { worktreeId, ...(reason ? { reason } : {}) },
			})
			.catch(() => undefined);
	}
}
