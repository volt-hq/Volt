import type { AgentTool } from "@hansjm10/volt-agent-core";
import { mkdir as fsMkdir, readFile as fsReadFile, writeFile as fsWriteFile } from "fs/promises";
import { dirname } from "path";
import { type Static, Type } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";
import type { LspOperationMetadata } from "../lsp/outcome.ts";
import {
	collectToolDiagnostics,
	PENDING_DIAGNOSTICS_TEXT,
	type ToolDiagnosticsDeferral,
	type ToolDiagnosticsProvider,
	type ToolMutationBaseline,
} from "./diagnostics-provider.ts";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { resolveToCwd, type ToolPathShell } from "./path-utils.ts";
import { presentWrite } from "./presenters.ts";
import { replaceFileContents, type WriteConfinement, withConfinedFile } from "./scratch-write.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const writeSchema = Type.Object({
	path: Type.String({ description: "Path to the file to write (relative or absolute)" }),
	content: Type.String({ description: "Content to write to the file" }),
});

export type WriteToolInput = Static<typeof writeSchema>;

export interface WriteToolDetails {
	lsp?: LspOperationMetadata;
	/** Formatted diagnostics collected after the write (e.g. from LSP) */
	diagnostics?: string;
}

/**
 * Pluggable operations for the write tool.
 * Override these to delegate file writing to remote systems (for example SSH).
 */
export interface WriteOperations {
	/** Write content to a file */
	writeFile: (absolutePath: string, content: string) => Promise<void>;
	/** Create directory recursively */
	mkdir: (dir: string) => Promise<void>;
	/**
	 * Read the existing file before it is replaced, rejecting with code ENOENT when
	 * it does not exist. Lets diagnostics report only findings the write introduced;
	 * without it, every finding may be reported as new.
	 */
	readFile?: (absolutePath: string) => Promise<Buffer>;
}

const defaultWriteOperations: WriteOperations = {
	writeFile: (path, content) => fsWriteFile(path, content, "utf-8"),
	readFile: (path) => fsReadFile(path),
	mkdir: (dir) => fsMkdir(dir, { recursive: true }).then(() => {}),
};

export interface WriteToolOptions {
	/** Custom operations for file writing. Default: local filesystem */
	operations?: WriteOperations;
	/** Optional post-write diagnostics provider (e.g. LSP). Failures are ignored. */
	diagnosticsProvider?: ToolDiagnosticsProvider;
	/** Where checks that outlive the inline wait report; without one, the result waits for the whole check. */
	diagnosticsDeferral?: ToolDiagnosticsDeferral;
	/** The bash tool's shell, whose POSIX absolute paths this tool resolves the same way (see `ToolPathShell`). Default: the default shell */
	shellPath?: string;
	/**
	 * Where writes are confined now, checked as each write runs (see `withConfinedFile`); undefined permits any path.
	 * Confined writes use the local file system, so it cannot be combined with custom `operations`.
	 */
	writeConfinement?: () => WriteConfinement | undefined;
}

export function createWriteToolDefinition(
	cwd: string,
	options?: WriteToolOptions,
): ToolDefinition<typeof writeSchema, WriteToolDetails | undefined> {
	if (options?.operations && options.writeConfinement) {
		throw new Error("Write confinement requires the local file system operations");
	}
	const ops = options?.operations ?? defaultWriteOperations;
	const shell: ToolPathShell = { shellPath: options?.shellPath };
	return {
		name: "write",
		label: "write",
		description:
			"Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
		promptSnippet: "Create or overwrite files",
		promptGuidelines: ["Use write only for new files or complete rewrites."],
		parameters: writeSchema,
		async execute(
			toolCallId,
			{ path, content }: { path: string; content: string },
			signal?: AbortSignal,
			_onUpdate?,
			_ctx?,
			origin?,
		) {
			const absolutePath = resolveToCwd(path, cwd, shell);
			const dir = dirname(absolutePath);
			return withFileMutationQueue(absolutePath, async () => {
				// Do not reject from an abort event listener here: that would release the
				// mutation queue while an in-flight filesystem operation may still finish.
				// Checking signal.aborted after each await observes the same aborts while
				// keeping the queue locked until the current operation has settled.
				const throwIfAborted = (): void => {
					if (signal?.aborted) throw new Error("Operation aborted");
				};

				throwIfAborted();
				let before: ToolMutationBaseline | undefined;
				const confinement = options?.writeConfinement?.();
				if (confinement) {
					before = await withConfinedFile(
						absolutePath,
						confinement,
						{ create: true },
						async (file, { created }): Promise<ToolMutationBaseline | undefined> => {
							let previous: ToolMutationBaseline | undefined;
							if (options?.diagnosticsProvider) {
								previous = created
									? { kind: "absent" }
									: { kind: "file", content: (await file.readFile()).toString("utf-8") };
							}
							throwIfAborted();
							await replaceFileContents(file, content);
							return previous;
						},
					);
					throwIfAborted();
				} else {
					if (options?.diagnosticsProvider && ops.readFile) {
						try {
							before = { kind: "file", content: (await ops.readFile(absolutePath)).toString("utf-8") };
						} catch (error) {
							// Any other failure leaves the baseline unknown.
							if ((error as NodeJS.ErrnoException).code === "ENOENT") before = { kind: "absent" };
						}
						throwIfAborted();
					}
					// Create parent directories if needed.
					await ops.mkdir(dir);
					throwIfAborted();

					// Write the file contents.
					await ops.writeFile(absolutePath, content);
					throwIfAborted();
				}

				const { diagnostics, lsp, pending } = await collectToolDiagnostics(
					options?.diagnosticsProvider,
					absolutePath,
					content,
					{ trigger: "write", before, signal, toolCallId, origin, path, deferral: options?.diagnosticsDeferral },
				);

				return {
					content: [
						{ type: "text", text: `Successfully wrote ${content.length} bytes to ${path}` },
						...(diagnostics ? [{ type: "text" as const, text: `Diagnostics:\n${diagnostics}` }] : []),
						...(pending ? [{ type: "text" as const, text: PENDING_DIAGNOSTICS_TEXT }] : []),
					],
					details: { lsp, ...(diagnostics ? { diagnostics } : {}) },
				};
			});
		},
		present: presentWrite,
	};
}

export function createWriteTool(
	cwd: string,
	options?: WriteToolOptions,
): AgentTool<typeof writeSchema, WriteToolDetails | undefined> {
	return wrapToolDefinition(createWriteToolDefinition(cwd, options));
}
