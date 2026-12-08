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
	/**
	 * Whether late findings wake the conversation: they extend a running turn
	 * or start one on an idle conversation. Otherwise they are queued quietly
	 * and ride the next request a turn makes.
	 */
	wakes(): boolean;
}

interface QueuedReport {
	readonly turnId: string | undefined;
	readonly retract: (() => void) | undefined;
	/** Set once the conversation admitted the report. */
	clientMessageId?: string;
	/** A newer check or a fence withdrew the report, possibly before it was admitted. */
	withdrawn: boolean;
	/** Settles once `finish` retracted the report, or admitted it and withdrew it when asked to. */
	readonly settled: Promise<void>;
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
 * request and an idle conversation starts a turn for them (a quiet steer
 * where the host does not wake: it rides the next request). A newer check of
 * the same file withdraws a report no turn took yet and silences earlier
 * checks of it still running, and a turn that stops on
 * a final response, a policy, or a tool fences the reports of checks it
 * started. A withdrawn or undelivered report is retracted, so its findings
 * are reported again by the next check.
 */
export class SessionDeferredLspDiagnostics implements ToolDiagnosticsDeferral {
	private readonly host: DeferredLspDiagnosticsHost;
	/** Reports being decided, admitted, or queued and not yet taken, by file. */
	private readonly queued = new Map<string, QueuedReport>();
	/** Sequence of the latest check started, by file; an earlier check finishing later reports nothing. */
	private readonly latest = new Map<string, number>();
	private sequence = 0;
	private readonly fenced: string[] = [];

	constructor(host: DeferredLspDiagnosticsHost) {
		this.host = host;
	}

	inlineMs(): number {
		return this.host.inlineMs();
	}

	async supersede(absolutePath: string): Promise<number> {
		// Taken before any await, so checks of the file are ordered by when they start.
		const sequence = ++this.sequence;
		this.latest.set(absolutePath, sequence);
		const report = this.queued.get(absolutePath);
		if (report) {
			this.queued.delete(absolutePath);
			await this.withdraw(report);
		}
		return sequence;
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
		report.withdrawn = true;
		// A report not admitted yet is withdrawn by `finish` once it is, or never queued and retracted.
		// Waiting for that lets the next check of the file compare against the retracted report.
		if (report.clientMessageId === undefined) {
			await report.settled;
			return;
		}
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
		// A newer check of the file started: this report is recorded and retracted, and never
		// registered, so it cannot displace the newer check's report.
		const superseded = (this.latest.get(check.absolutePath) ?? check.sequence) > check.sequence;
		const settled = Promise.withResolvers<void>();
		const queued: QueuedReport = { turnId, retract: report.retract, withdrawn: superseded, settled: settled.promise };
		// Registered before any await, so a newer check of the file or a fence withdraws it from here on.
		if (!superseded) this.queued.set(check.absolutePath, queued);
		try {
			await this.deliver(check, turnId, report, queued);
		} finally {
			settled.resolve();
		}
	}

	private async deliver(
		check: DeferredToolDiagnostics,
		turnId: string | undefined,
		report: ToolDiagnosticsReport,
		queued: QueuedReport,
	): Promise<void> {
		const forget = () => {
			if (this.queued.get(check.absolutePath) === queued) this.queued.delete(check.absolutePath);
		};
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
		const wakes = this.host.wakes();
		// Findings and actionable failures are delivered; a late timeout or cancellation says nothing new.
		const delivers =
			text !== undefined &&
			lsp.outcome !== "cancelled" &&
			(report.retract !== undefined || lsp.outcome !== "timeout") &&
			!queued.withdrawn &&
			(turnId === undefined || !this.fenced.includes(turnId)) &&
			!this.host.isDisposed() &&
			(wakes || this.turnId() !== undefined);
		if (!delivers) {
			forget();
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
		try {
			// A quiet steer never starts a turn, however the running one ends while it is admitted.
			const admission = await this.host
				.conversation()
				.queueMessages("steer", [message], wakes ? {} : { wake: false });
			queued.clientMessageId = admission.clientMessageId;
			void admission.completion.then((completion) => {
				forget();
				if (completion.state === "withdrawn") queued.retract?.();
			}, forget);
		} catch {
			forget();
			report.retract?.();
			return;
		}
		// Withdrawn while it was admitted: withdraw it now, unless a turn already took it.
		if (queued.withdrawn) await this.withdraw(queued);
	}
}
