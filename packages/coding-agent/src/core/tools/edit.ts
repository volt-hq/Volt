import type { AgentTool } from "@hansjm10/volt-agent-core";
import { constants } from "fs";
import { access as fsAccess, readFile as fsReadFile, writeFile as fsWriteFile } from "fs/promises";
import { type Static, Type } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";
import type { LspOperationMetadata } from "../lsp/outcome.ts";
import {
	collectToolDiagnostics,
	PENDING_DIAGNOSTICS_TEXT,
	type ToolDiagnosticsDeferral,
	type ToolDiagnosticsProvider,
} from "./diagnostics-provider.ts";
import {
	applyEditsToNormalizedContent,
	detectLineEnding,
	type Edit,
	generateDiffString,
	generateUnifiedPatch,
	normalizeToLF,
	restoreLineEndings,
	stripBom,
} from "./edit-diff.ts";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { resolveToCwd, type ToolPathShell } from "./path-utils.ts";
import { presentEdit } from "./presenters.ts";
import { replaceFileContents, type WriteConfinement, withConfinedFile } from "./scratch-write.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const replaceEditSchema = Type.Object(
	{
		oldText: Type.String({
			description:
				"Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.",
		}),
		newText: Type.String({ description: "Replacement text for this targeted edit." }),
	},
	{ additionalProperties: false },
);

const editSchema = Type.Object(
	{
		path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
		edits: Type.Array(replaceEditSchema, {
			description:
				"One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
		}),
	},
	{ additionalProperties: false },
);

export type EditToolInput = Static<typeof editSchema>;
type LegacyEditToolInput = EditToolInput & {
	oldText?: unknown;
	newText?: unknown;
};

export interface EditToolDetails {
	lsp?: LspOperationMetadata;
	/** Display-oriented diff of the changes made */
	diff: string;
	/** Standard unified patch of the changes made */
	patch: string;
	/** Line number of the first change in the new file (for editor navigation) */
	firstChangedLine?: number;
	/** Formatted diagnostics collected after the edit (e.g. from LSP) */
	diagnostics?: string;
}

/**
 * Pluggable operations for the edit tool.
 * Override these to delegate file editing to remote systems (for example SSH).
 */
export interface EditOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/** Write content to a file */
	writeFile: (absolutePath: string, content: string) => Promise<void>;
	/** Check if file is readable and writable (throw if not) */
	access: (absolutePath: string) => Promise<void>;
}

const defaultEditOperations: EditOperations = {
	readFile: (path) => fsReadFile(path),
	writeFile: (path, content) => fsWriteFile(path, content, "utf-8"),
	access: (path) => fsAccess(path, constants.R_OK | constants.W_OK),
};

export interface EditToolOptions {
	/** Custom operations for file editing. Default: local filesystem */
	operations?: EditOperations;
	/** Optional post-edit diagnostics provider (e.g. LSP). Failures are ignored. */
	diagnosticsProvider?: ToolDiagnosticsProvider;
	/** Where checks that outlive the inline wait report; without one, the result waits for the whole check. */
	diagnosticsDeferral?: ToolDiagnosticsDeferral;
	/** The bash tool's shell, whose POSIX absolute paths this tool resolves the same way (see `ToolPathShell`). Default: the default shell */
	shellPath?: string;
	/**
	 * Where edits are confined now, checked as each edit runs (see `withConfinedFile`); undefined permits any path.
	 * Confined edits use the local file system, so it cannot be combined with custom `operations`.
	 */
	writeConfinement?: () => WriteConfinement | undefined;
}

function isEditLikeItem(item: unknown): item is Edit {
	return (
		typeof item === "object" &&
		item !== null &&
		typeof (item as Edit).oldText === "string" &&
		typeof (item as Edit).newText === "string"
	);
}

function prepareEditArguments(input: unknown): EditToolInput {
	if (!input || typeof input !== "object") {
		return input as EditToolInput;
	}

	const args = input as Record<string, unknown>;

	// Some models (Opus 4.6, GLM-5.1) send edits as a JSON string instead of an array
	if (typeof args.edits === "string") {
		try {
			const parsed = JSON.parse(args.edits);
			if (Array.isArray(parsed)) args.edits = parsed;
		} catch {}
	}

	// Some models emit junk extra keys in edit items (e.g. newText2, endOfEditText)
	// when generating long JSON tool calls. Strip unknown keys from items that have
	// valid oldText/newText so the whole call is not rejected by schema validation.
	if (Array.isArray(args.edits)) {
		const hasJunkKeys = args.edits.some((item) => isEditLikeItem(item) && Object.keys(item).length > 2);
		if (hasJunkKeys) {
			args.edits = args.edits.map((item) =>
				isEditLikeItem(item) ? { oldText: item.oldText, newText: item.newText } : item,
			);
		}
	}

	const legacy = args as LegacyEditToolInput;
	if (typeof legacy.oldText !== "string" || typeof legacy.newText !== "string") {
		return args as EditToolInput;
	}

	const edits = Array.isArray(legacy.edits) ? [...legacy.edits] : [];
	edits.push({ oldText: legacy.oldText, newText: legacy.newText });
	const { oldText: _oldText, newText: _newText, ...rest } = legacy;
	return { ...rest, edits } as EditToolInput;
}

function validateEditInput(input: EditToolInput): { path: string; edits: Edit[] } {
	if (!Array.isArray(input.edits) || input.edits.length === 0) {
		throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
	}
	return { path: input.path, edits: input.edits };
}

export function createEditToolDefinition(
	cwd: string,
	options?: EditToolOptions,
): ToolDefinition<typeof editSchema, EditToolDetails | undefined> {
	if (options?.operations && options.writeConfinement) {
		throw new Error("Edit confinement requires the local file system operations");
	}
	const ops = options?.operations ?? defaultEditOperations;
	const shell: ToolPathShell = { shellPath: options?.shellPath };
	return {
		name: "edit",
		label: "edit",
		description:
			"Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.",
		promptSnippet:
			"Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
		promptGuidelines: [
			"Use edit for precise changes (edits[].oldText must match exactly)",
			"When changing multiple separate locations in one file, use one edit call with multiple entries in edits[] instead of multiple edit calls",
			"Each edits[].oldText is matched against the original file, not after earlier edits are applied. Do not emit overlapping or nested edits. Merge nearby changes into one edit.",
			"Keep edits[].oldText as small as possible while still being unique in the file. Do not pad with large unchanged regions.",
		],
		parameters: editSchema,
		prepareArguments: prepareEditArguments,
		async execute(toolCallId, input: EditToolInput, signal?: AbortSignal, _onUpdate?, _ctx?, origin?) {
			const { path, edits } = validateEditInput(input);
			const absolutePath = resolveToCwd(path, cwd, shell);

			return withFileMutationQueue(absolutePath, async () => {
				// Do not reject from an abort event listener here: that would release the
				// mutation queue while an in-flight filesystem operation may still finish.
				// Checking signal.aborted after each await observes the same aborts while
				// keeping the queue locked until the current operation has settled.
				const throwIfAborted = (): void => {
					if (signal?.aborted) throw new Error("Operation aborted");
				};

				throwIfAborted();

				const couldNotEdit = (error: unknown): Error => {
					const errorMessage =
						error instanceof Error && "code" in error ? `Error code: ${error.code}` : String(error);
					return new Error(`Could not edit file: ${path}. ${errorMessage}.`);
				};
				const applyEdits = async (read: () => Promise<Buffer>, write: (content: string) => Promise<void>) => {
					// Read the file.
					const buffer = await read();
					const rawContent = buffer.toString("utf-8");
					throwIfAborted();

					// Strip BOM before matching. The model will not include an invisible BOM in oldText.
					const { bom, text: content } = stripBom(rawContent);
					const originalEnding = detectLineEnding(content);
					const normalizedContent = normalizeToLF(content);
					const { baseContent, newContent } = applyEditsToNormalizedContent(normalizedContent, edits, path);
					throwIfAborted();

					const finalContent = bom + restoreLineEndings(newContent, originalEnding);
					await write(finalContent);
					throwIfAborted();
					return { rawContent, baseContent, newContent, finalContent };
				};

				const confinement = options?.writeConfinement?.();
				let outcome: Awaited<ReturnType<typeof applyEdits>>;
				if (confinement) {
					// The read and the write go through one handle, so they see the same checked file.
					outcome = await withConfinedFile(absolutePath, confinement, { create: false }, (file) =>
						applyEdits(
							() => file.readFile(),
							(finalContent) => replaceFileContents(file, finalContent),
						),
					).catch((error: unknown) => {
						throwIfAborted();
						throw (error as NodeJS.ErrnoException).code === "ENOENT" ? couldNotEdit(error) : error;
					});
				} else {
					// Check if file exists.
					try {
						await ops.access(absolutePath);
					} catch (error: unknown) {
						throwIfAborted();
						throw couldNotEdit(error);
					}
					throwIfAborted();
					outcome = await applyEdits(
						() => ops.readFile(absolutePath),
						(finalContent) => ops.writeFile(absolutePath, finalContent),
					);
				}
				const { rawContent, baseContent, newContent, finalContent } = outcome;

				const { diagnostics, lsp, pending } = await collectToolDiagnostics(
					options?.diagnosticsProvider,
					absolutePath,
					finalContent,
					{
						trigger: "edit",
						before: { kind: "file", content: rawContent },
						signal,
						toolCallId,
						origin,
						path,
						deferral: options?.diagnosticsDeferral,
					},
				);

				const diffResult = generateDiffString(baseContent, newContent);
				const patch = generateUnifiedPatch(path, baseContent, newContent);
				return {
					content: [
						{
							type: "text",
							text: `Successfully replaced ${edits.length} block(s) in ${path}.`,
						},
						...(diagnostics ? [{ type: "text" as const, text: `Diagnostics:\n${diagnostics}` }] : []),
						...(pending ? [{ type: "text" as const, text: PENDING_DIAGNOSTICS_TEXT }] : []),
					],
					details: {
						lsp,
						diff: diffResult.diff,
						patch,
						firstChangedLine: diffResult.firstChangedLine,
						...(diagnostics === undefined ? {} : { diagnostics }),
					},
				};
			});
		},
		present: presentEdit,
	};
}

export function createEditTool(
	cwd: string,
	options?: EditToolOptions,
): AgentTool<typeof editSchema, EditToolDetails | undefined> {
	return wrapToolDefinition(createEditToolDefinition(cwd, options));
}
