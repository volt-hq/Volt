import { AsyncLocalStorage } from "node:async_hooks";
import { constants } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import type { AgentTool, AgentToolResult } from "@hansjm10/volt-agent-core";
import { spawn } from "child_process";
import { type Static, Type } from "typebox";
import { waitForChildProcess } from "../../utils/child-process.ts";
import {
	getShellConfig,
	getShellEnv,
	terminateProcessTree,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../../utils/shell.ts";
import { getShellPathMapping } from "../../utils/shell-paths.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { getSystemTempDirectory, VOLT_SYSTEM_TEMP_DIR_ENV } from "../session-scratch.ts";
import { createBackgroundCleanupReceipt } from "./background-cleanup.ts";
import { OutputAccumulator } from "./output-accumulator.ts";
import { presentBash } from "./presenters.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult } from "./truncate.ts";

/**
 * Seconds of silence after which a command the call waits for is presumed hung.
 * The call stops waiting then: the command moves to a background job when one
 * can take it, or is killed. A command a job already runs is never stopped for
 * silence; its timeout bounds it.
 *
 * A wall-clock limit is a poor hang detector: it has to be set higher than the
 * command's legitimate runtime, so the gap between "hung" and "killed" is pure
 * dead time. Silence is the signal that actually distinguishes a hung command
 * from a slow one, and it does not require guessing how long the work takes.
 *
 * Sized against gemini-cli's `tools.shell.inactivityTimeout`, which also
 * defaults to 300s. Plenty of legitimate commands (dependency installs, release
 * builds) go quiet for minutes at a time, and a false kill costs more than a
 * slower detection.
 */
const DEFAULT_STALL_TIMEOUT_SECONDS = 300;

/** Upper bound applied to explicitly requested timeouts. */
const MAX_TIMEOUT_SECONDS = 3600;

/**
 * Called when a command went silent for its stall deadline, with its wall-clock
 * timeout in seconds, if any. Resolves whether a background job runs it from
 * then on: a foreground command moves into one, and a job's command stays. A
 * command that no job runs is killed as hung.
 */
export type BashStallMove = (silentSeconds: number, timeoutSeconds: number | undefined) => Promise<boolean>;

const stallMoveContext = new AsyncLocalStorage<BashStallMove>();

/** Run a bash execution whose stall deadline asks `move` whether a job keeps it, instead of killing it. */
export function withBashStallMove<T>(move: BashStallMove, execute: () => Promise<T>): Promise<T> {
	return stallMoveContext.run(move, execute);
}

/** What the bash tool runs and returns, shared by its description with and without background jobs. */
const BASH_OUTPUT_DESCRIPTION = `Execute a bash command in the current working directory. Returns stdout and stderr. Output is truncated to the last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first); if truncated, the full output is saved to a temp file. Do not pipe output through tail, head, or sort just to shorten it: they print nothing until the command exits, so a long command looks silent.`;

/** The bash description when a silent foreground command can move to a background job; the jobs wrapper uses it instead of the tool's own. */
export const BASH_JOBS_DESCRIPTION = `${BASH_OUTPUT_DESCRIPTION} When a command the call waits for produces no output for its stallTimeout (${DEFAULT_STALL_TIMEOUT_SECONDS}s by default), the call stops waiting: the command keeps running as a background job and the result names it, or, when no job can take it, it is killed as hung. Silence never stops a command running as a job, whether it moved there or started with background: true; only its timeout, a cancellation, or the end of the session does, so give a command that could hang without output a timeout.`;

/** The bash `timeout` parameter when a command can run as a background job; the jobs wrapper uses it instead of the tool's own. */
export const bashJobsTimeoutParameter = Type.Optional(
	Type.Number({
		description: `Overall wall-clock limit in seconds (max ${MAX_TIMEOUT_SECONDS}); the command is killed when it passes. The call does not need it to stop waiting on a hang, since silence ends the wait (see stallTimeout), but it is the only automatic limit on a command running as a background job, including one that moved there after going silent.`,
	}),
);

/** What the `description` parameter is for, whether or not every call must give one. */
const DESCRIPTION_PARAMETER_TEXT =
	'User-facing description of what the command does, in at most 10 words (e.g. "Check daemon status and the installed volt version"). Shown as the call\'s one-line title above the command.';

const bashSchema = Type.Object({
	command: Type.String({ description: "Bash command to execute" }),
	timeout: Type.Optional(
		Type.Number({
			description: `Overall wall-clock limit in seconds (max ${MAX_TIMEOUT_SECONDS}); the command is killed when it passes. A call that waits for the command does not need it to protect against hangs: silence is detected separately (see stallTimeout).`,
		}),
	),
	stallTimeout: Type.Optional(
		Type.Number({
			description: `Seconds without output before a command the call waits for is presumed hung (default ${DEFAULT_STALL_TIMEOUT_SECONDS}, max ${MAX_TIMEOUT_SECONDS}, 0 disables). Raise this only for commands that are legitimately silent for long stretches.`,
		}),
	),
	description: Type.Optional(
		Type.String({
			description: `${DESCRIPTION_PARAMETER_TEXT} Omit it for commands whose purpose is obvious, such as ls or cat.`,
		}),
	),
});

/**
 * The bash parameters when every call must say what it does: the same
 * properties, with a JSON Schema that requires `description`. Arguments keep
 * the optional type, which a validated call only narrows.
 */
const bashSchemaRequiringDescription: typeof bashSchema = {
	...bashSchema,
	properties: {
		...bashSchema.properties,
		description: Type.Optional(Type.String({ description: DESCRIPTION_PARAMETER_TEXT })),
	},
	// The type lists the keys its properties require; the schema requires one more.
	required: [...bashSchema.required, "description"] as unknown as typeof bashSchema.required,
};

export type BashToolInput = Static<typeof bashSchema>;

/**
 * Normalize a caller-supplied timeout to a usable number of seconds.
 * Returns undefined for absent, non-finite, or non-positive values.
 */
function clampTimeoutSeconds(value: number | undefined): number | undefined {
	if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
	return Math.min(value, MAX_TIMEOUT_SECONDS);
}

/**
 * Resolve the silence deadline. Only an exact 0 disables it — a malformed or
 * negative value falls back to the default rather than silently switching the
 * safeguard off.
 */
function resolveStallSeconds(value: number | undefined): number {
	if (value === 0) return 0;
	if (value === undefined || !Number.isFinite(value) || value < 0) return DEFAULT_STALL_TIMEOUT_SECONDS;
	return Math.min(value, MAX_TIMEOUT_SECONDS);
}

export interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	/**
	 * The exit code of a command that ran to completion, or 128 plus the signal's number when a signal ended it.
	 * Null only when custom operations report no code. Absent when the command was aborted, timed out, or killed
	 * as hung.
	 */
	exitCode?: number | null;
	/** Set for a command that ran to completion without output; its text shows `BASH_NO_OUTPUT_TEXT` instead. */
	noOutput?: true;
}

/** The text the result shows for a command that printed nothing. */
const BASH_NO_OUTPUT_TEXT = "(no output)";

/** The status line appended to the output of a command that exited with a non-zero code. */
export function bashExitStatus(exitCode: number): string {
	return `Command exited with code ${exitCode}`;
}

/**
 * Pluggable operations for the bash tool.
 * Override these to delegate command execution to remote systems (for example SSH).
 */
export interface BashOperations {
	/**
	 * Execute a command and stream output.
	 * @param command The command to execute
	 * @param cwd Working directory
	 * @param options Execution options
	 * @returns Promise resolving to the exit code, or 128 plus the signal's number when a signal ended the command
	 * (null only from custom operations that have no code to report)
	 */
	exec: (
		command: string,
		cwd: string,
		options: {
			onData: (data: Buffer) => void;
			signal?: AbortSignal;
			timeout?: number;
			env?: NodeJS.ProcessEnv;
		},
	) => Promise<{ exitCode: number | null }>;
}

/**
 * Create bash operations using volt's built-in local shell execution backend.
 *
 * This is useful for extensions that intercept user_bash and still want volt's
 * standard local shell behavior while wrapping or rewriting commands.
 */
export function createLocalBashOperations(options?: { shellPath?: string }): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env }) => {
			const { shell, args } = getShellConfig(options?.shellPath);
			try {
				await fsAccess(cwd, constants.F_OK);
			} catch {
				throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
			}
			if (signal?.aborted) {
				throw new Error("aborted");
			}

			// An MSYS or Cygwin shell that starts with no other one running mounts `/tmp` at its TEMP for every such
			// process of the user while it lives, other terminals included. With a session's scratch directory, the shell
			// therefore starts with the user's TEMP and TMP and exports the scratch directory as them itself, for the
			// Windows programs it runs.
			const shellCommand =
				process.platform === "win32" && env?.VOLT_SCRATCH_DIR !== undefined
					? `export TMP="$VOLT_SCRATCH_DIR" TEMP="$VOLT_SCRATCH_DIR"\n${command}`
					: command;
			const child = spawn(shell, [...args, shellCommand], {
				cwd,
				detached: process.platform !== "win32",
				env: env ?? getShellEnv(),
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
			if (child.pid) trackDetachedChildPid(child.pid);
			const backgroundCleanup = createBackgroundCleanupReceipt();
			let timedOut = false;
			let timeoutHandle: NodeJS.Timeout | undefined;
			// Lets the teardown skip its SIGKILL escalation once the shell is gone,
			// so a recycled pid is never signalled.
			let exited = false;
			child.once("exit", () => {
				exited = true;
			});
			// The wall timeout and an abort can both fire; without this guard each
			// would run its own process-table sweep and signal rounds.
			let tornDown = false;
			const teardown = () => {
				if (tornDown || exited || !child.pid) return;
				tornDown = true;
				const termination = terminateProcessTree(child.pid, () => exited);
				if (backgroundCleanup) backgroundCleanup.track(termination);
				else void termination;
			};

			try {
				// Set timeout if provided.
				if (timeout !== undefined && timeout > 0) {
					timeoutHandle = setTimeout(() => {
						timedOut = true;
						teardown();
					}, timeout * 1000);
				}
				// Stream stdout and stderr.
				child.stdout?.on("data", onData);
				child.stderr?.on("data", onData);
				// Handle abort signal by killing the entire process tree.
				if (signal) {
					if (signal.aborted) teardown();
					else signal.addEventListener("abort", teardown, { once: true });
				}
				// Handle shell spawn errors and wait for the process to terminate without hanging
				// on inherited stdio handles held by detached descendants.
				const exitCode = await waitForChildProcess(child);
				if (signal?.aborted) {
					throw new Error("aborted");
				}
				if (timedOut) {
					throw new Error(`timeout:${timeout}`);
				}
				return { exitCode };
			} finally {
				if (child.pid) untrackDetachedChildPid(child.pid);
				if (timeoutHandle) clearTimeout(timeoutHandle);
				if (signal) signal.removeEventListener("abort", teardown);
				// Shell exit is not proof that descendants or taskkill have finished.
				// Foreground cancellation keeps its existing fast-return behavior.
				if (backgroundCleanup) await backgroundCleanup.join();
			}
		},
	};
}

export interface BashSpawnContext {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;

/**
 * The longest scratch directory exported as TMPDIR on macOS and Linux: the smallest Unix socket path limit (104
 * bytes, macOS) less room for a socket a program makes under it, such as `<mkdtemp dir>/<name>.sock`.
 */
const SCRATCH_TMPDIR_MAX_BYTES = 104 - 40;

/** A session's scratch directories, as the bash tool uses them. */
export interface BashScratchDirectories {
	/** Commands get it as VOLT_SCRATCH_DIR, and as TMPDIR, TMP, and TEMP unless too long for socket paths under it. */
	scratchDirectory: string;
	/** Where the full output of a truncated result goes. */
	outputDirectory: string;
}

function resolveSpawnContext(
	command: string,
	cwd: string,
	spawnHook: BashSpawnHook | undefined,
	scratch: BashScratchDirectories | undefined,
): BashSpawnContext {
	const env: NodeJS.ProcessEnv = { ...getShellEnv() };
	if (scratch) {
		env.VOLT_SCRATCH_DIR = scratch.scratchDirectory;
		// A Volt process the command runs resolves the scratch root from this, not from the TMPDIR below.
		env[VOLT_SYSTEM_TEMP_DIR_ENV] = getSystemTempDirectory();
		if (process.platform === "win32") {
			// The local shell exports TMP and TEMP itself (createLocalBashOperations), keeping its /tmp mount.
			env.TMPDIR = scratch.scratchDirectory;
		} else if (Buffer.byteLength(scratch.scratchDirectory, "utf8") <= SCRATCH_TMPDIR_MAX_BYTES) {
			// Otherwise commands keep the system temp directory, so the Unix sockets programs make there still bind.
			env.TMPDIR = scratch.scratchDirectory;
			env.TMP = scratch.scratchDirectory;
			env.TEMP = scratch.scratchDirectory;
		}
	}
	const baseContext: BashSpawnContext = { command, cwd, env };
	return spawnHook ? spawnHook(baseContext) : baseContext;
}

export interface BashToolOptions {
	/** Custom operations for command execution. Default: local shell */
	operations?: BashOperations;
	/** Command prefix prepended to every command (for example shell setup commands) */
	commandPrefix?: string;
	/** Optional explicit shell path from settings */
	shellPath?: string;
	/** Hook to adjust command, cwd, or env before execution */
	spawnHook?: BashSpawnHook;
	/** The session's scratch directories; without them commands keep the system temp directory. */
	scratch?: BashScratchDirectories;
	/** Whether every call must give a `description`, which titles its card. Default: true */
	requireDescription?: boolean;
}

const BASH_UPDATE_THROTTLE_MS = 100;

/** How bash asks for a description: of every call, or of calls whose command does not say what they do. */
const BASH_DESCRIPTION_GUIDELINES = {
	required:
		"Give every bash call a short description of what the command does; the user sees it as the call's title above the command.",
	optional:
		"Give bash a short description when the command's purpose is not obvious from the command alone (pipelines, multi-line scripts, builds, tests, git operations); the user sees it as the call's title above the command.",
};

/** For an MSYS shell, which silently rewrites a remote path such as `/tmp/x` into a local Windows path. */
const MSYS_PATH_CONVERSION_GUIDELINE =
	"bash is MSYS (Git Bash): it rewrites POSIX-looking arguments (/tmp/x, /) into Windows paths when it starts a Windows program. When a path is meant for another machine or container (ssh, scp, docker, kubectl, wsl), prefix that command with MSYS2_ARG_CONV_EXCL='*'; local paths in it then need Windows form, e.g. \"$(cygpath -w /tmp/x)\".";

export function createBashToolDefinition(
	cwd: string,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined> {
	const ops = options?.operations ?? createLocalBashOperations({ shellPath: options?.shellPath });
	const commandPrefix = options?.commandPrefix;
	const spawnHook = options?.spawnHook;
	const scratch = options?.scratch;
	const requireDescription = options?.requireDescription ?? true;
	const guidelines = [BASH_DESCRIPTION_GUIDELINES[requireDescription ? "required" : "optional"]];
	// Only the local shell's kind is known; probing it runs only on Windows, once per shell path and process.
	const msysShell = options?.operations === undefined && getShellPathMapping(options?.shellPath)?.kind === "msys";
	return {
		name: "bash",
		label: "bash",
		description: `${BASH_OUTPUT_DESCRIPTION} A command the call waits for is killed as hung after ${DEFAULT_STALL_TIMEOUT_SECONDS}s without output, so it does not need a large timeout to be safe.`,
		promptSnippet: "Execute bash commands (ls, grep, find, etc.)",
		promptGuidelines: msysShell ? [...guidelines, MSYS_PATH_CONVERSION_GUIDELINE] : guidelines,
		parameters: requireDescription ? bashSchemaRequiringDescription : bashSchema,
		async execute(
			_toolCallId,
			{ command, timeout, stallTimeout }: { command: string; timeout?: number; stallTimeout?: number },
			signal?: AbortSignal,
			onUpdate?,
			_ctx?,
		) {
			const wallTimeout = clampTimeoutSeconds(timeout);
			const stallSeconds = resolveStallSeconds(stallTimeout);
			const moveOnStall = stallMoveContext.getStore();
			const resolvedCommand = commandPrefix ? `${commandPrefix}\n${command}` : command;
			const spawnContext = resolveSpawnContext(resolvedCommand, cwd, spawnHook, scratch);
			const output = new OutputAccumulator({
				tempFilePrefix: "volt-bash",
				...(scratch === undefined ? {} : { tempDirectory: scratch.outputDirectory }),
			});
			let acceptingOutput = true;
			let updateTimer: NodeJS.Timeout | undefined;
			let updateDirty = false;
			let lastUpdateAt = 0;

			const emitOutputUpdate = () => {
				if (!onUpdate || !updateDirty) return;
				updateDirty = false;
				lastUpdateAt = Date.now();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				onUpdate({
					content: [{ type: "text", text: snapshot.content || "" }],
					details: {
						...(snapshot.truncation.truncated ? { truncation: snapshot.truncation } : {}),
						...(snapshot.fullOutputPath === undefined ? {} : { fullOutputPath: snapshot.fullOutputPath }),
					},
				});
			};

			const clearUpdateTimer = () => {
				if (updateTimer) {
					clearTimeout(updateTimer);
					updateTimer = undefined;
				}
			};

			const scheduleOutputUpdate = () => {
				if (!onUpdate) return;
				updateDirty = true;
				const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
				if (delay <= 0) {
					clearUpdateTimer();
					emitOutputUpdate();
					return;
				}
				updateTimer ??= setTimeout(() => {
					updateTimer = undefined;
					emitOutputUpdate();
				}, delay);
			};

			if (onUpdate) {
				onUpdate({ content: [] });
			}

			const stallController = new AbortController();
			// Latched when each cause fires. Re-reading signal.aborted in the catch
			// block instead would mislabel a stall as a plain abort whenever the run
			// is torn down between the kill and the error surfacing, hiding from the
			// model that the command hung — so it would retry the same hang.
			let abortCause: "stall" | "caller" | undefined;
			const markCallerAbort = () => {
				abortCause ??= "caller";
			};
			let stallTimer: NodeJS.Timeout | undefined;
			// A background job runs the command: silence no longer ends it.
			let moved = false;
			// A move is being decided: output meanwhile does not re-arm the deadline.
			let moving = false;

			const clearStallTimer = () => {
				if (stallTimer) {
					clearTimeout(stallTimer);
					stallTimer = undefined;
				}
			};

			// Re-armed on every chunk, so the deadline tracks silence rather than
			// total runtime: a command that keeps talking is never killed by it.
			const armStallTimer = () => {
				clearStallTimer();
				if (stallSeconds <= 0 || moved || moving) return;
				stallTimer = setTimeout(() => {
					stallTimer = undefined;
					void stalled();
				}, stallSeconds * 1000);
			};

			// The deadline passed: the command keeps running when a background job takes or has it, else it dies as hung.
			const stalled = async () => {
				if (moveOnStall) {
					moving = true;
					moved = await moveOnStall(stallSeconds, wallTimeout).catch(() => false);
					moving = false;
					if (moved) return;
				}
				abortCause ??= "stall";
				stallController.abort();
			};

			const handleData = (data: Buffer) => {
				armStallTimer();
				if (!acceptingOutput) return;
				output.append(data);
				scheduleOutputUpdate();
			};

			const finishOutput = async () => {
				acceptingOutput = false;
				output.finish();
				clearUpdateTimer();
				emitOutputUpdate();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				await output.closeTempFile();
				return snapshot;
			};

			const formatOutput = (snapshot: Awaited<ReturnType<typeof finishOutput>>, emptyText = BASH_NO_OUTPUT_TEXT) => {
				const truncation = snapshot.truncation;
				let text = snapshot.content || emptyText;
				let details: BashToolDetails | undefined;
				if (truncation.truncated) {
					details = {
						truncation,
						...(snapshot.fullOutputPath === undefined ? {} : { fullOutputPath: snapshot.fullOutputPath }),
					};
					const startLine = truncation.totalLines - truncation.outputLines + 1;
					const endLine = truncation.totalLines;
					if (truncation.lastLinePartial) {
						const lastLineSize = formatSize(output.getLastLineBytes());
						text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${endLine} (line is ${lastLineSize}). Full output: ${snapshot.fullOutputPath}]`;
					} else if (truncation.truncatedBy === "lines") {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. Full output: ${snapshot.fullOutputPath}]`;
					} else {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Full output: ${snapshot.fullOutputPath}]`;
					}
				}
				return { text, details };
			};

			// A command that ran and failed keeps its output's details, as one that succeeded does.
			const failure = (
				{ text, details }: ReturnType<typeof formatOutput>,
				status: string,
			): AgentToolResult<BashToolDetails | undefined> => ({
				content: [{ type: "text", text: `${text ? `${text}\n\n` : ""}${status}` }],
				...(details === undefined ? {} : { details }),
				isError: true,
			});

			try {
				let exitCode: number | null;
				try {
					armStallTimer();
					if (signal) {
						if (signal.aborted) markCallerAbort();
						else signal.addEventListener("abort", markCallerAbort, { once: true });
					}
					const execSignal = signal ? AbortSignal.any([signal, stallController.signal]) : stallController.signal;
					const result = await ops.exec(spawnContext.command, spawnContext.cwd, {
						onData: handleData,
						signal: execSignal,
						timeout: wallTimeout,
						env: spawnContext.env,
					});
					exitCode = result.exitCode;
				} catch (err) {
					const snapshot = await finishOutput();
					const output = formatOutput(snapshot, "");
					if (err instanceof Error && err.message === "aborted") {
						// Whichever cause fired first wins: a caller abort makes the
						// command fall silent as a side effect, and a stall kill can be
						// followed by a caller abort before this branch runs.
						if (abortCause === "stall") {
							return failure(
								output,
								`Command produced no output for ${stallSeconds} seconds and was killed as hung. If this command is legitimately silent for longer, pass a larger stallTimeout.`,
							);
						}
						return failure(output, "Command aborted");
					}
					if (err instanceof Error && err.message.startsWith("timeout:")) {
						const timeoutSecs = err.message.split(":")[1];
						return failure(output, `Command timed out after ${timeoutSecs} seconds`);
					}
					throw err;
				}

				const snapshot = await finishOutput();
				const output = formatOutput(snapshot);
				const details: BashToolDetails = {
					...output.details,
					exitCode,
					...(snapshot.content ? {} : { noOutput: true }),
				};
				if (exitCode !== 0 && exitCode !== null) {
					return failure({ text: output.text, details }, bashExitStatus(exitCode));
				}
				return { content: [{ type: "text", text: output.text }], details };
			} finally {
				clearUpdateTimer();
				clearStallTimer();
				signal?.removeEventListener("abort", markCallerAbort);
			}
		},
		present: presentBash,
	};
}

export function createBashTool(
	cwd: string,
	options?: BashToolOptions,
): AgentTool<typeof bashSchema, BashToolDetails | undefined> {
	return wrapToolDefinition(createBashToolDefinition(cwd, options));
}
