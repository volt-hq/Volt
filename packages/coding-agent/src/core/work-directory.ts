import { statSync } from "node:fs";
import { canonicalizePath } from "../utils/paths.ts";
import { discoverGitWorktree } from "./git-repository.ts";
import type { SessionEntry } from "./session-manager.ts";

/**
 * The `custom` session entries that record where a conversation works: the
 * directory its built-in tools, shell commands, Git context, and language
 * servers use. A conversation starts in its home directory (the session's
 * stored cwd), and the `worktree` tool moves it into a Git worktree and back.
 * Its project (trust, settings, extensions, skills, MCP servers, context
 * files, and the system prompt) stays with the home directory.
 */
export const WORK_DIRECTORY_ENTRY_TYPE = "volt-work-directory";

/** The custom message telling the model and clients a recorded worktree could not be restored. */
export const WORK_DIRECTORY_NOTICE_TYPE = "worktree";

/** What one entry records: the work directory from then on along its branch. */
export interface WorkDirectoryEntryData {
	/** The directory the conversation works in; its home directory when it left every worktree. */
	path: string;
	/** The root of the worktree checkout holding `path`; absent at home. */
	worktreeRoot?: string;
	/**
	 * The worktree is one the daemon manages. Which of those the conversation
	 * created, and may remove, the daemon records, not the log: a move to
	 * another worktree, or a fork, does not change it.
	 */
	managed: boolean;
	/** The daemon's id of the managed worktree, when the daemon named it; never for an unmanaged one. */
	worktreeId?: string;
	/** The managed worktree's trusted base ref, for the Git context's divergence. */
	baseRef?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): value is string | undefined {
	return value === undefined || (typeof value === "string" && value.length > 0);
}

/** The entry data when `data` is well-formed, else undefined. */
export function parseWorkDirectoryEntryData(data: unknown): WorkDirectoryEntryData | undefined {
	if (!isRecord(data)) return undefined;
	const { path, worktreeRoot, managed, worktreeId, baseRef } = data;
	if (typeof path !== "string" || path.length === 0) return undefined;
	if (!optionalString(worktreeRoot) || !optionalString(worktreeId) || !optionalString(baseRef)) return undefined;
	if (typeof managed !== "boolean") return undefined;
	// A managed worktree names its checkout; only a managed one has a daemon id.
	if (managed && worktreeRoot === undefined) return undefined;
	if (!managed && worktreeId !== undefined) return undefined;
	return {
		path,
		...(worktreeRoot === undefined ? {} : { worktreeRoot }),
		managed,
		...(worktreeId === undefined ? {} : { worktreeId }),
		...(baseRef === undefined ? {} : { baseRef }),
	};
}

/**
 * The work directory `branch` records: its latest well-formed entry, root
 * first, so a branch or fork sees the moves made on its own path. Undefined
 * when the branch records none (the conversation works at home).
 */
export function foldWorkDirectory(branch: Iterable<SessionEntry>): WorkDirectoryEntryData | undefined {
	let latest: WorkDirectoryEntryData | undefined;
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== WORK_DIRECTORY_ENTRY_TYPE) continue;
		const parsed = parseWorkDirectoryEntryData(entry.data);
		if (parsed !== undefined) latest = parsed;
	}
	return latest;
}

/**
 * Whether `path` is a directory in a Git worktree of the repository holding
 * `homeDirectory`: where a recorded work directory may still be restored.
 */
export function isInWorktreeOfRepository(homeDirectory: string, path: string): boolean {
	try {
		if (!statSync(path).isDirectory()) return false;
	} catch {
		return false;
	}
	const home = discoverGitWorktree(homeDirectory);
	const location = discoverGitWorktree(path);
	return (
		home !== null &&
		location !== null &&
		canonicalizePath(home.commonGitDir) === canonicalizePath(location.commonGitDir)
	);
}
