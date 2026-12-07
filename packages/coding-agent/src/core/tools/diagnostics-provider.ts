import { extname } from "node:path";
import { languageIdForExtension } from "../lsp/config.ts";
import {
	type LspOperationMetadata,
	type LspResult,
	lspErrorResult,
	lspOperationMetadata,
	lspResult,
} from "../lsp/outcome.ts";

/** The file before a mutation: its exact content, or absent when the mutation created it. */
export type ToolMutationBaseline = { kind: "file"; content: string } | { kind: "absent" };

/**
 * Provider interface for post-mutation file diagnostics (e.g. LSP).
 *
 * Implementations receive the absolute path, the exact content that was
 * written, and the file's state before the mutation (omitted when unknown), so
 * they can report only findings the mutation introduced. They return typed
 * collection evidence with optional display text. Every completed check is
 * recorded. Implementations must not fail the mutation; callers treat
 * diagnostics as best-effort.
 */
export interface ToolDiagnosticsProvider {
	getDiagnostics(
		absolutePath: string,
		content: string,
		before?: ToolMutationBaseline,
		signal?: AbortSignal,
	): Promise<LspResult>;
}

export async function collectToolDiagnostics(
	provider: ToolDiagnosticsProvider | undefined,
	absolutePath: string,
	content: string,
	before: ToolMutationBaseline | undefined,
	trigger: "edit" | "write",
	signal?: AbortSignal,
): Promise<{ diagnostics?: string; lsp: LspOperationMetadata }> {
	const startedAt = performance.now();
	let result: LspResult;
	try {
		result = provider
			? await provider.getDiagnostics(absolutePath, content, before, signal)
			: lspResult("skipped", "", { reason: "disabled" });
	} catch (error) {
		result = { ...lspErrorResult(error), text: "Diagnostics unavailable; file mutation succeeded." };
	}
	result.language ??= languageIdForExtension(extname(absolutePath));
	return {
		...(result.text ? { diagnostics: result.text } : {}),
		lsp: lspOperationMetadata(result, trigger, "diagnostics", startedAt),
	};
}
