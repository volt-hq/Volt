import type { AgentTool, Conversation } from "@hansjm10/volt-agent-core";
import { LSP_DEFERRED_CHECK_ENTRY_TYPE, type LspOperationMetadata } from "../lsp/outcome.ts";
import type { CustomMessage } from "../messages.ts";
import type { SessionWriter } from "../session-writer.ts";
import type {
	DeferredToolDiagnostics,
	ToolDiagnosticsDeferral,
	ToolDiagnosticsReport,
} from "../tools/diagnostics-provider.ts";
import { LSP_DIAGNOSTICS_CUSTOM_TYPE } from "../ui/message-presenters.ts";

/** Fenced turns remembered for checks that finish after their turn was fenced, newest last. */
const FENCED_TURNS_MAX = 32;

export interface DeferredLspDiagnosticsHost {
	conversation(): Conversation<AgentTool>;
	sessionWriter(): SessionWriter;
	isDisposed(): boolean;
	/** How long an edit/write result waits for its check, in milliseconds. */
	inlineMs(): number;
	/** Whether late findings start a turn on an idle conversation; otherwise they are delivered only during a turn. */
	wakesWhenIdle(): boolean;
}

interface QueuedReport {
	readonly clientMessageId: string;
	readonly turnId: string | undefined;
	readonly retract: (() => void) | undefined;
}

/** Details of an `lsp_diagnostics` message. */
export type LspDiagnosticsMessageDetails = {
	toolCallId: string;
	path: string;
	trigger: "edit" | "write";
	operationId: string;
};

/**
 * Delivery of edit/write checks that outlived the inline wait. Every
 * completion is recorded as an `lsp_deferred_check` entry; findings are
 * queued as a waking host steer, so a running turn takes them with its next
 * request and an idle conversation starts a turn for them. A newer check of
 * the same file withdraws a report no turn took yet, and a turn that stops on
 * a final response, a policy, or a tool fences the reports of checks it
 * started. A withdrawn or undelivered report is retracted, so its findings
 * are reported again by the next check.
 */
export class SessionDeferredLspDiagnostics implements ToolDiagnosticsDeferral {
	private readonly host: DeferredLspDiagnosticsHost;
	/** Reports queued and not yet taken, by file. */
	private readonly queued = new Map<string, QueuedReport>();
	private readonly fenced: string[] = [];

	constructor(host: DeferredLspDiagnosticsHost) {
		this.host = host;
	}

	inlineMs(): number {
		return this.host.inlineMs();
	}

	async supersede(absolutePath: string): Promise<void> {
		const report = this.queued.get(absolutePath);
		if (!report) return;
		this.queued.delete(absolutePath);
		await this.withdraw(report);
	}

	defer(check: DeferredToolDiagnostics): void {
		const turnId = this.turnId();
		void check.report.then(
			(report) => this.finish(check, turnId, report),
			() => undefined,
		);
	}

	/** Fence the checks `turnId` started: their late reports are not delivered, and queued ones are withdrawn. */
	async fence(turnId: string): Promise<void> {
		if (!this.fenced.includes(turnId)) {
			this.fenced.push(turnId);
			if (this.fenced.length > FENCED_TURNS_MAX) this.fenced.shift();
		}
		const withdrawn = [...this.queued].filter(([, report]) => report.turnId === turnId);
		for (const [path] of withdrawn) this.queued.delete(path);
		await Promise.all(withdrawn.map(([, report]) => this.withdraw(report)));
	}

	private turnId(): string | undefined {
		if (this.host.isDisposed()) return undefined;
		const operation = this.host.conversation().operation;
		return operation?.kind === "turn" ? operation.id : undefined;
	}

	private async withdraw(report: QueuedReport): Promise<void> {
		try {
			if (await this.host.conversation().work.withdrawHostInput(report.clientMessageId)) report.retract?.();
		} catch {
			// A closed conversation delivers nothing more.
		}
	}

	private async finish(
		check: DeferredToolDiagnostics,
		turnId: string | undefined,
		report: ToolDiagnosticsReport,
	): Promise<void> {
		if (this.host.isDisposed()) return;
		const lsp: LspOperationMetadata = { ...report.lsp, deferredFrom: check.pendingOperationId };
		try {
			await this.host.sessionWriter().appendCustomEntry(LSP_DEFERRED_CHECK_ENTRY_TYPE, {
				toolCallId: check.toolCallId,
				lsp,
			});
		} catch {
			// Evidence is best-effort; delivery does not depend on it.
		}
		const text = report.diagnostics;
		// Findings and actionable failures are delivered; a late timeout or cancellation says nothing new.
		const delivers =
			text !== undefined &&
			lsp.outcome !== "cancelled" &&
			(report.retract !== undefined || lsp.outcome !== "timeout") &&
			(turnId === undefined || !this.fenced.includes(turnId)) &&
			!this.host.isDisposed() &&
			(this.host.wakesWhenIdle() || this.turnId() !== undefined);
		if (!delivers) {
			report.retract?.();
			return;
		}
		const details: LspDiagnosticsMessageDetails = {
			toolCallId: check.toolCallId,
			path: check.path,
			trigger: check.trigger,
			operationId: lsp.operationId,
		};
		const message: CustomMessage<LspDiagnosticsMessageDetails> = {
			role: "custom",
			customType: LSP_DIAGNOSTICS_CUSTOM_TYPE,
			content: `Late diagnostics for ${check.trigger} of ${check.path} (tool call ${check.toolCallId}):\n${text}`,
			display: true,
			details,
			timestamp: Date.now(),
		};
		let queued: QueuedReport;
		try {
			const admission = await this.host.conversation().queueMessages("steer", [message]);
			queued = { clientMessageId: admission.clientMessageId, turnId, retract: report.retract };
			void admission.completion.then(
				(completion) => {
					if (this.queued.get(check.absolutePath) === queued) this.queued.delete(check.absolutePath);
					if (completion.state === "withdrawn") queued.retract?.();
				},
				() => {
					if (this.queued.get(check.absolutePath) === queued) this.queued.delete(check.absolutePath);
				},
			);
		} catch {
			report.retract?.();
			return;
		}
		this.queued.set(check.absolutePath, queued);
	}
}
