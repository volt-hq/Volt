/**
 * Per-session scratch directories (#1199): where a session's model writes
 * temporary files, and where tool output that overflows its result goes.
 *
 * Layout under the scratch root (`scratch.root`, else the system temp
 * directory with 8.3 short names resolved):
 *
 *   volt[-<uid>]/<name>/scratch/          the model's files ($VOLT_SCRATCH_DIR)
 *   volt[-<uid>]/<name>/output/           overflow output of tools
 *   volt[-<uid>]/<name>/<child-name>/...  a subagent's, nested under its parent's
 *   volt[-<uid>]/.locks/                  the lease locks
 *
 * A session's directory name is a short hash of its identity (`getScratchDirectoryName`), not the id itself: programs
 * the bash tool runs get `scratch/` as TMPDIR, and a Unix socket path under it must stay within the socket path
 * limit, nested subagents included.
 *
 * A live session holds a shared OS lock (its lease) keyed by its top-level
 * directory name, which its subagents hold too. The daemon's sweep and session
 * deletion take that lock exclusively before they remove a directory, so they
 * never remove an open session's files. The OS releases a lease when its
 * holder exits. Where the native lock addon is unavailable, no lease is held
 * and nothing is swept: removal fails closed.
 */

import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, rmSync, utimesSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { type FileLock, tryAcquireFileLock } from "./file-lock.ts";
import { isValidSessionId } from "./session-entry-codec.ts";
import type { SessionReference } from "./session-manager.ts";

const LOCKS_DIRECTORY_NAME = ".locks";
const DAY_MS = 24 * 60 * 60 * 1000;
/** How long opening a scratch directory waits for a sweep that holds its lock to finish. */
const LEASE_WAIT_MS = 2_000;
const LEASE_RETRY_MS = 50;
const DIRECTORY_NAME_PATTERN = /^[0-9a-f]{16}$/;

/**
 * The system temp directory as the outermost Volt process saw it. The bash tool exports it beside the scratch
 * TMPDIR, so a Volt process a session's bash runs still finds the scratch root (and the leases) every other Volt
 * process uses, not one nested inside that session's scratch directory.
 */
export const VOLT_SYSTEM_TEMP_DIR_ENV = "VOLT_SYSTEM_TEMP_DIR";

/** The variables the bash tool points at a session's scratch directory. */
const SCRATCH_TEMP_ENV_NAMES = ["TMPDIR", "TMP", "TEMP"] as const;

/** The system temp directory: `VOLT_SYSTEM_TEMP_DIR` when a session's bash started this process, else `tmpdir()`. */
export function getSystemTempDirectory(): string {
	const inherited = process.env[VOLT_SYSTEM_TEMP_DIR_ENV];
	return inherited && isAbsolute(inherited) ? inherited : tmpdir();
}

/**
 * `env` for a process that outlives the session whose bash may have started it, such as the daemon: without
 * `VOLT_SCRATCH_DIR`, and with TMPDIR, TMP, and TEMP back at the system temp directory.
 */
export function withoutSessionScratchEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const result: NodeJS.ProcessEnv = { ...env };
	delete result.VOLT_SCRATCH_DIR;
	const systemTemp = env[VOLT_SYSTEM_TEMP_DIR_ENV];
	if (systemTemp && isAbsolute(systemTemp)) {
		for (const name of SCRATCH_TEMP_ENV_NAMES) result[name] = systemTemp;
	}
	return result;
}

/** Session ids are unique only within a store. In-memory sessions have no store. */
export function getScratchDirectoryName(sessionId: string, storeId?: string): string {
	const key = storeId === undefined ? sessionId : `${storeId}\0${sessionId}`;
	return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

/** Where a session's scratch directory is, which its subagents nest theirs under. */
export interface SessionScratchLocation {
	/** The directory holding every top-level session's directory: `<root>/volt[-<uid>]`. */
	readonly sessionsDirectory: string;
	/** The directory name of the top-level session whose lease covers this directory. */
	readonly rootDirectoryName: string;
	/** The session's own directory, which holds `scratch/`, `output/`, and its subagents' directories. */
	readonly directory: string;
}

/**
 * The directory that holds every session's scratch directory for the scratch
 * root `root` (the `scratch.root` setting), else for the system temp
 * directory (`getSystemTempDirectory`). On POSIX its name carries the uid, so
 * users sharing `/tmp` never share it.
 */
export function getScratchSessionsDirectory(root?: string): string {
	let base = root === undefined ? getSystemTempDirectory() : resolve(root);
	try {
		// Resolves Windows 8.3 short names (C:\Users\JORDA~1), which would otherwise reach model-visible paths.
		base = realpathSync.native(base);
	} catch {
		// A root that does not exist yet is created as given.
	}
	const uid = process.platform === "win32" ? undefined : process.getuid?.();
	return join(base, uid === undefined ? "volt" : `volt-${uid}`);
}

/** Create the sessions directory, owner-only, and refuse one another user owns or a link. */
function ensureSessionsDirectory(directory: string): void {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const stats = lstatSync(directory);
	if (stats.isSymbolicLink() || !stats.isDirectory()) {
		throw new Error(`Refusing to use scratch directory ${directory}: not a directory`);
	}
	const uid = process.platform === "win32" ? undefined : process.getuid?.();
	if (uid !== undefined && stats.uid !== uid) {
		throw new Error(`Refusing to use scratch directory ${directory}: owned by uid ${stats.uid}, not ${uid}`);
	}
}

function tryLock(sessionsDirectory: string, rootDirectoryName: string, shared: boolean): FileLock | undefined {
	return tryAcquireFileLock(join(sessionsDirectory, LOCKS_DIRECTORY_NAME), rootDirectoryName, shared);
}

/** Take the shared lease, waiting briefly for a sweep that holds the lock; undefined where no lease can be held. */
function acquireLease(sessionsDirectory: string, rootDirectoryName: string): FileLock | undefined {
	const deadline = Date.now() + LEASE_WAIT_MS;
	for (;;) {
		let lease: FileLock | undefined;
		try {
			lease = tryLock(sessionsDirectory, rootDirectoryName, true);
		} catch {
			// No native lock addon: no lease, and no sweep either.
			return undefined;
		}
		if (lease || Date.now() >= deadline) return lease;
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LEASE_RETRY_MS);
	}
}

/** Mark the top-level directory used now: the sweep measures idleness from its modification time. */
function touch(directory: string): void {
	try {
		const now = new Date();
		utimesSync(directory, now, now);
	} catch {
		// Gone or not ours to touch: the next open recreates it.
	}
}

export interface OpenSessionScratchOptions {
	/** The scratch root (the `scratch.root` setting); the system temp directory when undefined. */
	readonly root?: string;
	readonly sessionId: string;
	readonly storeId?: string;
	/** The parent session's scratch, for a subagent: its directory nests under the parent's. */
	readonly parent?: SessionScratchLocation;
	/** The session cannot be resumed (an in-memory session): its directory is removed when it closes. */
	readonly ephemeral?: boolean;
}

/**
 * A live session's scratch directory and its lease. Its directories exist
 * once it is open; `release()` gives the lease back when the session closes.
 */
export class SessionScratch implements SessionScratchLocation {
	readonly sessionsDirectory: string;
	readonly rootDirectoryName: string;
	readonly directory: string;
	/** Where the model puts its files: `$VOLT_SCRATCH_DIR`, and TMPDIR, TMP, and TEMP in bash. */
	readonly scratchDirectory: string;
	/** Where tools write output that overflowed their result. */
	readonly outputDirectory: string;
	private readonly ephemeral: boolean;
	private lease: FileLock | undefined;
	private released = false;

	private constructor(location: SessionScratchLocation, ephemeral: boolean, lease: FileLock | undefined) {
		this.sessionsDirectory = location.sessionsDirectory;
		this.rootDirectoryName = location.rootDirectoryName;
		this.directory = location.directory;
		this.scratchDirectory = join(location.directory, "scratch");
		this.outputDirectory = join(location.directory, "output");
		this.ephemeral = ephemeral;
		this.lease = lease;
	}

	/**
	 * Open the scratch directory of session `sessionId`: take its lease, then
	 * create its directories. A resumed session whose directory was swept gets
	 * a new empty one.
	 */
	static open(options: OpenSessionScratchOptions): SessionScratch {
		if (!isValidSessionId(options.sessionId)) throw new Error(`Invalid session id: ${options.sessionId}`);
		const sessionsDirectory = options.parent?.sessionsDirectory ?? getScratchSessionsDirectory(options.root);
		const name = getScratchDirectoryName(options.sessionId, options.storeId);
		const location: SessionScratchLocation = {
			sessionsDirectory,
			rootDirectoryName: options.parent?.rootDirectoryName ?? name,
			directory: join(options.parent?.directory ?? sessionsDirectory, name),
		};
		ensureSessionsDirectory(location.sessionsDirectory);
		const lease = acquireLease(location.sessionsDirectory, location.rootDirectoryName);
		const scratch = new SessionScratch(location, options.ephemeral === true, lease);
		try {
			mkdirSync(scratch.scratchDirectory, { recursive: true, mode: 0o700 });
			mkdirSync(scratch.outputDirectory, { recursive: true, mode: 0o700 });
		} catch (error) {
			scratch.release();
			throw error;
		}
		touch(join(location.sessionsDirectory, location.rootDirectoryName));
		return scratch;
	}

	/** Give the lease back; an ephemeral session's directory is removed first. Later calls do nothing. */
	release(): void {
		if (this.released) return;
		this.released = true;
		if (this.ephemeral) {
			try {
				rmSync(this.directory, { recursive: true, force: true, maxRetries: 3 });
			} catch {
				// Left for the sweep.
			}
		}
		touch(join(this.sessionsDirectory, this.rootDirectoryName));
		this.lease?.close();
		this.lease = undefined;
	}
}

/** Remove `directory` while holding the exclusive lock of `rootDirectoryName`; false when a live session holds it. */
async function removeUnleased(
	sessionsDirectory: string,
	rootDirectoryName: string,
	directory: string,
	stillDue?: () => Promise<boolean>,
): Promise<boolean> {
	let lock: FileLock | undefined;
	try {
		lock = tryLock(sessionsDirectory, rootDirectoryName, false);
	} catch {
		return false;
	}
	if (!lock) return false;
	try {
		if (stillDue && !(await stillDue())) return false;
		await rm(directory, { recursive: true, force: true, maxRetries: 3 });
		return true;
	} catch {
		return false;
	} finally {
		lock.close();
	}
}

/**
 * Remove the scratch directory of the deleted top-level session `sessionId`
 * under the scratch root `root`. Kept while a live session holds its lease.
 * Never rejects: whatever is left, the sweep removes later.
 */
export async function removeSessionScratch(
	{ sessionId, storeId }: Pick<SessionReference, "sessionId" | "storeId">,
	root?: string,
): Promise<boolean> {
	if (!isValidSessionId(sessionId)) return false;
	const sessionsDirectory = getScratchSessionsDirectory(root);
	const name = getScratchDirectoryName(sessionId, storeId);
	const directory = join(sessionsDirectory, name);
	try {
		await stat(directory);
	} catch {
		return false;
	}
	return await removeUnleased(sessionsDirectory, name, directory);
}

export interface SweepScratchOptions {
	/** The scratch root (the `scratch.root` setting); the system temp directory when undefined. */
	readonly root?: string;
	/** Days a directory may sit unused before it is removed; 0 or less removes nothing. */
	readonly retentionDays: number;
	readonly now?: number;
}

/**
 * Remove the top-level scratch directories that no live session leases and
 * that went unused for longer than the retention. Resolves the directory
 * names removed. Never rejects.
 */
export async function sweepScratchDirectories(options: SweepScratchOptions): Promise<string[]> {
	if (!(options.retentionDays > 0) || !Number.isFinite(options.retentionDays)) return [];
	const sessionsDirectory = getScratchSessionsDirectory(options.root);
	const cutoff = (options.now ?? Date.now()) - options.retentionDays * DAY_MS;
	const idle = async (directory: string): Promise<boolean> => {
		try {
			return (await stat(directory)).mtimeMs < cutoff;
		} catch {
			return false;
		}
	};
	let entries: string[];
	try {
		entries = (await readdir(sessionsDirectory, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory() && DIRECTORY_NAME_PATTERN.test(entry.name))
			.map((entry) => entry.name);
	} catch {
		return [];
	}
	const removed: string[] = [];
	for (const name of entries) {
		const directory = join(sessionsDirectory, name);
		if (!(await idle(directory))) continue;
		// Checked again under the lock: a session may have opened and closed it since.
		if (await removeUnleased(sessionsDirectory, name, directory, () => idle(directory))) removed.push(name);
	}
	return removed;
}
