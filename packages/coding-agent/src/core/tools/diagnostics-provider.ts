import { extname } from "node:path";
import type { ToolCallOrigin } from "@hansjm10/volt-agent-core";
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
	/** Make the findings of a report (`LspResult.reportId`) that was never shown reportable again. */
	retractReport?(reportId: number): void;
}

/** One check's display text and operation evidence. */
export interface ToolDiagnosticsReport {
	diagnostics?: string;
	lsp: LspOperationMetadata;
	/** Present when the report rendered findings: makes them reportable again if the report is never shown. */
	retract?: () => void;
}

/** A check that outlived the inline wait; `report` settles once it completes. */
export interface DeferredToolDiagnostics {
	readonly toolCallId: string;
	readonly origin?: ToolCallOrigin;
	readonly absolutePath: string;
	/** The path as the tool call named it. */
	readonly path: string;
	readonly trigger: "edit" | "write";
	/** The operationId of the tool result that reported the check pending. */
	readonly pendingOperationId: string;
	/** What `ToolDiagnosticsDeferral.supersede` returned when the check started. */
	readonly sequence: number;
	readonly report: Promise<ToolDiagnosticsReport>;
}

/**
 * Where checks that outlive the inline wait report. Without one, edit and
 * write wait for the whole check.
 */
export interface ToolDiagnosticsDeferral {
	/** How long a tool result waits for its check, in milliseconds. */
	inlineMs(): number;
	/**
	 * A check of `absolutePath` starts: reports of earlier checks of it not yet
	 * shown are withdrawn first, and earlier checks still running report nothing.
	 * Resolves to the check's sequence, passed back with `defer`.
	 */
	supersede(absolutePath: string): Promise<number>;
	/** Take over a check that outlived the inline wait. */
	defer(check: DeferredToolDiagnostics): void;
}

export interface CollectToolDiagnosticsOptions {
	trigger: "edit" | "write";
	/** The file before the mutation, when known. */
	before?: ToolMutationBaseline;
	signal?: AbortSignal;
	toolCallId: string;
	origin?: ToolCallOrigin;
	/** The path as the tool call named it. */
	path: string;
	deferral?: ToolDiagnosticsDeferral;
}

/** Text a tool result carries while its check continues in the background. */
export const PENDING_DIAGNOSTICS_TEXT = "Diagnostics still running; findings will follow in a separate message.";

async function runCheck(
	provider: ToolDiagnosticsProvider | undefined,
	absolutePath: string,
	content: string,
	options: CollectToolDiagnosticsOptions,
	startedAt: number,
): Promise<ToolDiagnosticsReport> {
	let result: LspResult;
	try {
		result = provider
			? await provider.getDiagnostics(absolutePath, content, options.before, options.signal)
			: lspResult("skipped", "", { reason: "disabled" });
	} catch (error) {
		result = { ...lspErrorResult(error), text: "Diagnostics unavailable; file mutation succeeded." };
	}
	result.language ??= languageIdForExtension(extname(absolutePath));
	const reportId = result.reportId;
	return {
		...(result.text ? { diagnostics: result.text } : {}),
		lsp: lspOperationMetadata(result, options.trigger, "diagnostics", startedAt),
		...(reportId !== undefined && provider?.retractReport
			? { retract: () => provider.retractReport?.(reportId) }
			: {}),
	};
}

/**
 * Collect diagnostics for a mutation. With a deferral, waits at most its
 * inline budget: a check still running then reports `pending` and continues
 * in the background, handed to the deferral.
 */
export async function collectToolDiagnostics(
	provider: ToolDiagnosticsProvider | undefined,
	absolutePath: string,
	content: string,
	options: CollectToolDiagnosticsOptions,
): Promise<{ diagnostics?: string; lsp: LspOperationMetadata; pending?: true }> {
	const { trigger, deferral } = options;
	const startedAt = performance.now();
	if (!provider || !deferral) {
		const { retract: _retract, ...report } = await runCheck(provider, absolutePath, content, options, startedAt);
		return report;
	}
	const sequence = await deferral.supersede(absolutePath);
	const check = runCheck(provider, absolutePath, content, options, startedAt);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const inline = await Promise.race([
		check,
		new Promise<undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), Math.max(0, deferral.inlineMs()));
		}),
	]);
	clearTimeout(timer);
	if (inline) {
		const { retract: _retract, ...report } = inline;
		return report;
	}
	const lsp = lspOperationMetadata(
		lspResult("pending", "", { reason: "inline-budget", language: languageIdForExtension(extname(absolutePath)) }),
		trigger,
		"diagnostics",
		startedAt,
	);
	deferral.defer({
		toolCallId: options.toolCallId,
		origin: options.origin,
		absolutePath,
		path: options.path,
		trigger,
		pendingOperationId: lsp.operationId,
		sequence,
		report: check,
	});
	return { lsp, pending: true };
}
