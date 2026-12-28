import { createHash, randomBytes, randomInt } from "node:crypto";
import { type BigIntStats, existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { discoverGitWorktree, hasRelinquishedGitDirectory } from "../core/git-repository.ts";
import type { PrReviewLaunch } from "../core/pr-review-placement.ts";
import type { IrohRemoteAuditLogger } from "../core/remote/iroh/audit.ts";
import { IROH_REMOTE_WORKTREE_ID_PATTERN } from "../core/remote/iroh/protocol.ts";
import type { IrohRemoteWorkspace, IrohRemoteWorkspaceWorktree } from "../core/remote/iroh/state.ts";
import {
	type IrohRemoteHostStateManager,
	isIrohRemoteWorktreeParentWorkspaceNotFoundError,
	isIrohRemoteWorktreePersistenceError,
} from "../core/remote/iroh/state-manager.ts";
import {
	getDefaultSessionDirPath,
	listSessionLocations,
	SessionManager,
	type SessionReference,
} from "../core/session-manager.ts";
import { SESSION_STORE_DATABASE_FILENAME, SQLiteSessionStoreClient } from "../core/session-store/index.ts";
import { foldWorkDirectory } from "../core/work-directory.ts";
import { WorkspaceRoot } from "../core/workspace-fs/index.ts";
import type { NativeFileLock } from "../core/workspace-fs/native-loader.ts";
import { spawnProcess, waitForChildProcess } from "../utils/child-process.ts";
import { writeDurableAtomicFile } from "../utils/durable-atomic-write.ts";
import { ensurePrivateDirectorySync } from "../utils/private-files.ts";
import { sleep } from "../utils/sleep.ts";
import type { ControlRequest, ControlWorktreeStatus } from "./control-protocol.ts";
import { type ControlConnection, retainControlConnectionResource } from "./control-server.ts";
import { runPrReviewGit } from "./pr-review-git.ts";
import { resolveWorktreeCleanupPolicy } from "./state.ts";
import { resolveWorkspaceDirectory, type WorkspaceDirectoryResolution } from "./workspace-directory.ts";
import {
	findStoredSessionLocation,
	isDaemonCreatedWorktree,
	predatesCheckout,
	type SessionPlacement,
	sameStoredSession,
	WorkspacePlacementIndex,
} from "./workspace-sessions.ts";
import {
	checkRegenerableOutput,
	classifyWorktreeStatus,
	hasRetainedWorktreeCheckout,
	type RetentionEligibility,
	type StoredWorktreeSession,
	type WorktreeArchiveResult,
	WorktreeLifecycle,
	WorktreeRestorePreflightError,
	worktreeBindings,
} from "./worktree-lifecycle.ts";
import { tryAcquireWorktreeLock } from "./worktree-lock.ts";
import {
	CHECKOUT_NONCE,
	getWorktreesRoot,
	getWorktreesRootSpellings,
	type WorktreeLocation,
	worktreeKey,
	worktreePathSpellings,
	worktreesRootForPath,
} from "./worktree-path.ts";

export { getWorktreesRoot, getWorktreesRootSpellings, isPathUnderWorktreesRoot } from "./worktree-path.ts";

export const WORKTREE_ID_PATTERN = IROH_REMOTE_WORKTREE_ID_PATTERN;
const MAX_RECOVERY_CHECKOUTS = 32;
const RECOVERY_PURGE_MARKER = ".volt-safe-to-purge.json";

/**
 * Name the per-workspace worktrees directory `<basename>-<hash>`: the
 * workspace folder name for readability, plus a hash of its full path so
 * workspaces sharing a folder name never share a directory. Keyed by path, not
 * workspace name, so renaming the workspace keeps its checkouts in place. The
 * name is capped to stay clear of Windows MAX_PATH limits.
 */
function getWorkspaceWorktreesSegment(workspacePath: string): string {
	const resolvedPath = resolve(workspacePath);
	const name = Array.from(basename(resolvedPath)).slice(0, 48).join("") || "workspace";
	const digest = createHash("sha256").update(resolvedPath).digest("hex").slice(0, 8);
	return `${name}-${digest}`;
}

/** Per-workspace directory holding that workspace's worktree checkouts. */
export function getWorkspaceWorktreesDir(agentDir: string, workspacePath: string): string {
	return join(getWorktreesRoot(agentDir), getWorkspaceWorktreesSegment(workspacePath));
}

/**
 * The only producer of checkout paths. New records get a host nonce; the unsuffixed
 * path is the base against which lifecycle checks existing recorded layouts.
 */
export function getWorktreeCheckoutPath(
	agentDir: string,
	workspacePath: string,
	worktreeId: string,
	nonce?: string,
): string {
	if (!WORKTREE_ID_PATTERN.test(worktreeId)) {
		throw new Error(`invalid worktree id: ${worktreeId}`);
	}
	if (nonce !== undefined && !CHECKOUT_NONCE.test(nonce)) throw new Error("invalid checkout nonce");
	const name = nonce === undefined ? worktreeId : `${worktreeId}@${nonce}`;
	const root = resolve(getWorktreesRoot(agentDir));
	const checkoutPath = resolve(join(getWorkspaceWorktreesDir(agentDir, workspacePath), name));
	const rootPrefix = `${root}${sep}`;
	const contained =
		process.platform === "win32"
			? checkoutPath.toLowerCase().startsWith(rootPrefix.toLowerCase())
			: checkoutPath.startsWith(rootPrefix);
	if (!contained) {
		throw new Error("worktree checkout path escapes the worktrees root");
	}
	return checkoutPath;
}

/**
 * Convert a path relative to a daemon-managed worktree checkout back into the
 * registered-workspace-relative path used on the remote protocol. Nested repo
 * worktrees store sourceRootRelativePath (e.g. `Volt`), so a worktree cwd of
 * `packages/coding-agent` displays as `Volt/packages/coding-agent`.
 */
export function getRegisteredWorkingDirectoryForWorktree(
	worktree: Pick<IrohRemoteWorkspaceWorktree, "sourceRootRelativePath">,
	worktreeRelativePath?: string,
): string | undefined {
	if (worktree.sourceRootRelativePath === undefined) {
		return worktreeRelativePath;
	}
	return worktreeRelativePath === undefined
		? worktree.sourceRootRelativePath
		: posix.join(worktree.sourceRootRelativePath, worktreeRelativePath);
}

/**
 * The project of a conversation in `directory`, inside the workspace or its
 * checkout `worktree`: where it loads its project resources from (settings,
 * extensions, skills, prompts, MCP servers, and context files), and the path
 * its project trust is decided for. A checkout takes its trust from the
 * repository in the workspace it was created from. One that has held a pull
 * request review holds content its author controls, so its conversations
 * load their project from that repository too, at the same relative path
 * (#1034, #1041). `directory` is spelled as `worktree.path` is.
 */
export function getConversationProject(
	workspace: Pick<IrohRemoteWorkspace, "path">,
	worktree: Pick<IrohRemoteWorkspaceWorktree, "path" | "sourceRootRelativePath" | "prReviewLaunches"> | undefined,
	directory: string,
): { projectCwd: string; trustPath: string } {
	if (worktree === undefined) return { projectCwd: directory, trustPath: workspace.path };
	const repository =
		worktree.sourceRootRelativePath === undefined
			? workspace.path
			: join(workspace.path, ...worktree.sourceRootRelativePath.split("/"));
	if (worktree.prReviewLaunches === undefined || worktree.prReviewLaunches.length === 0) {
		return { projectCwd: directory, trustPath: repository };
	}
	const inside = getContainedRelativePath(worktree.path, directory);
	return {
		projectCwd: typeof inside === "string" ? join(repository, ...inside.split("/")) : repository,
		trustPath: repository,
	};
}

/** win32-aware "path is inside root" prefix check on resolved paths. */
function isPathContained(root: string, path: string): boolean {
	const resolvedRoot = resolve(root);
	const resolvedPath = resolve(path);
	const rootPrefix = `${resolvedRoot}${sep}`;
	if (process.platform === "win32") {
		const lowerPath = resolvedPath.toLowerCase();
		return lowerPath === resolvedRoot.toLowerCase() || lowerPath.startsWith(rootPrefix.toLowerCase());
	}
	return resolvedPath === resolvedRoot || resolvedPath.startsWith(rootPrefix);
}

/**
 * Resolve the PARENT checkout of a daemon-managed worktree from the checkout's
 * `.git` gitdir pointer (`gitdir: <parent>/.git/worktrees/<id>`), without a
 * daemon round-trip or a git subprocess. Returns undefined when the path is
 * not under the worktrees root or the pointer cannot be parsed. The pointer
 * names the repository's main checkout, which need not be the workspace: it
 * decides no trust and no project (`resolveConversationProject` does, from
 * the daemon's records).
 */
export function resolveWorktreeParentCheckout(agentDir: string, path: string): string | undefined {
	const root = worktreesRootForPath(getWorktreesRootSpellings(agentDir), path);
	if (!root) return undefined;
	const relativeSegments = relative(root, path).split(sep);
	if (relativeSegments.length < 2) {
		return undefined;
	}
	// Layout: <root>/<workspace-segment>/<checkout>/...
	const checkoutPath = join(root, relativeSegments[0] ?? "", relativeSegments[1] ?? "");
	let gitFileContents: string;
	try {
		gitFileContents = readFileSync(join(checkoutPath, ".git"), "utf8");
	} catch {
		return undefined;
	}
	const match = gitFileContents.match(/^gitdir:\s*(.+)\s*$/m);
	if (!match?.[1]) {
		return undefined;
	}
	const gitDir = match[1].trim();
	if (!isAbsolute(gitDir)) {
		return undefined;
	}
	// gitDir is <parent>/.git/worktrees/<name>; the parent checkout is three levels up.
	const worktreesDir = dirname(resolve(gitDir));
	const dotGitDir = dirname(worktreesDir);
	if (worktreesDir.split(sep).pop() !== "worktrees" || dotGitDir.split(sep).pop() !== ".git") {
		return undefined;
	}
	return dirname(dotGitDir);
}

export type WorktreeError =
	| "not_a_git_repository"
	| "worktree_exists"
	| "worktree_branch_conflict"
	| "worktree_not_found"
	| "worktree_dirty"
	| "worktree_busy"
	| "worktree_limit_reached"
	| "worktree_source_unregistered"
	| "invalid_worktree_id"
	| "invalid_working_directory"
	| "nested_git_repository_unsupported"
	| "git_failed";

export class WorktreeCapacityError extends Error {
	readonly code = "worktree_limit_reached";

	constructor() {
		super(
			"Worktree capacity exhausted. Finish active sessions or inspect protected checkouts with volt remote worktree list before resuming.",
		);
	}
}

export type WorktreeGitRunner = (
	args: string[],
	cwd: string,
	options?: { signal?: AbortSignal },
) => Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }>;

/** How `resolveSessionWorktree` finds a session's worktree. */
export interface SessionWorktreeLookupOptions {
	/** A cwd the worktree must contain. */
	readonly expectedCwd?: string;
	/**
	 * Where the session runs for the workspace, from its summary, even with
	 * a binding; "missing" when last can reuse a binding or new must check for
	 * a conflict after a confirmed miss, null for an invalid placement. Read the default store when omitted.
	 */
	readonly placement?: SessionPlacement | "missing" | null;
}

export interface WorktreeManagerOptions {
	agentDir: string;
	stateManager: IrohRemoteHostStateManager;
	auditLogger: IrohRemoteAuditLogger;
	/** Injectable for tests; defaults to a spawnProcess/waitForChildProcess wrapper. */
	runGit?: WorktreeGitRunner;
	/** Host-only randomness, injectable for path-sensitive Git fixtures. */
	checkoutNonce?: () => string;
	/** Max worktrees per workspace (default 16). */
	maxWorktreesPerWorkspace?: number;
	/** Whether a conversation worker hosts the session (wired to the daemon's worker registry). */
	hasActiveRuntimeForSession?: (workspaceName: string, sessionId: string) => boolean;
	/** Timed cleanup waits for the last hosted conversation, including those without a binding. */
	hasHostedWorktreeUser?: (record: IrohRemoteWorkspaceWorktree) => boolean;
	/** Keep the sessions from opening while their worktree is removed; undefined when one is in use. */
	reserveSessionsForRemoval?: (workspaceName: string, sessionIds: string[]) => (() => void) | undefined;
	/** Durable-write seam (VoltdStateStore.flush); records must survive a crash the moment they exist. */
	flushState?: () => Promise<void>;
	/**
	 * Gitignore-style patterns for ignored content that does not keep a checkout
	 * from being archived or removed; read on each use so settings apply live.
	 * Defaults to the default cleanup policy's patterns.
	 */
	getRegenerableIgnoredPatterns?: () => readonly string[];
	now?: () => number;
}

export interface WorktreeStatus extends IrohRemoteWorkspaceWorktree {
	/** Checkout directory exists and `git worktree list` still knows it. */
	available: boolean;
	/** `git status --porcelain` non-empty, i.e. has uncommitted work (best-effort; undefined when unavailable). */
	dirty?: boolean;
	/** Branch commits vs the base ref (`git rev-list --left-right --count`); undefined when unavailable. */
	aheadBehind?: { ahead: number; behind: number };
	/** Why automatic cleanup last skipped the checkout since the daemon started; never stored. */
	cleanupSkipped?: string;
}

export type WorktreeResult<T> = ({ ok: true } & T) | { ok: false; error: WorktreeError; detail?: string };

export interface WorktreeRuntimePreparation {
	publish<T>(publish: () => T): Promise<T>;
	release(): Promise<void>;
}

interface WorktreeSourceResolution {
	/** Selected directory under the registered workspace, preserving the remote relative path. */
	workspaceDirectory: WorkspaceDirectoryResolution;
	/** Source checkout used as `git worktree add` cwd, not repository identity. Host-local; never sent on the wire. */
	sourceRootPath: string;
	/** Registered-workspace-relative git repository root. Undefined means the registered workspace root. */
	sourceRootRelativePath?: string;
	/** Selected cwd relative to the git repository root. Undefined means the repo root. */
	workingDirectoryRelativePath?: string;
}

const DEFAULT_MAX_WORKTREES_PER_WORKSPACE = 16;

const SLUG_ADJECTIVES = ["amber", "brisk", "calm", "dusky", "eager", "fresh", "keen", "lucid", "quiet", "swift"];
const SLUG_NOUNS = ["basin", "cedar", "delta", "ember", "grove", "harbor", "mesa", "ridge", "summit", "vale"];

function generateWorktreeIdSlug(): string {
	const adjective = SLUG_ADJECTIVES[randomInt(SLUG_ADJECTIVES.length)];
	const noun = SLUG_NOUNS[randomInt(SLUG_NOUNS.length)];
	return `${adjective}-${noun}-${String(randomInt(100)).padStart(2, "0")}`;
}

/** Default runner: no shell, argv only, captured stdio. */
export function createDefaultWorktreeGitRunner(): WorktreeGitRunner {
	return async (args, cwd, options = {}) => {
		try {
			const child = spawnProcess("git", args, {
				cwd,
				stdio: ["ignore", "pipe", "pipe"],
				...(options.signal === undefined ? {} : { signal: options.signal }),
			});
			let stdout = "";
			let stderr = "";
			child.stdout?.setEncoding("utf8");
			child.stderr?.setEncoding("utf8");
			child.stdout?.on("data", (chunk: string) => {
				stdout += chunk;
			});
			child.stderr?.on("data", (chunk: string) => {
				stderr += chunk;
			});
			const code = await waitForChildProcess(child);
			return { ok: code === 0, code, stdout, stderr };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const detail = message.includes("ENOENT") ? "git not found on daemon PATH; see docs/daemon.md" : message;
			return { ok: false, code: null, stdout: "", stderr: detail };
		}
	};
}

/**
 * Basic `git check-ref-format`-equivalent syntax gate for branch/baseRef
 * values. Rejects option injection (leading '-') and git-invalid ref
 * sequences; values are always passed as separate argv entries.
 */
export function isValidGitRefSyntax(ref: string): boolean {
	if (ref.length === 0 || ref.length > 255 || ref.startsWith("-")) {
		return false;
	}
	if (/[\s~^:?*[\\\x00-\x1f\x7f]/.test(ref)) {
		return false;
	}
	if (ref.includes("..") || ref.includes("@{") || ref.includes("//")) {
		return false;
	}
	if (ref.startsWith("/") || ref.endsWith("/") || ref.endsWith(".") || ref.endsWith(".lock")) {
		return false;
	}
	return true;
}

/** Only a miss in the original store confirms deletion. */
async function worktreeSessionSummary(ref: SessionReference) {
	if (!existsSync(join(ref.sessionDirectory, SESSION_STORE_DATABASE_FILENAME))) throw new Error("session_directory");
	// A shared lease can still point to the old database after replacement at this path.
	const client = await SQLiteSessionStoreClient.open(ref.sessionDirectory);
	try {
		if (client.info.storeId !== ref.storeId) throw new Error("session_directory");
		const summary = await client.findSessionSummaryById(ref.sessionId);
		if (summary && summary.sessionGeneration !== ref.sessionGeneration) throw new Error("session_directory");
		return summary;
	} finally {
		await client.close();
	}
}

/** The active branch of the exact log validated by worktreeSessionSummary. */
async function recordedWorkDirectory(ref: SessionReference) {
	const session = await SessionManager.openReadOnly(ref);
	try {
		return foldWorkDirectory(session.getBranch());
	} finally {
		await session.closePersistence();
	}
}

async function isWorktreeCreator(
	record: IrohRemoteWorkspaceWorktree,
	ref: SessionReference,
	cwd: string,
): Promise<boolean> {
	const creator = record.createdBySessionRef;
	if (record.createdBySessionId !== ref.sessionId || creator === null) return false;
	if (creator !== undefined) return sameStoredSession(creator, ref);
	// An older record names no store. An ID match alone cannot distinguish a namesake.
	const move = await recordedWorkDirectory(ref);
	return (
		move?.managed === true &&
		move.worktreeRoot !== undefined &&
		isSamePath(move.worktreeRoot, record.path) &&
		(move.worktreeId === undefined || move.worktreeId === record.id) &&
		isSamePath(move.path, cwd)
	);
}

export class WorktreeManager {
	private readonly agentDir: string;
	private readonly stateManager: IrohRemoteHostStateManager;
	private readonly auditLogger: IrohRemoteAuditLogger;
	private readonly runGit: WorktreeGitRunner;
	private readonly checkoutNonce: () => string;
	private readonly maxWorktreesPerWorkspace: number;
	private readonly hasActiveRuntimeForSession: ((workspaceName: string, sessionId: string) => boolean) | undefined;
	private readonly reserveSessionsForRemoval:
		| ((workspaceName: string, sessionIds: string[]) => (() => void) | undefined)
		| undefined;
	private readonly flushState: (() => Promise<void>) | undefined;
	private readonly getRegenerableIgnoredPatterns: () => readonly string[];
	private readonly now: () => number;
	private readonly runtimePreparations = new Map<string, symbol>();
	private readonly localRuntimeReservations = new Map<string, number>();
	private readonly reviewSourceReservations = new Map<string, Set<symbol>>();
	private readonly lifecycle: WorktreeLifecycle;
	private readonly retirementListeners = new Set<(record: WorktreeLocation) => void>();

	constructor(options: WorktreeManagerOptions) {
		this.agentDir = options.agentDir;
		this.stateManager = options.stateManager;
		this.auditLogger = options.auditLogger;
		this.runGit = options.runGit ?? createDefaultWorktreeGitRunner();
		this.checkoutNonce = options.checkoutNonce ?? (() => randomBytes(8).toString("hex"));
		this.maxWorktreesPerWorkspace = options.maxWorktreesPerWorkspace ?? DEFAULT_MAX_WORKTREES_PER_WORKSPACE;
		this.hasActiveRuntimeForSession = options.hasActiveRuntimeForSession;
		this.reserveSessionsForRemoval = options.reserveSessionsForRemoval;
		this.flushState = options.flushState;
		this.getRegenerableIgnoredPatterns =
			options.getRegenerableIgnoredPatterns ?? (() => resolveWorktreeCleanupPolicy({}).regenerableIgnored);
		this.now = options.now ?? Date.now;
		this.lifecycle = new WorktreeLifecycle({
			agentDir: this.agentDir,
			stateManager: this.stateManager,
			auditLogger: this.auditLogger,
			checkoutPath: (workspace, id) => getWorktreeCheckoutPath(this.agentDir, workspace.path, id),
			sourcePath: (workspace, record) => this.resolveRecordSourceRootPath(workspace, record),
			isPreparing: (workspaceName, id) =>
				this.isRuntimePreparing(workspaceName, id) ||
				this.localRuntimeReservations.has(`${workspaceName}\0${id}`) ||
				this.reviewSourceReservations.has(`${workspaceName}\0${id}`),
			hasActiveSession: this.hasActiveRuntimeForSession,
			hasHostedWorktreeUser: options.hasHostedWorktreeUser,
			reserveSessions: this.reserveSessionsForRemoval,
			storedSessions: (_workspace, record) => this.storedSessions(record, "archive"),
			creatorWorkDirectory: async (ref) => {
				if (!(await worktreeSessionSummary(ref))) return undefined;
				const recorded = await recordedWorkDirectory(ref);
				return recorded?.worktreeRoot ? recorded.path : undefined;
			},
			regenerableIgnored: this.getRegenerableIgnoredPatterns,
			now: this.now,
		});
	}

	/** Reclaim one checkout, then retry admission under the lifecycle lock. */
	async create(
		workspace: IrohRemoteWorkspace,
		options: Parameters<WorktreeManager["createExclusive"]>[1] = {},
	): Promise<WorktreeResult<{ worktree: IrohRemoteWorkspaceWorktree }>> {
		for (let attempt = 0; ; attempt++) {
			const result = await this.createExclusive(workspace, options);
			if (result.ok || result.error !== "worktree_limit_reached" || attempt >= this.maxWorktreesPerWorkspace)
				return result;
			options.signal?.throwIfAborted();
			options.assertCurrent?.();
			if (!(await this.reclaimCapacity(workspace.name))) return result;
		}
	}

	private async reclaimCapacity(workspaceName: string, excludedId?: string): Promise<boolean> {
		const records = await this.stateManager.listWorktrees(workspaceName);
		for (const record of records.sort((a, b) => (a.inactiveAt ?? a.createdAt) - (b.inactiveAt ?? b.createdAt))) {
			if (record.id === excludedId || !hasRetainedWorktreeCheckout(record)) continue;
			if ((await this.lifecycle.archive(workspaceName, record.id))?.removed) return true;
		}
		return false;
	}

	async archiveDisposable(
		workspaceName: string,
		id: string,
		eligible?: RetentionEligibility,
	): Promise<WorktreeArchiveResult | undefined> {
		return this.lifecycle.archive(workspaceName, id, eligible);
	}

	async markWorktreeInactive(
		expected: WorktreeLocation,
		inactiveAt = this.now(),
		current = () => true,
	): Promise<boolean> {
		return this.stateManager.runWorkspaceWorktreeLifecycle(expected.workspaceName, async ({ worktrees }) => {
			const record = worktrees.find((entry) => entry.id === expected.id);
			if (!current() || record?.path !== expected.path || record.checkoutArchive) return { result: false };
			return { result: true, worktree: { ...record, inactiveAt } };
		});
	}

	/** Durable removal or relocation retires a location. Archiving and restoring keep the same record. */
	onWorktreeRetired(listener: (record: WorktreeLocation) => void): () => void {
		this.retirementListeners.add(listener);
		return () => this.retirementListeners.delete(listener);
	}

	private retireWorktree(record: WorktreeLocation): void {
		this.lifecycle.clearCleanupSkip(record);
		for (const listener of this.retirementListeners) listener(record);
	}

	private async restoreForResume(
		expected: IrohRemoteWorkspaceWorktree,
		preparation?: { sessionId?: string } & ({ token: symbol } | { publishLocalPin: () => void }),
	): Promise<IrohRemoteWorkspaceWorktree | undefined> {
		const { workspaceName, id } = expected;
		for (let attempt = 0; ; attempt++) {
			const result = await this.stateManager.runWorkspaceWorktreeLifecycle<
				| { capacity: true }
				| {
						capacity: false;
						retry?: boolean;
						record?: IrohRemoteWorkspaceWorktree;
						error?: WorktreeRestorePreflightError;
				  }
			>(workspaceName, async (current) => {
				const record = current.worktrees.find((entry) => entry.id === id);
				if (!record || record.path !== expected.path) return { result: { capacity: false } };
				const key = `${workspaceName}\0${id}`;
				if (
					preparation &&
					(this.runtimePreparations.has(key) ||
						record.prReviewLaunches?.some(
							(launch) => launch.sessionGeneration === undefined && launch.sessionId !== preparation.sessionId,
						))
				)
					throw new Error(`Worktree ${id} is unavailable for runtime preparation`);
				if (
					record.checkoutArchive &&
					!hasRetainedWorktreeCheckout(record) &&
					current.worktrees.filter(hasRetainedWorktreeCheckout).length >= this.maxWorktreesPerWorkspace
				)
					return { result: { capacity: true } };
				if (record.checkoutArchive && !hasRetainedWorktreeCheckout(record)) {
					return {
						result: { capacity: false, retry: true },
						worktree: { ...record, checkoutArchive: { ...record.checkoutArchive, restoring: true } },
					};
				}
				let restored: IrohRemoteWorkspaceWorktree;
				try {
					restored = await this.lifecycle.restore(current.workspace, record);
				} catch (error) {
					if (
						error instanceof WorktreeRestorePreflightError &&
						record.checkoutArchive?.restoring &&
						!existsSync(record.path) &&
						!existsSync(record.checkoutArchive.quarantinePath)
					) {
						// Persist the released reservation before surfacing the failure. Never clear
						// recovery intent once checkout mutation has begun or preserved data exists.
						const { restoring: _restoring, ...checkoutArchive } = record.checkoutArchive;
						return { result: { capacity: false, error }, worktree: { ...record, checkoutArchive } };
					}
					throw error;
				}
				if (preparation && !existsSync(restored.path))
					throw new Error(`Worktree ${id} is unavailable for runtime preparation`);
				return {
					result: { capacity: false, record: restored },
					worktree: restored,
					afterPersistWhileLocked: async () => {
						if (preparation) {
							if ("token" in preparation) this.runtimePreparations.set(key, preparation.token);
							else preparation.publishLocalPin();
						}
					},
				};
			});
			if (!result.capacity) {
				if (result.error) throw result.error;
				if (result.retry) continue;
				return result.record;
			}
			if (attempt >= this.maxWorktreesPerWorkspace || !(await this.reclaimCapacity(workspaceName, id)))
				throw new WorktreeCapacityError();
		}
	}

	/**
	 * Move a checkout aside under recovery/. A full recovery folder first drops
	 * its oldest checkouts that removal found clean; one that preserves data
	 * never makes room.
	 */
	private async quarantineCheckout(
		record: IrohRemoteWorkspaceWorktree,
		records: readonly IrohRemoteWorkspaceWorktree[],
		authorized?: (record: IrohRemoteWorkspaceWorktree) => boolean,
	): Promise<string | undefined> {
		const { path: checkoutPath, id: worktreeId } = record;
		const recoveryRoot = join(getWorktreesRoot(this.agentDir), "recovery");
		ensurePrivateDirectorySync(recoveryRoot);
		if (realpathSync.native(recoveryRoot) !== recoveryRoot) throw new Error("Invalid worktree recovery directory");
		// A checkout already under recovery/ only gets a new name there, so it needs no room.
		const excess = isSamePath(dirname(checkoutPath), recoveryRoot)
			? 0
			: (await this.listRecoveryCheckouts()).length - MAX_RECOVERY_CHECKOUTS + 1;
		if (excess > 0) {
			const purgeable = await this.purgeableRecoveryCheckouts(records);
			if (purgeable.length < excess) {
				throw new Error(
					`worktree recovery quota of ${MAX_RECOVERY_CHECKOUTS} checkouts is full of checkouts that preserve data; inspect them under worktrees/recovery`,
				);
			}
			for (const recoveryPath of purgeable.slice(0, excess)) {
				if (authorized?.(record) === false) return undefined;
				await rm(recoveryPath, { recursive: true, force: true });
			}
		}
		for (let attempt = 0; attempt < 10; attempt += 1) {
			const recoveryPath = join(
				recoveryRoot,
				`${worktreeId}-${this.now()}-${randomInt(0x1000000).toString(16).padStart(6, "0")}`,
			);
			if (existsSync(recoveryPath)) continue;
			if (authorized?.(record) === false) return undefined;
			await rename(checkoutPath, recoveryPath);
			return recoveryPath;
		}
		throw new Error("could not allocate a unique worktree recovery path");
	}

	private async markRecoverySafeToPurge(recoveryPath: string, workspaceName: string): Promise<void> {
		await writeDurableAtomicFile(join(recoveryPath, RECOVERY_PURGE_MARKER), `${JSON.stringify({ workspaceName })}\n`);
	}

	async listRecoveryCheckouts(): Promise<string[]> {
		const recoveryRoot = join(getWorktreesRoot(this.agentDir), "recovery");
		if (!existsSync(recoveryRoot) || realpathSync.native(recoveryRoot) !== recoveryRoot) return [];
		return (await readdir(recoveryRoot, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory())
			.map((entry) => join(recoveryRoot, entry.name))
			.sort();
	}

	/** Recovery checkouts that removal found clean and no record owns, of `workspaceName` when given, oldest first. */
	private async purgeableRecoveryCheckouts(
		records: readonly IrohRemoteWorkspaceWorktree[],
		workspaceName?: string,
	): Promise<string[]> {
		const ownedPaths = new Set(records.map((record) => resolve(record.path)));
		const purgeable: Array<{ path: string; markedAt: number }> = [];
		for (const recoveryPath of await this.listRecoveryCheckouts()) {
			if (ownedPaths.has(resolve(recoveryPath))) continue;
			const markerPath = join(recoveryPath, RECOVERY_PURGE_MARKER);
			try {
				const marker = JSON.parse(readFileSync(markerPath, "utf8")) as { workspaceName?: unknown };
				if (typeof marker.workspaceName !== "string") continue;
				if (workspaceName !== undefined && marker.workspaceName !== workspaceName) continue;
				purgeable.push({ path: recoveryPath, markedAt: (await stat(markerPath)).mtimeMs });
			} catch {
				// Unmarked: the checkout preserves data.
			}
		}
		return purgeable.sort((left, right) => left.markedAt - right.markedAt).map((entry) => entry.path);
	}

	/** git worktree add; persists the record durably after git succeeds. */
	private async createExclusive(
		workspace: IrohRemoteWorkspace,
		options: {
			id?: string;
			branch?: string;
			baseRef?: string;
			workingDirectory?: string;
			signal?: AbortSignal;
			prReviewLaunch?: (checkoutPath: string) => PrReviewLaunch;
			assertCurrent?: () => void;
			/** Check out `branch` when it already exists locally, instead of failing; `baseRef` then only records the base. */
			reuseBranch?: boolean;
			/** The conversation creating the worktree for itself, recorded as its creator. */
			createdBySessionId?: string;
			createdBySessionRef?: SessionReference | null;
		} = {},
	): Promise<WorktreeResult<{ worktree: IrohRemoteWorkspaceWorktree }>> {
		const runGit = options.prReviewLaunch ? runPrReviewGit : this.runGit;
		const id = options.id ?? generateWorktreeIdSlug();
		if (!WORKTREE_ID_PATTERN.test(id)) {
			return { ok: false, error: "invalid_worktree_id" };
		}
		const branch = options.branch ?? `volt/${id}`;
		const baseRef = options.baseRef ?? "HEAD";
		if (!isValidGitRefSyntax(branch)) {
			return { ok: false, error: "git_failed", detail: "invalid branch ref syntax" };
		}
		if (!isValidGitRefSyntax(baseRef)) {
			return { ok: false, error: "git_failed", detail: "invalid baseRef ref syntax" };
		}

		try {
			const result = await this.stateManager.runWorkspaceWorktreeLifecycle<
				WorktreeResult<{ worktree: IrohRemoteWorkspaceWorktree }>
			>(workspace.name, async ({ workspace: registeredWorkspace, worktrees: existing }) => {
				if (existing.filter(hasRetainedWorktreeCheckout).length >= this.maxWorktreesPerWorkspace) {
					return { result: { ok: false, error: "worktree_limit_reached" } };
				}
				const checkoutPath = getWorktreeCheckoutPath(
					this.agentDir,
					registeredWorkspace.path,
					id,
					this.checkoutNonce(),
				);
				if (existing.some((entry) => entry.id === id) || existsSync(checkoutPath)) {
					return { result: { ok: false, error: "worktree_exists" } };
				}
				const source = await this.resolveCreateSource(
					registeredWorkspace,
					options.workingDirectory,
					options.signal,
					runGit,
				);
				if (!source.ok) return { result: source };
				const repoCheck = await runGit(["rev-parse", "--git-common-dir"], source.source.sourceRootPath, {
					signal: options.signal,
				});
				if (!repoCheck.ok) {
					return {
						result: this.mapGitFailure(repoCheck.stderr, registeredWorkspace, checkoutPath, [
							source.source.sourceRootPath,
						]),
					};
				}
				const recordedBaseRef =
					options.baseRef ?? (await this.resolveDefaultBaseRef(source.source.sourceRootPath, options.signal));
				await mkdir(getWorkspaceWorktreesDir(this.agentDir, registeredWorkspace.path), {
					recursive: true,
					mode: 0o700,
				});
				options.signal?.throwIfAborted();
				options.assertCurrent?.();
				const launch = options.prReviewLaunch?.(checkoutPath);
				if (launch && launch.placement.cwd !== checkoutPath) throw new Error("PR checkout placement changed");
				const reuse =
					options.reuseBranch === true &&
					!options.prReviewLaunch &&
					(
						await runGit(
							["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
							source.source.sourceRootPath,
							{
								signal: options.signal,
							},
						)
					).ok;
				const added = await runGit(
					reuse
						? ["worktree", "add", checkoutPath, branch]
						: [
								"worktree",
								"add",
								...(options.prReviewLaunch ? ["--no-checkout"] : []),
								checkoutPath,
								"-b",
								branch,
								baseRef,
							],
					source.source.sourceRootPath,
					{ signal: options.signal },
				);
				if (!added.ok) {
					return {
						result: this.mapGitFailure(added.stderr, registeredWorkspace, checkoutPath, [
							source.source.sourceRootPath,
						]),
					};
				}
				if (options.prReviewLaunch) {
					// Conditional includes can enable filters only on the new branch/gitdir.
					// Probe and populate in that context, never during worktree add.
					options.signal?.throwIfAborted();
					options.assertCurrent?.();
					const populated = await runGit(["reset", "--hard", "HEAD"], checkoutPath, { signal: options.signal });
					if (!populated.ok) {
						// Preserve partial files, but do not publish a prepared checkout or launch.
						return {
							result: this.mapGitFailure(populated.stderr, registeredWorkspace, checkoutPath, [
								source.source.sourceRootPath,
							]),
						};
					}
				}
				const worktree: IrohRemoteWorkspaceWorktree = {
					id,
					workspaceName: registeredWorkspace.name,
					path: checkoutPath,
					...(source.source.sourceRootRelativePath === undefined
						? {}
						: { sourceRootRelativePath: source.source.sourceRootRelativePath }),
					branch,
					...(recordedBaseRef === undefined ? {} : { baseRef: recordedBaseRef }),
					createdAt: this.now(),
					disposable: true,
					sessionIds: [],
					...(options.createdBySessionId === undefined ? {} : { createdBySessionId: options.createdBySessionId }),
					...(options.createdBySessionRef === undefined
						? {}
						: { createdBySessionRef: options.createdBySessionRef }),
					...(launch ? { prReviewLaunches: [structuredClone(launch)] } : {}),
				};
				return { result: { ok: true, worktree }, worktree };
			});
			if (result.ok) await this.flushState?.();
			return result;
		} catch (error) {
			if (isIrohRemoteWorktreeParentWorkspaceNotFoundError(error)) {
				return { ok: false, error: "worktree_source_unregistered" };
			}
			if (isIrohRemoteWorktreePersistenceError(error)) {
				return { ok: false, error: "git_failed", detail: "worktree state could not be persisted" };
			}
			throw error;
		}
	}

	/** Adopt an existing git worktree checkout into daemon state; local control socket only. */
	async adopt(
		workspace: IrohRemoteWorkspace,
		options: { path: string; id?: string; baseRef?: string },
	): Promise<WorktreeResult<{ worktree: IrohRemoteWorkspaceWorktree }>> {
		const requestedPath = resolve(options.path);
		if (options.id !== undefined && !WORKTREE_ID_PATTERN.test(options.id)) {
			return { ok: false, error: "invalid_worktree_id" };
		}
		if (options.baseRef !== undefined && !isValidGitRefSyntax(options.baseRef)) {
			return { ok: false, error: "git_failed", detail: "invalid baseRef ref syntax" };
		}
		if (!existsSync(requestedPath)) {
			return { ok: false, error: "worktree_not_found", detail: "checkout path does not exist" };
		}

		try {
			const result = await this.stateManager.runWorkspaceWorktreeLifecycle<
				WorktreeResult<{ worktree: IrohRemoteWorkspaceWorktree }>
			>(workspace.name, async ({ workspace: registeredWorkspace, worktrees: existing }) => {
				if (existing.filter(hasRetainedWorktreeCheckout).length >= this.maxWorktreesPerWorkspace) {
					return { result: { ok: false, error: "worktree_limit_reached" } };
				}

				const topLevel = await this.runGit(["rev-parse", "--show-toplevel"], requestedPath);
				if (!topLevel.ok) {
					return {
						result: this.mapGitFailure(topLevel.stderr, registeredWorkspace, requestedPath, [requestedPath]),
					};
				}
				const targetRootPath = await realpathOrResolve(topLevel.stdout.trim());
				if (existing.some((entry) => entry.id === options.id || isSamePath(entry.path, targetRootPath))) {
					return { result: { ok: false, error: "worktree_exists" } };
				}
				const id =
					options.id ?? deriveAdoptedWorktreeId(targetRootPath, new Set(existing.map((entry) => entry.id)));
				if (!WORKTREE_ID_PATTERN.test(id)) {
					return { result: { ok: false, error: "invalid_worktree_id" } };
				}

				const gitList = await this.runGit(["worktree", "list", "--porcelain"], targetRootPath);
				if (!gitList.ok) {
					return {
						result: this.mapGitFailure(gitList.stderr, registeredWorkspace, targetRootPath, [
							requestedPath,
							targetRootPath,
						]),
					};
				}
				const entries = parseWorktreeListEntries(gitList.stdout, "\n");
				const targetEntry = await findWorktreeListEntryByPath(entries, targetRootPath);
				if (targetEntry === undefined) {
					return {
						result: {
							ok: false,
							error: "worktree_not_found",
							detail: "checkout is not listed by git worktree",
						},
					};
				}
				const workspaceRootPath = await realpathOrResolve(registeredWorkspace.path);
				const sourceRootPath = await findAdoptSourceRootPath(entries, workspaceRootPath, targetRootPath);
				if (sourceRootPath === undefined) {
					return {
						result: {
							ok: false,
							error: "worktree_source_unregistered",
							detail: "worktree source checkout is not inside the registered workspace",
						},
					};
				}
				const sourceRootRelativePath = await findWorkspaceRelativePathForRealpath(
					workspaceRootPath,
					undefined,
					sourceRootPath,
				);
				if (sourceRootRelativePath === null) {
					return {
						result: {
							ok: false,
							error: "worktree_source_unregistered",
							detail: "worktree source checkout is not inside the registered workspace",
						},
					};
				}
				const branch = targetEntry.branch ?? targetEntry.detached ?? "HEAD";
				if (!isValidGitRefSyntax(branch)) {
					return {
						result: { ok: false, error: "git_failed", detail: "invalid worktree branch ref syntax" },
					};
				}
				const baseRef = options.baseRef ?? (await this.resolveDefaultBaseRef(sourceRootPath));

				const worktree: IrohRemoteWorkspaceWorktree = {
					id,
					workspaceName: registeredWorkspace.name,
					path: targetRootPath,
					...(sourceRootRelativePath === undefined ? {} : { sourceRootRelativePath }),
					branch,
					...(baseRef === undefined ? {} : { baseRef }),
					createdAt: this.now(),
					sessionIds: [],
				};
				return { result: { ok: true, worktree }, worktree };
			});
			if (result.ok) {
				try {
					await this.flushState?.();
				} catch {
					return {
						ok: false,
						error: "git_failed",
						detail: "worktree state could not be flushed; the existing checkout and daemon record were preserved",
					};
				}
			}
			return result;
		} catch (error) {
			if (isIrohRemoteWorktreeParentWorkspaceNotFoundError(error)) {
				return { ok: false, error: "worktree_source_unregistered" };
			}
			if (isIrohRemoteWorktreePersistenceError(error)) {
				return {
					ok: false,
					error: "git_failed",
					detail: "worktree state could not be persisted; the existing checkout was left unchanged",
				};
			}
			throw error;
		}
	}

	async validateWorkingDirectory(
		workspace: IrohRemoteWorkspace,
		workingDirectory?: string,
	): Promise<WorktreeResult<{ directory: WorkspaceDirectoryResolution }>> {
		const resolved = await resolveWorkspaceDirectory(workspace.path, workingDirectory);
		if (!resolved.ok) {
			return { ok: false, error: "invalid_working_directory", detail: resolved.error };
		}
		return { ok: true, directory: resolved.value };
	}

	async resolveWorktreeWorkingDirectory(
		workspace: IrohRemoteWorkspace,
		worktree: IrohRemoteWorkspaceWorktree,
		workingDirectory?: string,
	): Promise<WorktreeResult<{ directory: WorkspaceDirectoryResolution }>> {
		if (workingDirectory === undefined) {
			const rootDirectory = await resolveWorkspaceDirectory(worktree.path);
			return rootDirectory.ok
				? { ok: true, directory: rootDirectory.value }
				: { ok: false, error: "invalid_working_directory", detail: rootDirectory.error };
		}
		const parentDirectory = await this.validateWorkingDirectory(workspace, workingDirectory);
		if (!parentDirectory.ok) {
			return parentDirectory;
		}
		const sourceRootPath = await this.resolveRecordSourceRootPath(workspace, worktree);
		if (sourceRootPath === undefined || !isPathContained(sourceRootPath, parentDirectory.directory.absolutePath)) {
			return {
				ok: false,
				error: "invalid_working_directory",
				detail: "workingDirectory is outside the worktree source repository",
			};
		}
		const worktreeRelativePath = getContainedRelativePath(sourceRootPath, parentDirectory.directory.absolutePath);
		if (worktreeRelativePath === null) {
			return {
				ok: false,
				error: "invalid_working_directory",
				detail: "workingDirectory is outside the worktree source repository",
			};
		}
		const worktreeDirectory = await resolveWorkspaceDirectory(worktree.path, worktreeRelativePath);
		return worktreeDirectory.ok
			? { ok: true, directory: worktreeDirectory.value }
			: { ok: false, error: "invalid_working_directory", detail: worktreeDirectory.error };
	}

	private async resolveCreateSource(
		workspace: IrohRemoteWorkspace,
		workingDirectory?: string,
		signal?: AbortSignal,
		runGit: WorktreeGitRunner = this.runGit,
	): Promise<WorktreeResult<{ source: WorktreeSourceResolution }>> {
		const workspaceDirectory = await this.validateWorkingDirectory(workspace, workingDirectory);
		if (!workspaceDirectory.ok) {
			return workspaceDirectory;
		}
		const topLevel = await runGit(
			["-C", workspaceDirectory.directory.absolutePath, "rev-parse", "--show-toplevel"],
			workspace.path,
			{ signal },
		);
		if (!topLevel.ok) {
			const detail = sanitizeGitDetail(topLevel.stderr, [
				workspace.path,
				workspaceDirectory.directory.absolutePath,
				getWorktreesRoot(this.agentDir),
			]);
			return {
				ok: false,
				error: topLevel.stderr.toLowerCase().includes("not a git repository")
					? "not_a_git_repository"
					: "git_failed",
				...(detail.length === 0 ? {} : { detail }),
			};
		}
		const workspaceRootPath = await realpathOrResolve(workspace.path);
		const sourceRootPath = await realpathOrResolve(topLevel.stdout.trim());
		if (!isPathContained(workspaceRootPath, sourceRootPath)) {
			return {
				ok: false,
				error: "invalid_working_directory",
				detail: "git repository is outside the registered workspace",
			};
		}
		const sourceRootRelativePath = await findWorkspaceRelativePathForRealpath(
			workspaceRootPath,
			workspaceDirectory.directory.relativePath,
			sourceRootPath,
		);
		if (sourceRootRelativePath === null) {
			return {
				ok: false,
				error: "invalid_working_directory",
				detail: "git repository is outside the registered workspace",
			};
		}
		const workingDirectoryRelativePath = getContainedRelativePath(
			sourceRootPath,
			workspaceDirectory.directory.absolutePath,
		);
		if (workingDirectoryRelativePath === null) {
			return {
				ok: false,
				error: "invalid_working_directory",
				detail: "workingDirectory is outside the source repository",
			};
		}
		return {
			ok: true,
			source: {
				workspaceDirectory: workspaceDirectory.directory,
				sourceRootPath,
				...(sourceRootRelativePath === undefined ? {} : { sourceRootRelativePath }),
				...(workingDirectoryRelativePath === undefined ? {} : { workingDirectoryRelativePath }),
			},
		};
	}

	/**
	 * The repository a conversation in `cwd` works in, as its source checkout
	 * in `workspace`: the source of the managed worktree holding `cwd`, else
	 * the Git repository holding it. A nested repository inside a managed
	 * checkout is unsupported, never attributed to the enclosing repository.
	 * `workingDirectory` (workspace-relative, the workspace root when undefined)
	 * creates worktrees of that repository.
	 */
	async resolveConversationRepository(
		workspace: IrohRemoteWorkspace,
		cwd: string,
	): Promise<WorktreeResult<{ sourceRootPath: string; workingDirectory?: string }>> {
		const cwdReal = await realpathOrResolve(cwd);
		let record: IrohRemoteWorkspaceWorktree | undefined;
		let matchedPathLength = -1;
		for (const worktree of await this.stateManager.listWorktrees(workspace.name)) {
			const checkoutPath = await realpathOrResolve(worktree.path);
			if (isPathContained(checkoutPath, cwdReal) && checkoutPath.length > matchedPathLength) {
				record = worktree;
				matchedPathLength = checkoutPath.length;
			}
		}
		if (record !== undefined) {
			const repository = discoverGitWorktree(cwdReal);
			if (repository === null) return { ok: false, error: "not_a_git_repository" };
			if (!isSamePath(repository.worktreeRoot, await realpathOrResolve(record.path))) {
				return {
					ok: false,
					error: "nested_git_repository_unsupported",
					detail: "nested repositories inside managed worktree checkouts are not supported",
				};
			}
			const sourceRootPath = await this.resolveRecordSourceRootPath(workspace, record);
			if (sourceRootPath === undefined) return { ok: false, error: "worktree_source_unregistered" };
			return {
				ok: true,
				sourceRootPath,
				...(record.sourceRootRelativePath === undefined ? {} : { workingDirectory: record.sourceRootRelativePath }),
			};
		}
		const workingDirectory = getContainedRelativePath(await realpathOrResolve(workspace.path), cwdReal);
		if (workingDirectory === null) {
			return {
				ok: false,
				error: "invalid_working_directory",
				detail: "the conversation's directory is outside the workspace",
			};
		}
		const source = await this.resolveCreateSource(workspace, workingDirectory);
		if (!source.ok) return source;
		return {
			ok: true,
			sourceRootPath: source.source.sourceRootPath,
			...(source.source.sourceRootRelativePath === undefined
				? {}
				: { workingDirectory: source.source.sourceRootRelativePath }),
		};
	}

	/** Whether the worktree shares a canonical Git common directory with the source checkout, within `workspace`. */
	async isRepositoryWorktree(
		workspace: IrohRemoteWorkspace,
		worktreeId: string,
		sourceRootPath: string,
	): Promise<boolean> {
		const record = await this.findWorktree(workspace.name, worktreeId);
		const recordSourceRootPath =
			record === undefined ? undefined : await this.resolveRecordSourceRootPath(workspace, record);
		if (recordSourceRootPath === undefined) return false;
		const commonGitDir = await this.resolveRepositoryCommonGitDir(sourceRootPath);
		const recordCommonGitDir = await this.resolveRepositoryCommonGitDir(recordSourceRootPath);
		return (
			commonGitDir !== undefined && recordCommonGitDir !== undefined && isSamePath(recordCommonGitDir, commonGitDir)
		);
	}

	/** Listing omits proven stale bindings. Archival must also account for every directory before removal. */
	private async storedSessions(record: IrohRemoteWorkspaceWorktree, purpose: "list" | "archive") {
		const sessionDir = getDefaultSessionDirPath(this.agentDir);
		const sessions: StoredWorktreeSession[] = [];
		const located = new Set(record.defaultSessionIds);
		if (existsSync(join(sessionDir, SESSION_STORE_DATABASE_FILENAME))) {
			const locations = listSessionLocations(sessionDir, [record.path], { includeMessageFreeDurable: true });
			for (const session of await (purpose === "list" ? locations.catch(() => []) : locations)) {
				const stale = predatesCheckout(record, session.created);
				// A stale default conversation says nothing about an unknown store with the same id.
				if (!stale) located.add(session.id);
				sessions.push({ id: session.id, cwd: session.cwdKey, store: "default", stale });
			}
		}
		const roots = record.customSessionRefs?.length ? worktreePathSpellings(this.agentDir, record.path) : [];
		for (const ref of record.customSessionRefs ?? []) {
			const read = worktreeSessionSummary(ref);
			const summary = await (purpose === "list" ? read.catch(() => undefined) : read);
			// A confirmed deletion accounts for the binding but leaves no cwd to protect.
			located.add(ref.sessionId);
			if (summary) {
				const stale =
					roots.some((root) => isPathContained(root, summary.cwdKey)) &&
					predatesCheckout(record, new Date(summary.createdAt));
				sessions.push({ id: summary.id, cwd: summary.cwdKey, store: ref, stale });
			}
		}
		if (purpose === "archive" && record.sessionIds.some((id) => !located.has(id)))
			throw new Error("session_directory");
		return sessions;
	}

	/** The worktrees of `workspace`; `sourceRootPath` scopes by repository, shared across all its source checkouts. */
	async list(workspace: IrohRemoteWorkspace, options: { sourceRootPath?: string } = {}): Promise<WorktreeStatus[]> {
		const commonGitDir =
			options.sourceRootPath === undefined
				? undefined
				: await this.resolveRepositoryCommonGitDir(options.sourceRootPath);
		if (options.sourceRootPath !== undefined && commonGitDir === undefined) return [];
		const records = await this.stateManager.listWorktrees(workspace.name);
		const gitListBySourceRoot = new Map<string, Set<string> | undefined>();
		const statuses: WorktreeStatus[] = [];
		for (const record of records) {
			const sourceRootPath = await this.resolveRecordSourceRootPath(workspace, record);
			if (commonGitDir !== undefined) {
				const recordCommonGitDir =
					sourceRootPath === undefined ? undefined : await this.resolveRepositoryCommonGitDir(sourceRootPath);
				if (recordCommonGitDir === undefined || !isSamePath(recordCommonGitDir, commonGitDir)) continue;
			}
			const knownCheckouts =
				sourceRootPath === undefined
					? undefined
					: await this.getKnownWorktreeCheckouts(sourceRootPath, gitListBySourceRoot);
			const onDisk = existsSync(record.path);
			const available =
				onDisk &&
				sourceRootPath !== undefined &&
				(knownCheckouts === undefined || knownCheckouts.has(resolve(record.path)));
			let dirty: boolean | undefined;
			let aheadBehind: { ahead: number; behind: number } | undefined;
			if (available) {
				// --no-optional-locks is a git-level option and must precede the subcommand.
				const status = await this.runGit(
					["-C", record.path, "--no-optional-locks", "status", "--porcelain"],
					sourceRootPath,
				);
				dirty = status.ok ? status.stdout.trim().length > 0 : undefined;
				aheadBehind = await this.computeAheadBehind(sourceRootPath, record);
			}
			const cleanupSkipped = this.lifecycle.cleanupSkipReason(record);
			const bindings =
				record.sessionIds.length && isDaemonCreatedWorktree(record)
					? worktreeBindings(record, await this.storedSessions(record, "list"), "list")
					: undefined;
			statuses.push({
				...record,
				...bindings,
				available,
				...(dirty === undefined ? {} : { dirty }),
				...(aheadBehind === undefined ? {} : { aheadBehind }),
				...(cleanupSkipped === undefined ? {} : { cleanupSkipped }),
			});
		}
		return statuses;
	}

	/** Repository identity is shared Git metadata, not a particular source checkout or its HEAD. */
	private async resolveRepositoryCommonGitDir(sourceRootPath: string): Promise<string | undefined> {
		const sourceRootReal = await realpathOrResolve(sourceRootPath);
		const repository = discoverGitWorktree(sourceRootReal);
		// A removed source's .git must not make its records belong to an enclosing repository.
		if (repository === null || !isSamePath(repository.worktreeRoot, sourceRootReal)) return undefined;
		try {
			return await realpath(repository.commonGitDir);
		} catch {
			return undefined;
		}
	}

	private async getKnownWorktreeCheckouts(
		sourceRootPath: string,
		cache: Map<string, Set<string> | undefined>,
	): Promise<Set<string> | undefined> {
		const key = resolve(sourceRootPath);
		if (cache.has(key)) {
			return cache.get(key);
		}
		const gitList = await this.runGit(["worktree", "list", "--porcelain"], sourceRootPath);
		const knownCheckouts = gitList.ok
			? new Set(parseWorktreeListEntries(gitList.stdout, "\n").map((entry) => resolve(entry.path)))
			: undefined;
		cache.set(key, knownCheckouts);
		return knownCheckouts;
	}

	/** Require a fresh, complete list from the source itself, never a repository enclosing it. */
	private async sourceReleasedCheckout(
		sourceRootPath: string,
		commonGitDir: string,
		checkoutPath: string,
		physicalPath: string,
	): Promise<boolean> {
		const prefix = await this.runGit(["rev-parse", "--show-prefix"], sourceRootPath);
		if (!prefix.ok || prefix.stdout !== "\n") return false;
		const list = await this.runGit(["worktree", "list", "--porcelain", "-z"], sourceRootPath);
		if (!list.ok || list.stderr) return false;
		const spellings = [...worktreePathSpellings(this.agentDir, checkoutPath), physicalPath];
		const entries = parseWorktreeListEntries(list.stdout, "\0");
		let sourceListed = false;
		for (const entry of entries) {
			if (spellings.some((path) => isSamePath(entry.path, path))) return false;
			// A prunable sibling can be gone. A dangling link or other lookup error is still ambiguous.
			if (entry.prunable && !lstatSync(entry.path, { throwIfNoEntry: false })) continue;
			// Git may also use a different Unicode spelling or another alias of the directory.
			const known = await realpath(entry.path);
			if (isSamePath(known, physicalPath)) return false;
			if (isSamePath(known, sourceRootPath)) sourceListed = true;
			// With --separate-git-dir Git can name the main checkout by its metadata directory.
			if (entry === entries[0] && isSamePath(known, commonGitDir)) {
				const source = discoverGitWorktree(sourceRootPath);
				if (
					source &&
					!isSamePath(source.gitDir, join(sourceRootPath, ".git")) &&
					isSamePath(await realpath(source.gitDir), commonGitDir)
				)
					sourceListed = true;
			}
		}
		return sourceListed;
	}

	/** Under both removal locks, prove that Git gave up this directory before retiring its record. */
	private async finishForcedRemoval(
		workspacePath: string,
		sourceRootPath: string,
		record: IrohRemoteWorkspaceWorktree,
	): Promise<boolean> {
		let parent: WorkspaceRoot | undefined;
		try {
			const managed = isDaemonCreatedWorktree(record);
			const physical = realpathSync.native(record.path);
			if (managed) {
				// A reassigned workspace name does not give the new repository authority over the old checkout.
				if (!isSamePath(dirname(record.path), getWorkspaceWorktreesDir(this.agentDir, workspacePath))) return false;
				// The configured root may be a link. Nothing below it may redirect the recorded suffix.
				const root = getWorktreesRoot(this.agentDir);
				const suffix = getContainedRelativePath(root, record.path);
				if (!suffix || !isSamePath(join(realpathSync.native(root), suffix), physical)) return false;
			}
			const folder = lstatSync(dirname(record.path), { bigint: true });
			const checkout = lstatSync(record.path, { bigint: true });
			const common = await this.resolveRepositoryCommonGitDir(sourceRootPath);
			if (!common || !hasRelinquishedGitDirectory(physical, common)) return false;
			const repository = lstatSync(common, { bigint: true });
			if (!(await this.sourceReleasedCheckout(sourceRootPath, common, record.path, physical))) return false;
			if ((await this.resolveRepositoryCommonGitDir(sourceRootPath)) !== common) return false;

			const unchanged = () =>
				sameDirectory(common, common, repository) &&
				sameDirectory(dirname(record.path), dirname(physical), folder) &&
				sameDirectory(record.path, physical, checkout) &&
				hasRelinquishedGitDirectory(physical, common);
			if (!unchanged()) return false;
			if (!managed) return true; // A stale adoption permits record removal only.

			// Pin the verified parent, not a path through which a later swap could redirect a retry.
			parent = new WorkspaceRoot(dirname(physical));
			for (let attempt = 0; attempt < 10; attempt++) {
				if (!unchanged()) return false;
				try {
					await parent.remove(basename(physical), { recursive: true });
					return true;
				} catch {
					// A writer may have added another file. Bound retries across the whole tree, not per level.
					await sleep(20);
				}
			}
		} catch {
			// An inaccessible path, ambiguous Git result or failed open is not authority to delete.
		} finally {
			parent?.close();
		}
		return false;
	}

	private async resolveRecordSourceRootPath(
		workspace: IrohRemoteWorkspace,
		record: IrohRemoteWorkspaceWorktree,
	): Promise<string | undefined> {
		const resolved = await resolveWorkspaceDirectory(workspace.path, record.sourceRootRelativePath);
		return resolved.ok ? resolved.value.absolutePath : undefined;
	}

	/** Concrete base for a defaulted create: current branch name, else commit sha. */
	private async resolveDefaultBaseRef(sourceRootPath: string, signal?: AbortSignal): Promise<string | undefined> {
		const symbolic = await this.runGit(["symbolic-ref", "--short", "-q", "HEAD"], sourceRootPath, { signal });
		const shortRef = symbolic.ok ? symbolic.stdout.trim() : "";
		if (shortRef.length > 0 && isValidGitRefSyntax(shortRef)) {
			return shortRef;
		}
		const sha = await this.runGit(["rev-parse", "HEAD"], sourceRootPath, { signal });
		const shaValue = sha.ok ? sha.stdout.trim() : "";
		return /^[0-9a-f]{4,64}$/i.test(shaValue) ? shaValue : undefined;
	}

	/**
	 * Merge-back guidance (design §5.3): branch commits relative to the base
	 * ref, computed read-only in the source checkout. `left...right` with
	 * left = base and right = branch yields "behind<TAB>ahead".
	 */
	private async computeAheadBehind(
		sourceRootPath: string,
		record: IrohRemoteWorkspaceWorktree,
	): Promise<{ ahead: number; behind: number } | undefined> {
		const baseRef = record.baseRef ?? "HEAD";
		const counted = await this.runGit(
			["rev-list", "--left-right", "--count", `${baseRef}...${record.branch}`],
			sourceRootPath,
		);
		if (!counted.ok) {
			return undefined;
		}
		const match = counted.stdout.trim().match(/^(\d+)\s+(\d+)$/);
		if (!match?.[1] || !match[2]) {
			return undefined;
		}
		return { behind: Number.parseInt(match[1], 10), ahead: Number.parseInt(match[2], 10) };
	}

	/** Classify the checkout's status for removal without force; undefined when Git cannot report it. */
	private async classifyCheckoutStatus(
		checkoutPath: string,
		sourceRootPath: string,
	): Promise<ReturnType<typeof classifyWorktreeStatus> | undefined> {
		const status = await this.runGit(
			["-C", checkoutPath, "--no-optional-locks", "status", "--porcelain=v1", "-z", "--ignored=matching"],
			sourceRootPath,
		);
		if (!status.ok) return undefined;
		// Only an ignored entry asks which directories hold tracked files.
		const tracked =
			status.stdout.length === 0
				? undefined
				: await this.runGit(["-C", checkoutPath, "ls-files", "-z"], sourceRootPath);
		if (tracked?.ok === false) return undefined;
		return classifyWorktreeStatus(
			status.stdout,
			this.getRegenerableIgnoredPatterns(),
			tracked?.stdout.split("\0").filter((path) => path.length > 0) ?? [],
		);
	}

	private async hasSubmoduleData(
		checkoutPath: string,
		sourceRootPath: string,
		signal?: AbortSignal,
	): Promise<boolean> {
		const submodules = await this.runGit(["-C", checkoutPath, "submodule", "status", "--recursive"], sourceRootPath, {
			signal,
		});
		if (!submodules.ok) return true;
		for (const line of submodules.stdout.split(/\r?\n/)) {
			if (line.length === 0) continue;
			if (!line.startsWith("-")) return true;
			const match = /^-([0-9a-f]{64}|[0-9a-f]{40}) (.+)$/i.exec(line);
			if (!match?.[2]) return true;
			const submodulePath = match[2];
			if (submodulePath.length === 0 || submodulePath.startsWith('"')) return true;
			const absolutePath = resolve(checkoutPath, submodulePath);
			if (getContainedRelativePath(checkoutPath, absolutePath) === null) return true;
			try {
				if (existsSync(absolutePath) && (await readdir(absolutePath)).length > 0) return true;
			} catch {
				return true;
			}
		}
		return false;
	}

	/**
	 * Refuses dirty/busy unless force, then drops the record. Without force the
	 * checkout moves aside under recovery/. With force `git worktree remove
	 * --force` deletes it. Git gives the checkout up even when it cannot delete
	 * every file, such as while a program still writes there. Only clean up
	 * verified leftovers of a daemon-created checkout at its recorded location.
	 */
	async remove(
		workspace: IrohRemoteWorkspace,
		worktreeId: string,
		options: {
			force?: boolean;
			/** Explicit removal rechecks the checkout and its users under the lifecycle lock. */
			reservation?: {
				expected: WorktreeLocation;
				/** Tool cleanup requires the same hosted creator until the checkout moves. */
				authorized?(record: IrohRemoteWorkspaceWorktree): boolean;
				reserve(
					record: IrohRemoteWorkspaceWorktree,
					allWorktrees: readonly IrohRemoteWorkspaceWorktree[],
				): Promise<(() => void) | undefined>;
			};
		} = {},
	): Promise<WorktreeResult<Record<never, never>>> {
		const force = options.force === true;
		let preservedRecovery = false;
		let releaseSessionRemoval: (() => void) | undefined;
		let removalLock: NativeFileLock | undefined;
		try {
			const result = await this.stateManager.runWorkspaceWorktreeLifecycle<WorktreeResult<Record<never, never>>>(
				workspace.name,
				async (current) => {
					let cleanRecoveryPath: string | undefined;
					const record = current.worktrees.find((entry) => entry.id === worktreeId);
					const { reservation } = options;
					if (
						!record ||
						(reservation && worktreeKey(record) !== worktreeKey(reservation.expected)) ||
						reservation?.authorized?.(record) === false
					) {
						return { result: { ok: false, error: "worktree_not_found" } };
					}
					if (record.checkoutArchive && existsSync(record.checkoutArchive.quarantinePath)) {
						return {
							result: {
								ok: false,
								error: "worktree_dirty",
								detail:
									"Interrupted cleanup preserved checkout data; resume the bound session before removing it.",
							},
						};
					}
					if (
						this.runtimePreparations.has(`${current.workspace.name}\0${worktreeId}`) ||
						this.localRuntimeReservations.has(`${current.workspace.name}\0${worktreeId}`)
					) {
						return { result: { ok: false, error: "worktree_busy" } };
					}
					// Preparation reserves the checkout before session binding. Check under the same
					// lifecycle lock; only explicit forced removal may cancel a pending launch.
					if (!force && record.prReviewLaunches?.some((launch) => launch.sessionGeneration === undefined)) {
						return { result: { ok: false, error: "worktree_busy" } };
					}
					if (reservation || record.sessionIds.length > 0) {
						releaseSessionRemoval = reservation
							? await reservation.reserve(record, current.allWorktrees)
							: this.reserveSessionsForRemoval?.(current.workspace.name, record.sessionIds);
						if (reservation?.authorized?.(record) === false) {
							return { result: { ok: false, error: "worktree_not_found" } };
						}
						if (!releaseSessionRemoval) {
							return { result: { ok: false, error: "worktree_busy" } };
						}
					}
					removalLock = tryAcquireWorktreeLock(this.agentDir, record.path, false);
					if (!removalLock) return { result: { ok: false, error: "worktree_busy" } };
					const sourceRootPath = await this.resolveRecordSourceRootPath(current.workspace, record);
					if (existsSync(record.path)) {
						if (sourceRootPath === undefined) {
							return {
								result: {
									ok: false,
									error: "not_a_git_repository",
									detail: "worktree source repository is unavailable",
								},
							};
						}
						if (!force) {
							const classification = await this.classifyCheckoutStatus(record.path, sourceRootPath);
							if (
								!classification?.clean ||
								!(await checkRegenerableOutput(record.path, classification.regenerablePaths)) ||
								(await this.hasSubmoduleData(record.path, sourceRootPath))
							) {
								return { result: { ok: false, error: "worktree_dirty", detail: "dirty" } };
							}
						}
						if (force) {
							const removed = await this.runGit(["worktree", "remove", "--force", record.path], sourceRootPath);
							if (
								!removed.ok &&
								!(await this.finishForcedRemoval(current.workspace.path, sourceRootPath, record))
							) {
								return {
									result: this.mapGitFailure(removed.stderr, current.workspace, record.path, [sourceRootPath]),
								};
							}
						} else {
							try {
								const recoveryPath = await this.quarantineCheckout(
									record,
									current.allWorktrees,
									reservation?.authorized,
								);
								if (recoveryPath === undefined) return { result: { ok: false, error: "worktree_not_found" } };
								const finalClassification = await this.classifyCheckoutStatus(recoveryPath, sourceRootPath);
								if (
									!finalClassification?.clean ||
									(await this.hasSubmoduleData(recoveryPath, sourceRootPath)) ||
									!(await checkRegenerableOutput(recoveryPath, finalClassification.regenerablePaths, {
										remove: true,
									}))
								) {
									preservedRecovery = true;
									return {
										result: {
											ok: false,
											error: "worktree_dirty",
											detail: `checkout changed during removal and was preserved at ${recoveryPath}`,
										},
										worktree: { ...record, path: recoveryPath },
										afterPersistWhileLocked: async () => this.retireWorktree(record),
									};
								}
								cleanRecoveryPath = recoveryPath;
							} catch (error) {
								return {
									result: {
										ok: false,
										error: "git_failed",
										detail: error instanceof Error ? error.message : String(error),
									},
								};
							}
							await this.runGit(["worktree", "prune"], sourceRootPath).catch(() => undefined);
						}
					} else if (reservation?.authorized?.(record) === false) {
						return { result: { ok: false, error: "worktree_not_found" } };
					} else if (sourceRootPath !== undefined) {
						// Checkout vanished out-of-band: clear the stale gitdir entry best-effort.
						await this.runGit(["worktree", "prune"], sourceRootPath).catch(() => undefined);
					}
					return {
						result: { ok: true },
						removeWorktreeIds: [worktreeId],
						// The removal is durable here. Mark before the lock is released so the next removal can
						// evict this checkout; a failed mark only keeps it as preserved and must not undo the removal.
						afterPersistWhileLocked: async () => {
							this.retireWorktree(record);
							if (cleanRecoveryPath === undefined) return;
							await this.markRecoverySafeToPurge(cleanRecoveryPath, workspace.name).catch(() => undefined);
						},
					};
				},
			);
			if (result.ok || preservedRecovery) {
				await this.flushState?.();
			}
			return result;
		} catch (error) {
			if (isIrohRemoteWorktreeParentWorkspaceNotFoundError(error)) {
				return { ok: false, error: "worktree_source_unregistered" };
			}
			if (isIrohRemoteWorktreePersistenceError(error)) {
				return { ok: false, error: "git_failed", detail: "worktree removal state could not be persisted" };
			}
			throw error;
		} finally {
			try {
				releaseSessionRemoval?.();
			} finally {
				removalLock?.close();
			}
		}
	}

	/**
	 * Reconcile persisted records vs filesystem vs `git worktree list`. Drops
	 * records without checkouts, quarantines unrecognized checkout directories
	 * (rename, never delete), and runs `git worktree prune` in each known source checkout.
	 */
	async prune(
		workspace: IrohRemoteWorkspace,
		options: { signal?: AbortSignal; purgeRecovery?: boolean } = {},
	): Promise<{ removedRecords: string[]; orphanCheckouts: string[]; purgedRecoveryCheckouts?: string[] }> {
		const { signal } = options;
		if (signal?.aborted) return { removedRecords: [], orphanCheckouts: [] };
		let purgedRecoveryCheckouts: string[] | undefined;
		let completed = false;
		const result = await this.stateManager.runWorkspaceWorktreeLifecycle<{
			removedRecords: string[];
			orphanCheckouts: string[];
		}>(workspace.name, async (current) => {
			if (options.purgeRecovery) {
				purgedRecoveryCheckouts = [];
				for (const recoveryPath of await this.purgeableRecoveryCheckouts(current.allWorktrees, workspace.name)) {
					await rm(recoveryPath, { recursive: true, force: true });
					purgedRecoveryCheckouts.push(basename(recoveryPath));
				}
			}
			const retired: WorktreeLocation[] = [];
			const orphanCheckouts: string[] = [];
			const outcome = () => {
				const removedRecords = retired.map((record) => record.id);
				return {
					result: { removedRecords, orphanCheckouts },
					removeWorktreeIds: removedRecords.length ? removedRecords : undefined,
					afterPersistWhileLocked: async () => {
						for (const record of retired) this.retireWorktree(record);
					},
				};
			};
			const sourceRootPaths = new Set<string>();
			for (const record of current.worktrees) {
				const sourceRootPath = await this.resolveRecordSourceRootPath(current.workspace, record);
				if (signal?.aborted) return outcome();
				if (sourceRootPath !== undefined) sourceRootPaths.add(sourceRootPath);
				if (!record.checkoutArchive && !existsSync(record.path)) retired.push(record);
			}
			const parentSourceRootPath = await this.resolveRecordSourceRootPath(current.workspace, {
				id: "root",
				workspaceName: current.workspace.name,
				path: current.workspace.path,
				branch: "HEAD",
				createdAt: 0,
				sessionIds: [],
			});
			if (signal?.aborted) return outcome();
			if (parentSourceRootPath !== undefined) sourceRootPaths.add(parentSourceRootPath);
			const workspaceDir = getWorkspaceWorktreesDir(this.agentDir, current.workspace.path);
			const recordedPaths = current.allWorktrees.flatMap((record) => [
				record.path,
				...(record.checkoutArchive ? [record.checkoutArchive.quarantinePath] : []),
			]);
			if (existsSync(workspaceDir)) {
				for (const entry of await readdir(workspaceDir, { withFileTypes: true })) {
					if (signal?.aborted) return outcome();
					if (!entry.isDirectory() || entry.name.includes(".orphan-")) continue;
					const entryPath = resolve(join(workspaceDir, entry.name));
					// An adopted checkout can be nested under this directory and locked at its own root.
					if (recordedPaths.some((path) => isPathContained(entryPath, path))) continue;
					let removalLock: NativeFileLock | undefined;
					try {
						removalLock = tryAcquireWorktreeLock(this.agentDir, entryPath, false);
						if (!removalLock) continue;
						await rename(entryPath, `${entryPath}.orphan-${this.now()}`);
						orphanCheckouts.push(entry.name);
					} catch {
						// Quarantine is best-effort; a busy directory stays put for the next prune.
					} finally {
						removalLock?.close();
					}
				}
			}
			for (const sourceRootPath of sourceRootPaths) {
				if (signal?.aborted) return outcome();
				await this.runGit(["worktree", "prune"], sourceRootPath, { signal }).catch(() => undefined);
			}
			completed = signal?.aborted !== true;
			return outcome();
		});
		if (result.removedRecords.length > 0) await this.flushState?.();
		if (completed) {
			await this.logAudit({
				type: "worktree_pruned",
				workspace: workspace.name,
				success: true,
				details: result,
			});
		}
		return purgedRecoveryCheckouts === undefined ? result : { ...result, purgedRecoveryCheckouts };
	}

	/**
	 * Retention removal (design §5.3): remove a worktree ONLY when it is not
	 * busy, has no uncommitted work, and its branch is fully merged into the
	 * base ref. Never forces; a skip returns the reason for the audit trail.
	 */
	async removeIfCleanAndMerged(
		workspace: IrohRemoteWorkspace,
		worktreeId: string,
	): Promise<{ removed: true } | { removed: false; reason: string }> {
		const record = (await this.stateManager.listWorktrees(workspace.name)).find((entry) => entry.id === worktreeId);
		if (!record) {
			return { removed: false, reason: "worktree_not_found" };
		}
		if (
			this.hasActiveRuntimeForSession &&
			record.sessionIds.some((sessionId) => this.hasActiveRuntimeForSession?.(workspace.name, sessionId))
		) {
			return { removed: false, reason: "busy" };
		}
		if (!existsSync(record.path)) {
			return { removed: false, reason: "checkout_missing" };
		}
		const sourceRootPath = await this.resolveRecordSourceRootPath(workspace, record);
		if (sourceRootPath === undefined) {
			return { removed: false, reason: "source_unavailable" };
		}
		const status = await this.runGit(
			["-C", record.path, "--no-optional-locks", "status", "--porcelain", "--ignored=matching"],
			sourceRootPath,
		);
		if (!status.ok || status.stdout.trim().length > 0 || (await this.hasSubmoduleData(record.path, sourceRootPath))) {
			return { removed: false, reason: "dirty" };
		}
		const merged = await this.runGit(
			["merge-base", "--is-ancestor", record.branch, record.baseRef ?? "HEAD"],
			sourceRootPath,
		);
		if (!merged.ok) {
			return { removed: false, reason: "unmerged" };
		}
		const removedResult = await this.remove(workspace, worktreeId, { force: false });
		if (!removedResult.ok) {
			return { removed: false, reason: removedResult.error };
		}
		return { removed: true };
	}

	/** Only for an explicit new target after a confirmed default-store miss. Check every binding before restoring any. */
	async resolveNewSessionWorktree(
		workspaceName: string,
		sessionId: string,
		requestedWorktreeId: string | undefined,
	): Promise<IrohRemoteWorkspaceWorktree | "conflict" | undefined> {
		const records = await this.stateManager.listWorktrees(workspaceName);
		const bindings = records.filter((record) => record.sessionIds.includes(sessionId));
		if (bindings.some((record) => record.id !== requestedWorktreeId)) return "conflict";
		const selected = bindings[0];
		// A replacement with the same name is not the binding we checked.
		return selected?.checkoutArchive ? ((await this.restoreForResume(selected)) ?? "conflict") : selected;
	}

	/** Lookup used by conversation open/resume and relay preamble resolution. */
	async resolveSessionWorktree(
		workspaceName: string,
		sessionId: string,
		options: SessionWorktreeLookupOptions = {},
	): Promise<IrohRemoteWorkspaceWorktree | undefined> {
		const record = await this.resolveSessionWorktreeByStoredCwd(workspaceName, sessionId, options.placement);
		const { expectedCwd } = options;
		if (
			record &&
			expectedCwd !== undefined &&
			!worktreePathSpellings(this.agentDir, record.path).some((root) => isPathContained(root, expectedCwd))
		) {
			throw new Error("Stored session cwd does not match its managed worktree binding");
		}
		return record?.checkoutArchive ? this.restoreForResume(record) : record;
	}

	/**
	 * Restore and publish a local runtime pin under the same lock used by
	 * reclamation, for the checkout `cwd` of the session: its stored cwd, or a
	 * directory of a worktree the session created and may work in.
	 */
	async acquireLocalSessionWorktree(
		workspaceName: string,
		sessionRef: SessionReference,
		cwd: string,
	): Promise<() => void> {
		// Local sessions can live in checkout-keyed or custom stores. Validate the
		// exact store and generation even when an ID-only daemon binding exists.
		const session = await worktreeSessionSummary(sessionRef);
		if (!session) throw new Error("The stored session is unavailable");
		// A tracked symlink doesn't resolve until its checkout is back. Only the original
		// spelling can stand in for its indexed real path, and we verify it again under the pin.
		const cwdReal = cwd === session.cwd && !existsSync(cwd) ? session.cwdKey : await realpathOrResolve(cwd);
		const worktrees = await this.stateManager.listWorktrees(workspaceName);
		let record: IrohRemoteWorkspaceWorktree | undefined;
		let matchedRoot = "";
		for (const worktree of worktrees) {
			const checkoutPath = await realpathOrResolve(worktree.path);
			if (isPathContained(checkoutPath, cwdReal) && checkoutPath.length > matchedRoot.length) {
				record = worktree;
				matchedRoot = checkoutPath;
			}
		}
		// The worktree the session created works for it wherever the session itself lives.
		if (!record) throw new Error("The session cwd is not inside a daemon-managed worktree");
		const creator =
			!isPathContained(matchedRoot, session.cwdKey) && (await isWorktreeCreator(record, sessionRef, cwd));
		if (!creator) {
			if (!isSamePath(session.cwdKey, cwdReal)) throw new Error("Local session cwd does not match its stored cwd");
			if (predatesCheckout(record, new Date(session.createdAt)))
				throw new Error("The session predates this checkout");
			const bound = await this.stateManager.findWorktreeForSession(workspaceName, sessionRef.sessionId);
			if (bound && bound.id !== record.id)
				throw new Error("Stored session cwd does not match its managed worktree binding");
		}
		// Do not turn a store/generation-qualified local reference into an ID-only
		// durable binding. This connection owns a checkout pin, not a conversation lease.
		// Publish each shared pin after restoration is persisted, before releasing
		// the lifecycle lock. Local callers must not compete for an exclusive token.
		const key = `${workspaceName}\0${record.id}`;
		let release: (() => void) | undefined;
		try {
			await this.restoreForResume(record, {
				sessionId: sessionRef.sessionId,
				publishLocalPin: () => {
					this.localRuntimeReservations.set(key, (this.localRuntimeReservations.get(key) ?? 0) + 1);
					let released = false;
					release = () => {
						if (released) return;
						released = true;
						const remaining = this.localRuntimeReservations.get(key)! - 1;
						if (remaining === 0) this.localRuntimeReservations.delete(key);
						else this.localRuntimeReservations.set(key, remaining);
					};
				},
			});
			if (!release) throw new Error(`Worktree ${record.id} is unavailable for runtime preparation`);
			if (!existsSync(cwd)) throw new Error("The session's managed checkout could not be restored");
			if (!creator && !isSamePath(session.cwdKey, await realpath(cwd)))
				throw new Error("Local session cwd does not match its stored cwd");
			return release;
		} catch (error) {
			release?.();
			throw error;
		}
	}

	/**
	 * Stored placement takes precedence over an ID-only binding. Bindings historically only
	 * recorded ids bound at creation, so descendants (fork/new) of older hosts,
	 * subagent sessions, and pre-fix stranded sessions can live under a
	 * checkout without a binding. Resolve those from where the default store's
	 * summary of the session places it for the workspace (the rule its
	 * ownership follows, #722), then self-heal the durable binding. A caller
	 * that read the summary already supplies `placement` (null: none). The
	 * session's log is never loaded (#934). Missing, ambiguous, or unreadable
	 * state fails closed.
	 */
	private async resolveSessionWorktreeByStoredCwd(
		workspaceName: string,
		sessionId: string,
		suppliedPlacement: SessionWorktreeLookupOptions["placement"],
	): Promise<IrohRemoteWorkspaceWorktree | undefined> {
		if (suppliedPlacement === "missing") return this.stateManager.findWorktreeForSession(workspaceName, sessionId);
		let placement: SessionPlacement | undefined;
		if (suppliedPlacement !== undefined) {
			placement = suppliedPlacement ?? undefined;
		} else {
			try {
				const location = await findStoredSessionLocation(getDefaultSessionDirPath(this.agentDir), sessionId);
				// Only when there is no default-store session can a binding alone describe the target.
				if (location === undefined) return this.stateManager.findWorktreeForSession(workspaceName, sessionId);
				const state = await this.stateManager.getState();
				const placements = await WorkspacePlacementIndex.build(
					state.workspaces,
					await this.stateManager.listWorktrees(),
					this.agentDir,
				);
				placement = placements.placeSession(location, workspaceName);
			} catch {
				return undefined;
			}
		}
		const worktree = placement?.worktree;
		if (worktree === undefined || worktree.workspaceName !== workspaceName) {
			return undefined;
		}
		// Self-heal so future lookups, session badging, and worktree busy checks
		// hit the persisted binding. Resolution must not fail because this durable
		// write did; the next lookup simply falls back again.
		if (!worktree.sessionIds.includes(sessionId))
			await this.bindSession(workspaceName, worktree, sessionId).catch(() => undefined);
		return worktree;
	}

	/** Pin an existing review source before async resolution, serialized against reclamation. */
	async reserveReviewSource(workspaceName: string, worktreeId: string): Promise<(() => void) | undefined> {
		return this.stateManager.runWorkspaceWorktreeLifecycle(workspaceName, async ({ worktrees }) => {
			const record = worktrees.find((entry) => entry.id === worktreeId);
			if (!record || record.checkoutArchive || !existsSync(record.path)) return { result: undefined };
			const key = `${workspaceName}\0${worktreeId}`;
			const token = Symbol(key);
			const reservations = this.reviewSourceReservations.get(key) ?? new Set<symbol>();
			reservations.add(token);
			this.reviewSourceReservations.set(key, reservations);
			return {
				result: () => {
					if (reservations.delete(token) && reservations.size === 0) this.reviewSourceReservations.delete(key);
				},
			};
		});
	}

	isRuntimePreparing(workspaceName: string, worktreeId: string): boolean {
		return this.runtimePreparations.has(`${workspaceName}\0${worktreeId}`);
	}

	async beginRuntimePreparation(
		workspaceName: string,
		expected: IrohRemoteWorkspaceWorktree,
		sessionId?: string,
	): Promise<WorktreeRuntimePreparation> {
		const worktreeId = expected.id;
		const key = `${workspaceName}\0${worktreeId}`;
		const token = Symbol(key);
		if (expected.workspaceName !== workspaceName || !(await this.restoreForResume(expected, { token, sessionId })))
			throw new Error(`Worktree ${worktreeId} is unavailable for runtime preparation`);
		let settled = false;
		return {
			publish: <T>(publish: () => T) =>
				this.stateManager.runWorkspaceWorktreeLifecycle(workspaceName, async (current) => {
					const record = current.worktrees.find((entry) => entry.id === worktreeId);
					if (
						settled ||
						this.runtimePreparations.get(key) !== token ||
						record?.path !== expected.path ||
						!existsSync(record.path)
					) {
						throw new Error(`Worktree ${worktreeId} is unavailable for runtime publication`);
					}
					const result = publish();
					settled = true;
					this.runtimePreparations.delete(key);
					return { result };
				}),
			release: async () => {
				if (settled) return;
				try {
					await this.stateManager.runWorkspaceWorktreeLifecycle(workspaceName, async () => {
						if (this.runtimePreparations.get(key) === token) this.runtimePreparations.delete(key);
						settled = true;
						return { result: undefined };
					});
				} finally {
					if (this.runtimePreparations.get(key) === token) this.runtimePreparations.delete(key);
					settled = true;
				}
			},
		};
	}

	/** Phone opens and indexed cwd repairs use the default store; an ID-only control request names no store. */
	async bindSession(
		workspaceName: string,
		selected: IrohRemoteWorkspaceWorktree,
		sessionId: string,
		store: "default" | "unknown" = "default",
	): Promise<void> {
		const worktreeId = selected.id;
		await this.stateManager.runWorkspaceWorktreeLifecycle(workspaceName, async (current) => {
			const record = current.worktrees.find((entry) => entry.id === worktreeId);
			if (
				record === undefined ||
				selected.workspaceName !== workspaceName ||
				selected.path !== record.path ||
				record.checkoutArchive !== undefined ||
				record.prReviewLaunches?.some(
					(launch) => launch.sessionGeneration === undefined && launch.sessionId !== sessionId,
				)
			) {
				throw new Error(`Worktree ${worktreeId} is unavailable for session binding`);
			}
			const bound = structuredClone(record);
			if (!bound.sessionIds.includes(sessionId)) bound.sessionIds.push(sessionId);
			if (store === "default" && !bound.defaultSessionIds?.includes(sessionId)) {
				bound.defaultSessionIds = [...(bound.defaultSessionIds ?? []), sessionId];
			}
			return { result: undefined, worktree: bound };
		});
		await this.flushState?.();
	}

	/** A local caller may spell the path through the worktrees link or start in its physical target. */
	async findWorktreeForPath(path: string): Promise<IrohRemoteWorkspaceWorktree | undefined> {
		const paths = worktreePathSpellings(this.agentDir, path);
		let match: IrohRemoteWorkspaceWorktree | undefined;
		let shortest = Infinity;
		for (const worktree of await this.stateManager.listWorktrees()) {
			// Compare the suffix, not root lengths: a nested adoption can use the other spelling.
			const candidate = paths.find((entry) => isPathContained(worktree.path, entry));
			if (!candidate) continue;
			const distance = relative(worktree.path, candidate).length;
			if (distance < shortest) {
				match = worktree;
				shortest = distance;
			}
		}
		return match;
	}

	async findWorktree(workspaceName: string, worktreeId: string): Promise<IrohRemoteWorkspaceWorktree | undefined> {
		const records = await this.stateManager.listWorktrees(workspaceName);
		return records.find((entry) => entry.id === worktreeId);
	}

	/**
	 * Compatibility guard for post-unregister callers. Workspace unregister is
	 * deliberately non-destructive: persisted worktrees block the state mutation,
	 * and unknown checkout directories are preserved for manual reconciliation.
	 */
	async cleanupUnregisteredWorkspace(workspace: IrohRemoteWorkspace): Promise<void> {
		const workspaceDir = getWorkspaceWorktreesDir(this.agentDir, workspace.path);
		if (!existsSync(workspaceDir)) {
			return;
		}
		let preservedEntryCount = 0;
		try {
			preservedEntryCount = (await readdir(workspaceDir)).length;
		} catch {
			// Inspection is best-effort. Failure still leaves every path untouched.
		}
		const persistedWorktreeIds = (await this.stateManager.listWorktrees(workspace.name))
			.map((worktree) => worktree.id)
			.sort();
		await this.logAudit({
			type: "worktree_unregister_cleanup_skipped",
			workspace: workspace.name,
			success: false,
			error: "workspace unregister never removes worktree checkouts",
			details: {
				persistedWorktreeIds,
				preservedEntryCount,
				reason: "non_destructive_workspace_unregister",
			},
		});
	}

	private mapGitFailure(
		stderr: string,
		workspace: IrohRemoteWorkspace,
		checkoutPath: string,
		extraPaths: string[] = [],
	): { ok: false; error: WorktreeError; detail: string } {
		const detail = sanitizeGitDetail(stderr, [
			checkoutPath,
			workspace.path,
			...extraPaths,
			getWorktreesRoot(this.agentDir),
		]);
		const lower = stderr.toLowerCase();
		if (lower.includes("not a git repository")) {
			return { ok: false, error: "not_a_git_repository", detail };
		}
		if (lower.includes("already exists")) {
			return lower.includes("branch") || lower.includes("-b")
				? { ok: false, error: "worktree_branch_conflict", detail }
				: { ok: false, error: "worktree_exists", detail };
		}
		if (lower.includes("contains modified or untracked files")) {
			return { ok: false, error: "worktree_dirty", detail };
		}
		return { ok: false, error: "git_failed", detail };
	}

	private async logAudit(event: Parameters<IrohRemoteAuditLogger["log"]>[0]): Promise<void> {
		try {
			await this.auditLogger.log(event);
		} catch {
			// Audit logging is best-effort.
		}
	}
}

function sameDirectory(path: string, physical: string, original: BigIntStats): boolean {
	const current = lstatSync(path, { bigint: true });
	return (
		current.isDirectory() &&
		current.dev === original.dev &&
		current.ino === original.ino &&
		isSamePath(realpathSync.native(path), physical)
	);
}

async function realpathOrResolve(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch {
		return resolve(path);
	}
}

function getContainedRelativePath(root: string, child: string): string | null | undefined {
	const relativePath = relative(resolve(root), resolve(child));
	if (relativePath.length === 0 || relativePath === ".") {
		return undefined;
	}
	if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
		return null;
	}
	return relativePath.split(sep).join("/");
}

async function findWorkspaceRelativePathForRealpath(
	workspaceRootPath: string,
	selectedRelativePath: string | undefined,
	targetRealpath: string,
): Promise<string | null | undefined> {
	const selectedSegments = selectedRelativePath?.split("/") ?? [];
	for (let count = selectedSegments.length; count >= 0; count -= 1) {
		const candidateRelativePath = count === 0 ? undefined : selectedSegments.slice(0, count).join("/");
		const candidatePath =
			candidateRelativePath === undefined ? workspaceRootPath : resolve(workspaceRootPath, candidateRelativePath);
		try {
			const candidateRealpath = await realpath(candidatePath);
			if (isSamePath(candidateRealpath, targetRealpath)) {
				return candidateRelativePath;
			}
		} catch {
			// Ignore missing ancestors and fall back to the canonical realpath-relative form below.
		}
	}
	return getContainedRelativePath(workspaceRootPath, targetRealpath);
}

function isSamePath(left: string, right: string): boolean {
	const resolvedLeft = resolve(left);
	const resolvedRight = resolve(right);
	return process.platform === "win32"
		? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
		: resolvedLeft === resolvedRight;
}

interface GitWorktreeListEntry {
	path: string;
	branch?: string;
	detached?: string;
	prunable?: boolean;
}

function parseWorktreeListEntries(porcelainOutput: string, delimiter: "\n" | "\0"): GitWorktreeListEntry[] {
	const entries: GitWorktreeListEntry[] = [];
	const records = porcelainOutput.split(delimiter + delimiter);
	// Only the destructive check uses -z. Require every record, including the last, to be complete.
	const strict = delimiter === "\0";
	if (strict && (records.pop() !== "" || porcelainOutput.includes("\uFFFD"))) return [];
	for (const record of records) {
		const [header, ...fields] = record.split(delimiter);
		if (!header.startsWith("worktree ")) {
			if (strict) return [];
			continue;
		}
		const path = header.slice("worktree ".length);
		if (strict && (!isAbsolute(path) || !completeWorktreeFields(fields))) return [];
		const entry: GitWorktreeListEntry = { path: strict ? path : path.trim() };
		for (const field of fields) {
			if (field.startsWith("branch ")) {
				const ref = field.slice("branch ".length).trim();
				entry.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
			} else if (field.startsWith("detached ")) {
				entry.detached = field.slice("detached ".length).trim();
			} else if (field === "prunable" || field.startsWith("prunable ")) {
				entry.prunable = true;
			}
		}
		entries.push(entry);
	}
	return entries;
}

function completeWorktreeFields(fields: string[]): boolean {
	if (fields[0] === "bare") return fields.length === 1;
	return (
		/^HEAD (?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(fields[0]) &&
		(fields[1] === "detached" || /^branch refs\/[^\x00-\x20\x7f]+$/.test(fields[1])) &&
		fields.slice(2).every((field) => /^(?:locked|prunable)(?: |$)/.test(field))
	);
}

async function findWorktreeListEntryByPath(
	entries: readonly GitWorktreeListEntry[],
	path: string,
): Promise<GitWorktreeListEntry | undefined> {
	for (const entry of entries) {
		if (isSamePath(await realpathOrResolve(entry.path), path)) {
			return entry;
		}
	}
	return undefined;
}

async function findAdoptSourceRootPath(
	entries: readonly GitWorktreeListEntry[],
	workspaceRootPath: string,
	targetRootPath: string,
): Promise<string | undefined> {
	for (const entry of entries) {
		const entryPath = await realpathOrResolve(entry.path);
		if (!isSamePath(entryPath, targetRootPath) && isPathContained(workspaceRootPath, entryPath)) {
			return entryPath;
		}
	}
	return undefined;
}

function deriveAdoptedWorktreeId(path: string, usedIds: ReadonlySet<string>): string {
	const baseName = basename(path)
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[^a-z0-9]+/, "")
		.slice(0, 64);
	const base = WORKTREE_ID_PATTERN.test(baseName) ? baseName : "adopted";
	for (let index = 0; index < 100; index++) {
		const suffix = index === 0 ? "" : `-${index}`;
		const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
		if (WORKTREE_ID_PATTERN.test(candidate) && !usedIds.has(candidate)) {
			return candidate;
		}
	}
	return generateWorktreeIdSlug();
}

/** Strip host paths from git stderr before it lands in an RPC detail field. */
function sanitizeGitDetail(stderr: string, paths: string[]): string {
	let detail = stderr.trim();
	for (const path of paths) {
		while (detail.includes(path)) {
			detail = detail.replace(path, "<redacted>");
		}
	}
	return detail;
}

export interface WorktreeRetentionSweeperOptions {
	manager: WorktreeManager;
	stateManager: IrohRemoteHostStateManager;
	/** Resolved at sweep time so settings changes apply without a restart. */
	getRetentionPolicy: () => { enabled: boolean; ttlMs: number } | undefined;
	now?: () => number;
	/** Injectable timers (tests). */
	setTimer?: (callback: () => void, ttlMs: number) => NodeJS.Timeout;
	clearTimer?: (timer: NodeJS.Timeout) => void;
}

interface RetentionSchedule {
	readonly key: string;
	readonly checkout: WorktreeLocation;
	timer?: NodeJS.Timeout;
}

/** One owner per checkout, including while persisting inactivity or waiting for the lifecycle lock. */
export class WorktreeRetentionSweeper {
	private readonly options: WorktreeRetentionSweeperOptions;
	private readonly now: () => number;
	private readonly schedules = new Map<string, RetentionSchedule>();
	private readonly pending = new Set<Promise<void>>();
	private readonly unsubscribe: () => void;
	private stopping = false;
	private disposed = false;

	constructor(options: WorktreeRetentionSweeperOptions) {
		this.options = options;
		this.now = options.now ?? Date.now;
		this.unsubscribe = options.manager.onWorktreeRetired((record) => this.cancel(worktreeKey(record)));
		void this.reconcile().catch(() => undefined);
	}

	async reconcile(): Promise<void> {
		if (this.stopping || !this.options.getRetentionPolicy()?.enabled) return;
		// A startup read can still be returning a record that prune just retired. Even its path can be reused.
		const retired = new Set<string>();
		const stop = this.options.manager.onWorktreeRetired((record) => retired.add(worktreeKey(record)));
		const records = await this.options.stateManager.listWorktrees().finally(stop);
		if (this.stopping) return;
		for (const record of records) {
			const key = worktreeKey(record);
			if (retired.has(key) || this.schedules.has(key) || !hasRetainedWorktreeCheckout(record)) continue;
			this.schedule(this.begin(record), record.inactiveAt ?? record.createdAt);
		}
	}

	private cancel(key: string): void {
		const owner = this.schedules.get(key);
		this.schedules.delete(key);
		if (owner?.timer) (this.options.clearTimer ?? clearTimeout)(owner.timer);
	}

	private begin(checkout: WorktreeLocation): RetentionSchedule {
		const key = worktreeKey(checkout);
		this.cancel(key);
		const owner = { key, checkout };
		this.schedules.set(key, owner);
		return owner;
	}

	/** A close counts only when retention is enabled at the time of release. */
	closeTime(): number | undefined {
		return !this.disposed && this.options.getRetentionPolicy()?.enabled ? this.now() : undefined;
	}

	/** The last conversation using this checkout closed. Supersede even a sweep already in flight. */
	onRuntimeDisposed(checkout: WorktreeLocation, missedCloseAt?: number): void {
		const now = this.closeTime();
		if (now === undefined) return;
		// A creator's delayed notification must never replace a close already seen for this checkout.
		if (missedCloseAt !== undefined && this.schedules.has(worktreeKey(checkout))) return;
		this.track(this.persist(this.begin(checkout), missedCloseAt ?? now));
	}

	private track(task: Promise<void>): void {
		this.pending.add(task);
		void task.finally(() => this.pending.delete(task));
	}

	private async persist(owner: RetentionSchedule, inactiveAt: number): Promise<void> {
		const current = () => this.schedules.get(owner.key) === owner && !!this.options.getRetentionPolicy()?.enabled;
		try {
			const marked = await this.options.manager.markWorktreeInactive(owner.checkout, inactiveAt, current);
			if (marked) this.schedule(owner, inactiveAt);
			else if (this.schedules.get(owner.key) === owner) this.cancel(owner.key);
		} catch {
			// Retry the write, not reclamation against an older deadline.
			this.schedule(owner, this.now(), () => this.persist(owner, inactiveAt));
		}
	}

	private schedule(owner: RetentionSchedule, since: number, run = () => this.sweep(owner)): void {
		if (this.stopping || this.schedules.get(owner.key) !== owner) return;
		const policy = this.options.getRetentionPolicy();
		if (!policy?.enabled) {
			this.cancel(owner.key);
			return;
		}
		// Longer delays overflow Node timers; an early callback rechecks the durable deadline.
		const delay = Math.max(0, Math.min(2_147_483_647, since + policy.ttlMs - this.now()));
		const timer = (this.options.setTimer ?? setTimeout)(() => {
			if (this.schedules.get(owner.key) !== owner || owner.timer !== timer) return;
			owner.timer = undefined;
			this.track(run());
		}, delay);
		owner.timer = timer;
		timer.unref?.();
	}

	private async sweep(owner: RetentionSchedule): Promise<void> {
		const { key, checkout } = owner;
		let early: number | undefined;
		try {
			const result = await this.options.manager.archiveDisposable(checkout.workspaceName, checkout.id, (record) => {
				const policy = this.options.getRetentionPolicy();
				if (this.stopping || this.schedules.get(key) !== owner || !policy?.enabled || worktreeKey(record) !== key)
					return false;
				if (record.checkoutArchive && !hasRetainedWorktreeCheckout(record)) return false;
				const since = record.inactiveAt ?? record.createdAt;
				if (since + policy.ttlMs <= this.now()) return true;
				early = since;
				return false;
			});
			if (this.schedules.get(key) !== owner) return;
			if (early !== undefined) return this.schedule(owner, early);
			if (
				!result ||
				result.removed ||
				result.reason === "worktree_not_found" ||
				result.reason === "already_archived"
			)
				return this.cancel(key);
		} catch {
			// Retry transient inspection or persistence failures without losing the deadline.
		}
		this.schedule(owner, this.now());
	}

	/** Freeze reclamation, but keep accepting the last closes as workers exit. */
	stopTimers(): void {
		this.stopping = true;
		for (const owner of this.schedules.values()) {
			if (owner.timer) (this.options.clearTimer ?? clearTimeout)(owner.timer);
			owner.timer = undefined;
		}
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.stopTimers();
		// A queued write still needs its scheduling owner and retirement listener under the lock.
		await Promise.all(this.pending);
		this.unsubscribe();
		this.schedules.clear();
	}
}

export type WorktreeControlRequest = Extract<
	ControlRequest,
	{
		type:
			| "worktree_create"
			| "worktree_adopt"
			| "worktree_list"
			| "worktree_remove"
			| "worktree_prune"
			| "worktree_resolve"
			| "worktree_restore"
			| "worktree_bind";
	}
>;

export interface WorktreeControlRequestHooks {
	manager: WorktreeManager;
	stateManager: IrohRemoteHostStateManager;
	/** Force-remove hook that stops bound runtimes first (wired by the iroh service). */
	removeWorktree?: (
		workspace: IrohRemoteWorkspace,
		worktreeId: string,
		force: boolean,
	) => Promise<WorktreeResult<Record<never, never>>>;
}

export function isWorktreeControlRequest(request: ControlRequest): request is WorktreeControlRequest {
	return (
		request.type === "worktree_create" ||
		request.type === "worktree_adopt" ||
		request.type === "worktree_list" ||
		request.type === "worktree_remove" ||
		request.type === "worktree_prune" ||
		request.type === "worktree_resolve" ||
		request.type === "worktree_restore" ||
		request.type === "worktree_bind"
	);
}

/**
 * Shared `worktree_*` control-socket handler: used by the daemon skeleton
 * (main.ts fallback) and the iroh service (which layers runtime-aware remove
 * on top via hooks.removeWorktree). Control responses MAY include checkout
 * paths — the no-paths rule applies to the iroh wire, not the local socket.
 */
export async function handleWorktreeControlRequest(
	connection: ControlConnection,
	request: WorktreeControlRequest,
	hooks: WorktreeControlRequestHooks,
): Promise<void> {
	const state = await hooks.stateManager.getState();
	const findWorkspace = (name: string): IrohRemoteWorkspace | undefined =>
		state.workspaces.find((workspace) => workspace.name === name);
	const sendWorkspaceNotFound = (name: string) => {
		connection.send({
			type: "error",
			id: request.id,
			code: "not_found",
			message: `No registered workspace named ${name}`,
		});
	};

	if (request.type === "worktree_create") {
		const workspace = findWorkspace(request.workspaceName);
		if (!workspace) {
			sendWorkspaceNotFound(request.workspaceName);
			return;
		}
		const created = await hooks.manager.create(workspace, {
			...(request.worktreeName === undefined ? {} : { id: request.worktreeName }),
			...(request.branch === undefined ? {} : { branch: request.branch }),
			...(request.baseRef === undefined ? {} : { baseRef: request.baseRef }),
		});
		if (!created.ok) {
			connection.send({
				type: "error",
				id: request.id,
				code: created.error,
				message: created.detail ?? created.error,
			});
			return;
		}
		connection.send({
			type: "worktree_result",
			id: request.id,
			worktree: toControlWorktreeStatus(created.worktree, true),
		});
		return;
	}

	if (request.type === "worktree_adopt") {
		const workspace = findWorkspace(request.workspaceName);
		if (!workspace) {
			sendWorkspaceNotFound(request.workspaceName);
			return;
		}
		const adopted = await hooks.manager.adopt(workspace, {
			path: request.path,
			...(request.worktreeName === undefined ? {} : { id: request.worktreeName }),
			...(request.baseRef === undefined ? {} : { baseRef: request.baseRef }),
		});
		if (!adopted.ok) {
			connection.send({
				type: "error",
				id: request.id,
				code: adopted.error,
				message: adopted.detail ?? adopted.error,
			});
			return;
		}
		connection.send({
			type: "worktree_result",
			id: request.id,
			worktree: toControlWorktreeStatus(adopted.worktree, true),
		});
		return;
	}

	if (request.type === "worktree_list") {
		const workspaces = resolveRequestWorkspaces(state.workspaces, request.workspaceName);
		if (!workspaces.ok) {
			sendWorkspaceNotFound(workspaces.missing);
			return;
		}
		const worktrees: ControlWorktreeStatus[] = [];
		for (const workspace of workspaces.workspaces) {
			for (const status of await hooks.manager.list(workspace)) {
				worktrees.push(toControlWorktreeStatus(status, status.available, status.dirty));
			}
		}
		connection.send({ type: "worktrees_result", id: request.id, worktrees });
		return;
	}

	if (request.type === "worktree_resolve" || request.type === "worktree_restore") {
		const match = await hooks.manager.findWorktreeForPath(request.path);
		const workspace = match ? findWorkspace(match.workspaceName) : undefined;
		if (!match || !workspace) {
			connection.send({
				type: "error",
				id: request.id,
				code: "not_found",
				message: "path is not inside a daemon-managed worktree",
			});
			return;
		}
		if (request.type === "worktree_restore") {
			try {
				const release = await hooks.manager.acquireLocalSessionWorktree(
					workspace.name,
					request.sessionRef,
					request.path,
				);
				retainControlConnectionResource(connection, release);
				connection.send({ type: "ok", id: request.id });
			} catch (error) {
				connection.send({
					type: "error",
					id: request.id,
					code: error instanceof WorktreeCapacityError ? error.code : "worktree_restore_failed",
					message: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}
		connection.send({
			type: "worktree_resolve_result",
			id: request.id,
			workspaceName: workspace.name,
			workspacePath: workspace.path,
			worktreeId: match.id,
			worktreePath: match.path,
		});
		return;
	}

	if (request.type === "worktree_bind") {
		const workspace = findWorkspace(request.workspaceName);
		if (!workspace) {
			sendWorkspaceNotFound(request.workspaceName);
			return;
		}
		const record = await hooks.manager.findWorktree(request.workspaceName, request.worktreeId);
		if (!record) {
			connection.send({
				type: "error",
				id: request.id,
				code: "worktree_not_found",
				message: `No worktree ${request.worktreeId} in workspace ${request.workspaceName}`,
			});
			return;
		}
		await hooks.manager.bindSession(request.workspaceName, record, request.sessionId, "unknown");
		connection.send({ type: "ok", id: request.id });
		return;
	}

	if (request.type === "worktree_remove") {
		const workspace = findWorkspace(request.workspaceName);
		if (!workspace) {
			sendWorkspaceNotFound(request.workspaceName);
			return;
		}
		const force = request.force === true;
		const removed = hooks.removeWorktree
			? await hooks.removeWorktree(workspace, request.worktreeId, force)
			: await hooks.manager.remove(workspace, request.worktreeId, { force });
		if (!removed.ok) {
			connection.send({
				type: "error",
				id: request.id,
				code: removed.error,
				message: removed.detail ?? removed.error,
			});
			return;
		}
		connection.send({ type: "ok", id: request.id });
		return;
	}

	const workspaces = resolveRequestWorkspaces(state.workspaces, request.workspaceName);
	if (!workspaces.ok) {
		sendWorkspaceNotFound(workspaces.missing);
		return;
	}
	const results: Array<{
		workspaceName: string;
		removedRecords: string[];
		orphanCheckouts: string[];
		purgedRecoveryCheckouts?: string[];
	}> = [];
	for (const workspace of workspaces.workspaces) {
		const pruned = await hooks.manager.prune(workspace, { purgeRecovery: request.purgeRecovery === true });
		results.push({ workspaceName: workspace.name, ...pruned });
	}
	connection.send({ type: "worktree_prune_result", id: request.id, results });
}

function resolveRequestWorkspaces(
	workspaces: IrohRemoteWorkspace[],
	workspaceName: string | undefined,
): { ok: true; workspaces: IrohRemoteWorkspace[] } | { ok: false; missing: string } {
	if (workspaceName === undefined) {
		return { ok: true, workspaces };
	}
	const workspace = workspaces.find((entry) => entry.name === workspaceName);
	return workspace ? { ok: true, workspaces: [workspace] } : { ok: false, missing: workspaceName };
}

/** A worktree's status as the local control socket carries it, checkout path included. */
export function toControlWorktreeStatus(
	worktree: IrohRemoteWorkspaceWorktree & Partial<Pick<WorktreeStatus, "aheadBehind" | "cleanupSkipped">>,
	available?: boolean,
	dirty?: boolean,
): ControlWorktreeStatus {
	return {
		id: worktree.id,
		workspaceName: worktree.workspaceName,
		path: worktree.path,
		branch: worktree.branch,
		...(worktree.baseRef === undefined ? {} : { baseRef: worktree.baseRef }),
		createdAt: worktree.createdAt,
		sessionIds: [...worktree.sessionIds],
		...(worktree.createdBySessionId === undefined ? {} : { createdBySessionId: worktree.createdBySessionId }),
		...(available === undefined ? {} : { available }),
		...(dirty === undefined ? {} : { dirty }),
		...(worktree.aheadBehind === undefined ? {} : { aheadBehind: worktree.aheadBehind }),
		...(worktree.cleanupSkipped === undefined ? {} : { cleanupSkipped: worktree.cleanupSkipped }),
	};
}
