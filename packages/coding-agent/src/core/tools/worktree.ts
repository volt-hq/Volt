import { readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { AgentTool } from "@hansjm10/volt-agent-core";
import type { AssistantMessage } from "@hansjm10/volt-ai";
import { type Static, Type } from "typebox";
import type { ControlWorktreeStatus } from "../../daemon/control-protocol.ts";
import type { SessionWorktreeDaemon } from "../../daemon/session-worktree.ts";
import { isPathInside } from "../../daemon/workspace-directory.ts";
import { isWorktreeLocked } from "../../daemon/worktree-lock.ts";
import { isPathUnderWorktreesRoot } from "../../daemon/worktree-manager.ts";
import { canonicalizePath } from "../../utils/paths.ts";
import type { AgentToolResult, ToolDefinition } from "../extensions/types.ts";
import { discoverGitWorktree, type GitWorktreeLocation } from "../git-repository.ts";
import type { WorkDirectoryEntryData } from "../work-directory.ts";
import { resolveToCwd } from "./path-utils.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { presentWorktree } from "./worktree-presenter.ts";

const worktreeSchema = Type.Object(
	{
		action: Type.Union([Type.Literal("enter"), Type.Literal("exit")], {
			description:
				"enter: move this conversation's work into a Git worktree of the same repository. exit: move it back to the directory the conversation started in.",
		}),
		path: Type.Optional(
			Type.String({
				description:
					"enter only: an existing worktree of this repository (absolute, or relative to the current work directory). Omit to create a new managed worktree.",
			}),
		),
		name: Type.Optional(Type.String({ description: "enter only: name for a new managed worktree." })),
		branch: Type.Optional(Type.String({ description: "enter only: branch for a new managed worktree." })),
		baseRef: Type.Optional(
			Type.String({ description: "enter only: ref a new managed worktree starts from (default: the daemon's)." }),
		),
		keep: Type.Optional(
			Type.Boolean({
				description:
					"exit only: keep the worktrees this conversation created even when they are clean. Worktrees with changes are always kept.",
			}),
		),
	},
	{ additionalProperties: false },
);

export type WorktreeToolInput = Static<typeof worktreeSchema>;

/** What a `worktree` call did. */
export type WorktreeToolDetails =
	| {
			readonly action: "enter";
			/** The directory the conversation works in now. */
			readonly path: string;
			readonly worktreeRoot: string;
			readonly branch?: string;
			/** The call created the worktree. */
			readonly created: boolean;
			readonly managed: boolean;
			/** The conversation already worked there. */
			readonly unchanged?: boolean;
	  }
	| {
			readonly action: "exit";
			/** The directory the conversation works in now: its home. */
			readonly path: string;
			/** The worktree it left; absent when it already worked at home. */
			readonly worktreeRoot?: string;
			readonly removed: boolean;
			/** Why the worktree stayed, when it did. */
			readonly kept?: string;
			/** The other worktrees the conversation created, which it left earlier: removed or kept now too. */
			readonly others?: ReadonlyArray<{
				readonly worktreeRoot: string;
				readonly removed: boolean;
				readonly kept?: string;
			}>;
	  };

/** What the `worktree` tool moves: its conversation's work directory. */
export interface WorktreeToolHost {
	/** The directory the conversation started in, where its project lives. */
	homeDirectory(): string;
	/** The directory the conversation works in now. */
	workDirectory(): string;
	/** The worktree the conversation works in, if it left home. */
	state(): Readonly<WorkDirectoryEntryData> | undefined;
	/** The conversation's session id, which the daemon records as the creator of the worktrees it creates. */
	sessionId(): string | undefined;
	/** The user's agent directory, under which the daemon keeps its managed worktrees. */
	readonly agentDir: string;
	/** The daemon's managed worktrees, in a conversation the daemon hosts. */
	daemon(): SessionWorktreeDaemon | undefined;
	/** Move the conversation's work to `target`, or home for undefined. Resolves once the runtime follows. */
	move(target: WorkDirectoryEntryData | undefined): Promise<void>;
	/** How many commands and background jobs of the conversation still run in the worktree at `root`. */
	holders(root: string): number;
}

export interface WorktreeToolOptions {
	host?: WorktreeToolHost;
}

/** The branch `location` has checked out, or undefined when HEAD is detached or unreadable. */
function branchOf(location: GitWorktreeLocation): string | undefined {
	try {
		const head = readFileSync(location.headPath, "utf8").trim();
		return head.startsWith("ref: refs/heads/") ? head.slice("ref: refs/heads/".length) : undefined;
	} catch {
		return undefined;
	}
}

function sameRepository(left: GitWorktreeLocation, right: GitWorktreeLocation): boolean {
	return canonicalizePath(left.commonGitDir) === canonicalizePath(right.commonGitDir);
}

function samePath(left: string, right: string): boolean {
	return canonicalizePath(resolve(left)) === canonicalizePath(resolve(right));
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Where the conversation works in `worktreeRoot`: the directory it named
 * inside the worktree, else the worktree's counterpart of the home
 * directory's place in its checkout when the worktree has it, else the root.
 */
function workPathIn(worktreeRoot: string, home: GitWorktreeLocation, homeDirectory: string, named?: string): string {
	if (named !== undefined && !samePath(named, worktreeRoot)) return resolve(named);
	const inside = relative(home.worktreeRoot, resolve(homeDirectory));
	if (inside === "" || !isPathInside(home.worktreeRoot, resolve(homeDirectory))) return worktreeRoot;
	const counterpart = join(worktreeRoot, inside);
	return isDirectory(counterpart) ? counterpart : worktreeRoot;
}

/**
 * The result of an `enter` call. When another conversation uses the worktree
 * too, `createAnother` says how this one can create a worktree of its own.
 */
function enterResult(
	details: Extract<WorktreeToolDetails, { action: "enter" }>,
	createAnother?: string,
): AgentToolResult<WorktreeToolDetails> {
	const where = `${details.path}${details.branch ? ` (branch ${details.branch})` : ""}`;
	const lines = details.unchanged
		? [`This conversation already works in ${where}.`]
		: [
				`${details.created ? "Created a managed worktree. " : ""}This conversation now works in ${where}.`,
				"Relative paths in read, edit, write, grep, find, and ls, and bash commands, now resolve there, and so do the Git status and language servers. Do not prefix commands with cd to reach it.",
				"Project instructions (AGENTS.md), settings, permissions, extensions, and trust stay with the directory the conversation started in; this worktree's own copies are not loaded.",
				"Use worktree exit to move back when the work here is done.",
				...(createAnother === undefined
					? []
					: [
							`Another conversation, for example a pull request review, is using this worktree too: its edits and yours share one checkout. Create a new worktree instead (${createAnother}) unless sharing is meant.`,
						]),
			];
	return { content: [{ type: "text", text: lines.join("\n") }], details };
}

function exitResult(details: Extract<WorktreeToolDetails, { action: "exit" }>): AgentToolResult<WorktreeToolDetails> {
	const lines =
		details.worktreeRoot === undefined
			? [`This conversation already works in ${details.path}, where it started.`]
			: [
					`This conversation works in ${details.path} again, where it started.`,
					details.removed
						? `Removed the worktree ${details.worktreeRoot} (its branch is kept).`
						: `Kept the worktree ${details.worktreeRoot}: ${details.kept ?? "it was not removed"}.`,
				];
	for (const other of details.others ?? []) {
		lines.push(
			other.removed
				? `Removed the worktree ${other.worktreeRoot} it created earlier (its branch is kept).`
				: `Kept the worktree ${other.worktreeRoot} it created earlier: ${other.kept ?? "it was not removed"}.`,
		);
	}
	return { content: [{ type: "text", text: lines.join("\n") }], details };
}

function daemonError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function enter(host: WorktreeToolHost, params: WorktreeToolInput): Promise<AgentToolResult<WorktreeToolDetails>> {
	if (params.keep !== undefined) throw new Error("keep is valid only with worktree exit.");
	const homeDirectory = host.homeDirectory();
	const home = discoverGitWorktree(homeDirectory);
	if (home === null) throw new Error(`The conversation's directory ${homeDirectory} is not in a Git repository.`);

	if (params.path !== undefined) {
		if (params.name !== undefined || params.branch !== undefined || params.baseRef !== undefined) {
			throw new Error("Pass either path (an existing worktree) or name, branch, and baseRef (a new one), not both.");
		}
		const named = resolve(host.workDirectory(), params.path);
		if (!isDirectory(named)) throw new Error(`${named} is not a directory.`);
		const location = discoverGitWorktree(named);
		if (location === null || !sameRepository(location, home)) {
			throw new Error(`${named} is not a worktree of the repository at ${home.worktreeRoot}.`);
		}
		if (samePath(location.worktreeRoot, home.worktreeRoot)) {
			throw new Error(`${named} is the conversation's own checkout; use worktree exit to work there.`);
		}
		const path = workPathIn(location.worktreeRoot, home, homeDirectory, named);
		const branch = branchOf(location);
		const current = host.state();
		const base = {
			path,
			worktreeRoot: location.worktreeRoot,
			...(branch === undefined ? {} : { branch }),
		};
		if (current !== undefined && samePath(current.path, path)) {
			return enterResult({
				action: "enter",
				...base,
				created: false,
				managed: current.managed,
				unchanged: true,
			});
		}
		// One spelling of the path, as the worktrees root resolves the agent directory (Windows short names included).
		const managed = isPathUnderWorktreesRoot(host.agentDir, canonicalizePath(location.worktreeRoot));
		const record = managed ? await managedRecord(host, homeDirectory, location.worktreeRoot) : undefined;
		// Before the move, which takes the conversation's own lock. While it works there already, or its commands,
		// jobs, or reviews run there, it holds the lock itself, so the lock tells nothing of another conversation.
		const shared =
			(current?.worktreeRoot === undefined || !samePath(current.worktreeRoot, location.worktreeRoot)) &&
			host.holders(location.worktreeRoot) === 0 &&
			isWorktreeLocked(host.agentDir, location.worktreeRoot);
		await host.move({
			path,
			worktreeRoot: location.worktreeRoot,
			managed,
			...(record?.id === undefined ? {} : { worktreeId: record.id }),
			...(record?.baseRef === undefined ? {} : { baseRef: record.baseRef }),
		});
		const details = { action: "enter" as const, ...base, created: false, managed };
		if (!shared) return enterResult(details);
		// Without a daemon that creates worktrees, enter without path fails.
		return enterResult(
			details,
			host.daemon()?.create === undefined
				? "git worktree add, then worktree enter with path"
				: "worktree enter without path",
		);
	}

	const daemon = host.daemon();
	if (daemon?.create === undefined) {
		throw new Error(
			"Creating a managed worktree needs the volt daemon, which this conversation does not run under. Create one with git worktree add, then enter it with path.",
		);
	}
	const sessionId = host.sessionId();
	// The daemon records the conversation as the creator: exit may remove the worktree, and the daemon
	// reclaims it once the conversation is idle, and restores it when the conversation reopens there.
	const created = await daemon.create(homeDirectory, {
		...(params.name === undefined ? {} : { name: params.name }),
		...(params.branch === undefined ? {} : { branch: params.branch }),
		...(params.baseRef === undefined ? {} : { baseRef: params.baseRef }),
		...(sessionId === undefined ? {} : { sessionId }),
	});
	const location = discoverGitWorktree(created.path);
	const path = location === null ? created.path : workPathIn(location.worktreeRoot, home, homeDirectory);
	const worktreeRoot = location?.worktreeRoot ?? created.path;
	await host.move({
		path,
		worktreeRoot,
		managed: true,
		worktreeId: created.id,
		...(created.baseRef === undefined ? {} : { baseRef: created.baseRef }),
	});
	return enterResult({ action: "enter", path, worktreeRoot, branch: created.branch, created: true, managed: true });
}

/** The id and base ref the daemon records for its managed worktree at `worktreeRoot`, when it answers. */
async function managedRecord(
	host: WorktreeToolHost,
	homeDirectory: string,
	worktreeRoot: string,
): Promise<{ id: string; baseRef?: string } | undefined> {
	try {
		const worktrees = (await host.daemon()?.list?.(homeDirectory)) ?? [];
		const record = worktrees.find((worktree) => samePath(worktree.path, worktreeRoot));
		return record === undefined
			? undefined
			: { id: record.id, ...(record.baseRef === undefined ? {} : { baseRef: record.baseRef }) };
	} catch {
		return undefined;
	}
}

/**
 * The managed worktrees the daemon records this conversation created, with
 * checkouts; undefined when the daemon cannot say (or remove them).
 */
async function createdWorktrees(
	host: WorktreeToolHost,
	homeDirectory: string,
): Promise<ControlWorktreeStatus[] | undefined> {
	const daemon = host.daemon();
	const sessionId = host.sessionId();
	if (daemon?.listCreated === undefined || daemon.removeCreated === undefined || sessionId === undefined)
		return undefined;
	try {
		return (await daemon.listCreated(homeDirectory, sessionId)).filter((worktree) => worktree.available !== false);
	} catch {
		return undefined;
	}
}

/** What leaving a worktree did to it: removed, or kept and why. */
type Cleanup = { removed: true } | { removed: false; kept: string };

/** Remove `worktree`, which the conversation created and no longer works in, unless something keeps it. */
async function cleanUp(
	host: WorktreeToolHost,
	params: WorktreeToolInput,
	worktree: ControlWorktreeStatus,
	worktreeRoot: string,
): Promise<Cleanup> {
	if (params.keep === true) return { removed: false, kept: "keep was requested" };
	const running = host.holders(worktreeRoot);
	if (running > 0) {
		const what = running === 1 ? "a command or background job" : `${running} commands or background jobs`;
		return { removed: false, kept: `${what} of this conversation still run${running === 1 ? "s" : ""} there` };
	}
	const daemon = host.daemon();
	const sessionId = host.sessionId();
	if (daemon?.removeCreated === undefined || sessionId === undefined) {
		return { removed: false, kept: "the volt daemon is not reachable to remove it" };
	}
	try {
		// A finished subagent stays open for clients to view, and keeps its worktree busy until it closes.
		const subagents = await daemon.closeSubagents?.(sessionId, worktreeRoot);
		if (subagents !== undefined && subagents.open > 0) {
			const kept =
				subagents.open === 1
					? "a subagent of this conversation is running there, or a client is viewing it"
					: `${subagents.open} subagents of this conversation are running there, or a client is viewing them`;
			return { removed: false, kept };
		}
		if (subagents !== undefined && subagents.closing > 0) {
			const kept =
				subagents.closing === 1
					? "a subagent of this conversation has not finished closing"
					: `${subagents.closing} subagents of this conversation have not finished closing`;
			return { removed: false, kept };
		}
		await daemon.removeCreated(host.homeDirectory(), worktree.id, sessionId);
	} catch (error) {
		return { removed: false, kept: `the daemon refused to remove it (${daemonError(error)})` };
	}
	return { removed: true };
}

async function exit(host: WorktreeToolHost, params: WorktreeToolInput): Promise<AgentToolResult<WorktreeToolDetails>> {
	if (params.path !== undefined || params.name !== undefined || params.branch !== undefined) {
		throw new Error("path, name, branch, and baseRef are valid only with worktree enter.");
	}
	if (params.baseRef !== undefined) throw new Error("baseRef is valid only with worktree enter.");
	const state = host.state();
	const homeDirectory = host.homeDirectory();
	const worktreeRoot = state?.worktreeRoot;
	// Leave first: nothing of the conversation may hold the checkout as its cwd while it is removed.
	if (worktreeRoot !== undefined) await host.move(undefined);
	// The daemon's record, not the conversation's log, says what it created: a fork's log names its parent's.
	const created = await createdWorktrees(host, homeDirectory);
	const current =
		worktreeRoot === undefined ? undefined : created?.find((worktree) => samePath(worktree.path, worktreeRoot));
	const others: Array<{ worktreeRoot: string } & Cleanup> = [];
	for (const worktree of created ?? []) {
		if (worktree === current) continue;
		// As its commands and jobs hold it: by the root Git reports for the checkout.
		const root = discoverGitWorktree(worktree.path)?.worktreeRoot ?? worktree.path;
		others.push({ worktreeRoot: root, ...(await cleanUp(host, params, worktree, root)) });
	}
	const also = others.length === 0 ? {} : { others };
	if (state === undefined || worktreeRoot === undefined) {
		return exitResult({ action: "exit", path: homeDirectory, removed: false, ...also });
	}
	const left = { action: "exit" as const, path: homeDirectory, worktreeRoot, ...also };
	if (!state.managed) return exitResult({ ...left, removed: false, kept: "Volt does not manage it" });
	if (created === undefined) {
		return exitResult({ ...left, removed: false, kept: "the volt daemon is not reachable to remove it" });
	}
	if (current === undefined) {
		return exitResult({ ...left, removed: false, kept: "Volt could not confirm this conversation created it" });
	}
	return exitResult({ ...left, ...(await cleanUp(host, params, current, worktreeRoot)) });
}

export function createWorktreeToolDefinition(
	options?: WorktreeToolOptions,
): ToolDefinition<typeof worktreeSchema, WorktreeToolDetails> {
	return {
		name: "worktree",
		label: "worktree",
		description:
			"Move this conversation's work into a Git worktree of the same repository, or back to where it started. enter takes path (an existing worktree) or creates a new managed worktree (name, branch, baseRef; needs the volt daemon). After enter, relative paths, bash commands, Git status, and language servers use the worktree; project instructions, settings, permissions, extensions, and trust stay with the starting directory. exit moves back and removes the managed worktrees this conversation created that are clean, unless keep is set.",
		promptSnippet: "Move this conversation's work into a Git worktree and back",
		promptGuidelines: [
			"To work in a separate Git worktree, use worktree enter (with path for an existing one) instead of git worktree add followed by cd prefixes on every command; after enter, relative paths and bash run in the worktree.",
			"Use worktree exit when the work in the worktree is done; the clean managed worktrees this conversation created are removed, and anything with changes is kept.",
			"Call worktree on its own, with no other tool calls in the same message; continue in the next message once it moved the conversation.",
		],
		parameters: worktreeSchema,
		present: presentWorktree,
		// It replaces the cwd-bound tools and language servers that sibling calls would otherwise hold while it runs.
		executionMode: "sequential",
		async execute(_toolCallId, params, signal): Promise<AgentToolResult<WorktreeToolDetails>> {
			if (signal?.aborted) throw new Error("Operation aborted");
			const host = options?.host;
			if (host === undefined) throw new Error("Worktree moves need a conversation that runs its tools.");
			return params.action === "enter" ? await enter(host, params) : await exit(host, params);
		},
	};
}

/**
 * Why a `worktree` call in `assistantMessage` may not run, or undefined when
 * it may: every call of a message runs with the tools of the request that
 * produced it, so a sibling would still work where the conversation was.
 */
export function worktreeCallConflict(assistantMessage: AssistantMessage): string | undefined {
	const calls = assistantMessage.content.filter((content) => content.type === "toolCall");
	if (calls.length <= 1) return undefined;
	return "worktree must be the only tool call in its message: the other calls in it still run in the directory the conversation works in now. Call worktree on its own, then continue in the next message.";
}

export function createWorktreeTool(
	options?: WorktreeToolOptions,
): AgentTool<typeof worktreeSchema, WorktreeToolDetails> {
	return wrapToolDefinition(createWorktreeToolDefinition(options));
}

/**
 * `definition` (edit or write) warning, while the conversation works in the
 * worktree at `worktreeRoot`, when a call changed a file of the home
 * checkout instead: work meant for the worktree that landed where other
 * sessions work. Unchanged at home.
 */
export function warnOnHomeCheckoutWrites<T extends ToolDefinition<any, any>>(
	definition: T,
	options: {
		workDirectory: string;
		homeDirectory: string;
		worktreeRoot: string | undefined;
		/** The shell `definition` resolves paths with (see `ToolPathShell`). */
		shellPath: string | undefined;
	},
): T {
	const { workDirectory, worktreeRoot } = options;
	if (worktreeRoot === undefined) return definition;
	const homeRoot = discoverGitWorktree(options.homeDirectory)?.worktreeRoot;
	if (homeRoot === undefined || samePath(homeRoot, worktreeRoot)) return definition;
	const execute = definition.execute.bind(definition);
	return {
		...definition,
		async execute(toolCallId, params, ...rest) {
			const result = await execute(toolCallId, params, ...rest);
			const path = isRecord(params) && typeof params.path === "string" ? params.path : undefined;
			if (path === undefined) return result;
			const absolute = resolveToCwd(path, workDirectory, { shellPath: options.shellPath });
			if (!isPathInside(resolve(homeRoot), absolute) || isPathInside(resolve(worktreeRoot), absolute)) return result;
			const warning = `Warning: ${absolute} is in the checkout this conversation started in (${homeRoot}), not in the worktree it works in (${worktreeRoot}). Make the change in the worktree unless the home checkout was meant.`;
			return { ...result, content: [...result.content, { type: "text", text: warning }] };
		},
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
