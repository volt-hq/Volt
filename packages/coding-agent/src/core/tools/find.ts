import { createInterface } from "node:readline";
import type { AgentTool } from "@hansjm10/volt-agent-core";
import path from "path";
import { type Static, Type } from "typebox";
import { spawnProcess } from "../../utils/child-process.ts";
import { ensureTool, getToolPath } from "../../utils/tools-manager.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { pathExists, resolveToCwd, type ToolPathShell } from "./path-utils.ts";
import { presentFind } from "./query-presenters.ts";
import { getRepositoryObservationContext, RepositoryObservationError } from "./repository-observation.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, formatSize, type TruncationResult, truncateHead } from "./truncate.ts";

function toPosixPath(value: string): string {
	return value.replace(/\\/g, "/");
}

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globPatternToRegExp(pattern: string): RegExp {
	const normalized = toPosixPath(pattern);
	let source = "^";
	let index = 0;
	while (index < normalized.length) {
		const char = normalized[index];
		const next = normalized[index + 1];
		if (char === "*" && next === "*") {
			const afterGlobstar = normalized[index + 2];
			if (afterGlobstar === "/") {
				source += "(?:.*/)?";
				index += 3;
			} else {
				source += ".*";
				index += 2;
			}
			continue;
		}
		if (char === "*") {
			source += "[^/]*";
			index += 1;
			continue;
		}
		if (char === "?") {
			source += "[^/]";
			index += 1;
			continue;
		}
		source += escapeRegex(char ?? "");
		index += 1;
	}
	return new RegExp(`${source}$`, "s");
}

function basenameGlob(pattern: string): string {
	const normalized = toPosixPath(pattern).replace(/\/+$/, "");
	const slashIndex = normalized.lastIndexOf("/");
	const basename = slashIndex === -1 ? normalized : normalized.slice(slashIndex + 1);
	return basename && basename !== "**" ? basename : "*";
}

const findSchema = Type.Object({
	pattern: Type.String({
		description: "Glob pattern to match files, e.g. '*.ts', '**/*.json', or 'src/**/*.spec.ts'",
	}),
	path: Type.Optional(Type.String({ description: "Directory to search in (default: current directory)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of results (default: 1000)" })),
});

export type FindToolInput = Static<typeof findSchema>;

const DEFAULT_LIMIT = 1000;

export interface FindToolDetails {
	truncation?: TruncationResult;
	resultLimitReached?: number;
}

/**
 * Pluggable operations for the find tool.
 * Override these to delegate file search to remote systems (for example SSH).
 */
export interface FindOperations {
	/** Check if path exists */
	exists: (absolutePath: string) => Promise<boolean> | boolean;
	/** Find files matching glob pattern. Returns relative or absolute paths. */
	glob: (pattern: string, cwd: string, options: { ignore: string[]; limit: number }) => Promise<string[]> | string[];
}

const defaultFindOperations: FindOperations = {
	exists: pathExists,
	// This is a placeholder. Actual fd execution happens in execute() when no custom glob is provided.
	glob: () => [],
};

export interface FindToolOptions {
	/** Custom operations for find. Default: local filesystem plus fd */
	operations?: FindOperations;
	/** The bash tool's shell, whose POSIX absolute paths this tool resolves the same way (see `ToolPathShell`). Default: the default shell */
	shellPath?: string;
}

export function createFindToolDefinition(
	cwd: string,
	options?: FindToolOptions,
): ToolDefinition<typeof findSchema, FindToolDetails | undefined> {
	const customOps = options?.operations;
	const shell: ToolPathShell = { shellPath: options?.shellPath };
	return {
		name: "find",
		label: "find",
		description: `Search for files by glob pattern. Returns matching file paths relative to the search directory. Respects .gitignore. Output is truncated to ${DEFAULT_LIMIT} results or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first).`,
		promptSnippet: "Find files by glob pattern (respects .gitignore)",
		parameters: findSchema,
		present: presentFind,
		async execute(
			_toolCallId,
			{ pattern, path: searchDir, limit }: { pattern: string; path?: string; limit?: number },
			signal?: AbortSignal,
			_onUpdate?,
			_ctx?,
		) {
			const observation = getRepositoryObservationContext();
			return new Promise((resolve, reject) => {
				if (signal?.aborted) {
					reject(new Error("Operation aborted"));
					return;
				}

				let settled = false;
				let stopChild: (() => void) | undefined;
				const settle = (fn: () => void) => {
					if (settled) return;
					settled = true;
					signal?.removeEventListener("abort", onAbort);
					stopChild = undefined;
					fn();
				};
				const onAbort = () => {
					stopChild?.();
					// Managed calls remain pending until the producer has actually stopped.
					if (!observation) settle(() => reject(new Error("Operation aborted")));
				};
				signal?.addEventListener("abort", onAbort, { once: true });

				(async () => {
					try {
						const searchPath = resolveToCwd(searchDir || ".", cwd, shell);
						const effectiveLimit = limit ?? DEFAULT_LIMIT;
						const ops = customOps ?? defaultFindOperations;

						// If custom operations provide glob(), use that instead of fd.
						if (customOps?.glob) {
							const exists = await ops.exists(searchPath);
							if (signal?.aborted) {
								settle(() => reject(new Error("Operation aborted")));
								return;
							}
							if (!exists) {
								settle(() => reject(new Error(`Path not found: ${searchPath}`)));
								return;
							}
							const results = await ops.glob(pattern, searchPath, {
								ignore: ["**/node_modules/**", "**/.git/**"],
								limit: effectiveLimit,
							});
							if (signal?.aborted) {
								settle(() => reject(new Error("Operation aborted")));
								return;
							}
							if (results.length === 0) {
								observation?.capture({ kind: "find", paths: [], truncated: false });
								settle(() => resolve({ content: [{ type: "text", text: "No files found matching pattern" }] }));
								return;
							}

							// Relativize paths against the search root for stable output.
							const relativized = results.map((p) => {
								if (p.startsWith(searchPath)) return toPosixPath(p.slice(searchPath.length + 1));
								return toPosixPath(path.relative(searchPath, p));
							});
							const resultLimitReached = relativized.length >= effectiveLimit;
							const rawOutput = relativized.join("\n");
							const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
							observation?.capture({
								kind: "find",
								paths: results.map((entry) => path.resolve(searchPath, entry)),
								truncated: resultLimitReached || truncation.truncated,
							});
							let resultOutput = truncation.content;
							const details: FindToolDetails = {};
							const notices: string[] = [];
							if (resultLimitReached) {
								notices.push(`${effectiveLimit} results limit reached`);
								details.resultLimitReached = effectiveLimit;
							}
							if (truncation.truncated) {
								notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
								details.truncation = truncation;
							}
							if (notices.length > 0) {
								resultOutput += `\n\n[${notices.join(". ")}]`;
							}
							settle(() =>
								resolve({
									content: [{ type: "text", text: resultOutput }],
									...(Object.keys(details).length > 0 ? { details } : {}),
								}),
							);
							return;
						}

						// Default implementation uses fd.
						// ensureTool's boolean controls logging, not installation. Managed reads only look up tools.
						const fdPath = observation ? getToolPath("fd") : await ensureTool("fd", true);
						if (signal?.aborted) {
							settle(() => reject(new Error("Operation aborted")));
							return;
						}
						if (!fdPath) {
							settle(() =>
								reject(
									observation
										? new RepositoryObservationError(
												"unavailable",
												"backend_unavailable",
												"fd is not available",
											)
										: new Error("fd is not available and could not be downloaded"),
								),
							);
							return;
						}

						// Build fd arguments. --no-require-git makes fd apply hierarchical .gitignore
						// semantics whether or not the search path is inside a git repository, without
						// leaking sibling-directory rules the way --ignore-file (a global source) would.
						const patternUsesPath = toPosixPath(pattern).includes("/");
						const pathPatternFilter = patternUsesPath ? globPatternToRegExp(pattern) : undefined;
						const args: string[] = ["--glob", "--color=never", "--hidden", "--no-require-git"];
						const goalPaths: string[] | undefined = observation?.captureGoalQuery ? [] : undefined;
						// fd can skip unreadable directories and still exit successfully.
						if (goalPaths) args.push("--show-errors", "--print0");
						if (!patternUsesPath) {
							args.push("--max-results", String(effectiveLimit));
						}
						args.push("--", patternUsesPath ? basenameGlob(pattern) : pattern, searchPath);

						const child = spawnProcess(fdPath, args, { stdio: ["ignore", "pipe", "pipe"] });
						const rl = goalPaths ? undefined : createInterface({ input: child.stdout });
						let stderr = "";
						let childError: Error | undefined;
						const normalizedSearchPath = toPosixPath(searchPath).replace(/\/+$/, "");
						const relativized: string[] = [];
						let printed = false;
						let resultLimitReached = false;
						let stopRequested = false;

						stopChild = () => {
							if (!child.killed && !stopRequested) {
								stopRequested = true;
								child.kill();
							}
						};

						const cleanup = () => {
							rl?.close();
						};

						child.stderr?.on("data", (chunk) => {
							stderr += chunk.toString();
						});

						const acceptPath = (entry: string | Buffer) => {
							printed = true;
							if (resultLimitReached) return;
							const line = entry.toString().trim();
							if (!line) return;
							const hadTrailingSlash = line.endsWith("/") || line.endsWith("\\");
							const normalizedLine = toPosixPath(line);
							let relativePath = normalizedLine;
							if (normalizedLine.startsWith(`${normalizedSearchPath}/`)) {
								relativePath = normalizedLine.slice(normalizedSearchPath.length + 1);
							} else {
								relativePath = toPosixPath(path.relative(searchPath, line));
							}
							if (hadTrailingSlash && !relativePath.endsWith("/")) relativePath += "/";
							if (pathPatternFilter && !pathPatternFilter.test(relativePath)) return;
							if (relativized.length >= effectiveLimit) {
								// More than asked for: stop fd. Its close event still settles the call.
								resultLimitReached = true;
								stopChild?.();
								return;
							}
							// Hash only accepted entries, retaining the original bytes and directory suffix.
							if (Buffer.isBuffer(entry)) goalPaths?.push(entry.toString("base64"));
							relativized.push(relativePath);
						};

						let pending: Buffer | undefined;
						if (rl) rl.on("line", acceptPath);
						else {
							// Names may contain CR or LF. Split goal results on NUL before decoding for display.
							child.stdout.on("data", (chunk: Buffer) => {
								const data = pending ? Buffer.concat([pending, chunk]) : chunk;
								let start = 0;
								for (let end = data.indexOf(0); end !== -1; end = data.indexOf(0, start)) {
									acceptPath(data.subarray(start, end));
									start = end + 1;
								}
								pending = start < data.length ? data.subarray(start) : undefined;
							});
						}

						child.on("error", (error) => {
							childError = new Error(`Failed to run fd: ${error.message}`);
							if (observation) {
								stopChild?.();
								return; // Node emits close after spawn errors too; retain ownership until then.
							}
							cleanup();
							settle(() => reject(childError));
						});

						child.on("close", (code) => {
							cleanup();
							if (signal?.aborted) {
								settle(() => reject(new Error("Operation aborted")));
								return;
							}
							if (childError) {
								settle(() => reject(childError));
								return;
							}
							if (code !== 0) {
								const errorMsg = stderr.trim() || `fd exited with code ${code}`;
								if (!printed) {
									settle(() => reject(new Error(errorMsg)));
									return;
								}
							}

							const incomplete =
								code !== 0 || pending !== undefined || (goalPaths !== undefined && stderr.length > 0);
							if (relativized.length === 0) {
								if (goalPaths && !incomplete && !resultLimitReached) observation?.captureGoalQuery?.(goalPaths);
								observation?.capture({ kind: "find", paths: [], truncated: incomplete });
								settle(() => resolve({ content: [{ type: "text", text: "No files found matching pattern" }] }));
								return;
							}
							if (!patternUsesPath && relativized.length >= effectiveLimit) resultLimitReached = true;
							const rawOutput = relativized.join("\n");
							const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
							const truncated = resultLimitReached || truncation.truncated || incomplete;
							if (goalPaths && !truncated) observation?.captureGoalQuery?.(goalPaths);
							observation?.capture({
								kind: "find",
								paths: relativized.map((entry) => path.resolve(searchPath, entry)),
								truncated,
							});
							let resultOutput = truncation.content;
							const details: FindToolDetails = {};
							const notices: string[] = [];
							if (resultLimitReached) {
								notices.push(
									`${effectiveLimit} results limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`,
								);
								details.resultLimitReached = effectiveLimit;
							}
							if (truncation.truncated) {
								notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
								details.truncation = truncation;
							}
							if (notices.length > 0) {
								resultOutput += `\n\n[${notices.join(". ")}]`;
							}
							settle(() =>
								resolve({
									content: [{ type: "text", text: resultOutput }],
									...(Object.keys(details).length > 0 ? { details } : {}),
								}),
							);
						});
						if (observation && signal?.aborted) stopChild();
					} catch (e) {
						if (signal?.aborted) {
							settle(() => reject(new Error("Operation aborted")));
							return;
						}
						const error = e instanceof Error ? e : new Error(String(e));
						settle(() => reject(error));
					}
				})();
			});
		},
	};
}

export function createFindTool(
	cwd: string,
	options?: FindToolOptions,
): AgentTool<typeof findSchema, FindToolDetails | undefined> {
	return wrapToolDefinition(createFindToolDefinition(cwd, options));
}
