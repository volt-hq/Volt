import type { AgentMessage, AgentTool, Conversation, ConversationInputAdmission } from "@hansjm10/volt-agent-core";
import { describe, expect, it, vi } from "vitest";
import type { LspOperationMetadata } from "../src/core/lsp/outcome.ts";
import { SessionDeferredLspDiagnostics } from "../src/core/session/deferred-lsp-diagnostics.ts";
import type { SessionWriter } from "../src/core/session-writer.ts";
import type { DeferredToolDiagnostics, ToolDiagnosticsReport } from "../src/core/tools/diagnostics-provider.ts";

const PATH = "/work/a.foo";

function deferred<T>() {
	let resolve: (value: T) => void = () => {};
	const promise = new Promise<T>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

/** Tracks whether `promise` settled, after giving pending work a chance to run. */
async function settlement(promise: Promise<unknown>): Promise<() => boolean> {
	let settled = false;
	void promise.then(() => {
		settled = true;
	});
	await new Promise((resolve) => setTimeout(resolve, 10));
	return () => settled;
}

function lsp(): LspOperationMetadata {
	return {
		operationId: "op-late",
		trigger: "edit",
		action: "diagnostics",
		completedAt: "2026-12-07T00:00:00.000Z",
		outcome: "success",
		reason: "success",
		language: "foo",
		server: "fake",
		durationMs: 1,
		coldStartMs: 0,
		diagnosticCount: 1,
		resultCount: 1,
		freshness: "fresh",
		source: "push",
	};
}

interface Fixture {
	deferral: SessionDeferredLspDiagnostics;
	queueMessages: ReturnType<typeof vi.fn>;
	withdrawHostInput: ReturnType<typeof vi.fn>;
	admit: () => void;
	/** The conversation refuses the report: its turn was fenced. */
	refuse: () => void;
	retract: ReturnType<typeof vi.fn>;
	/** Settles the `lsp_deferred_check` entry write. */
	recorded: () => void;
	check: (sequence?: number) => DeferredToolDiagnostics;
}

function fixture(options: { wakes?: boolean } = {}): Fixture {
	const admission = deferred<ConversationInputAdmission>();
	const entry = deferred<string>();
	const queueMessages = vi.fn(
		(_kind: "steer", _messages: readonly AgentMessage[], _options?: { wake?: false; turnId?: string }) =>
			admission.promise,
	);
	const withdrawHostInput = vi.fn(async (_clientMessageId: string) => true);
	const conversation = {
		operation: { kind: "turn", id: "turn-1" },
		queueMessages,
		work: { withdrawHostInput },
	} as unknown as Conversation<AgentTool>;
	const writer = { appendCustomEntry: () => entry.promise } as unknown as SessionWriter;
	const deferral = new SessionDeferredLspDiagnostics({
		conversation: () => conversation,
		sessionWriter: () => writer,
		isDisposed: () => false,
		inlineMs: () => 50,
		wakes: () => options.wakes ?? true,
	});
	const retract = vi.fn();
	return {
		deferral,
		queueMessages,
		withdrawHostInput,
		retract,
		admit: () => admission.resolve({ clientMessageId: "late-1", ordinals: [1], completion: new Promise(() => {}) }),
		refuse: () =>
			admission.resolve({
				clientMessageId: "late-1",
				ordinals: [],
				completion: Promise.resolve({ state: "withdrawn" }),
			}),
		recorded: () => entry.resolve("entry-1"),
		check: (sequence = 0) => ({
			toolCallId: "call-1",
			absolutePath: PATH,
			path: "a.foo",
			trigger: "edit",
			pendingOperationId: "op-pending",
			sequence,
			report: Promise.resolve({ diagnostics: "a.foo(1,1): error: late", lsp: lsp(), retract }),
		}),
	};
}

describe("SessionDeferredLspDiagnostics", () => {
	it("withdraws a report a newer check of the file superseded while it was admitted", async () => {
		const { deferral, queueMessages, withdrawHostInput, admit, retract, recorded, check } = fixture();
		deferral.defer(check());
		recorded();
		await vi.waitFor(() => expect(queueMessages).toHaveBeenCalledOnce());

		const superseding = deferral.supersede(PATH);
		const superseded = await settlement(superseding);
		expect(superseded()).toBe(false);
		expect(withdrawHostInput).not.toHaveBeenCalled();
		admit();
		// The newer check starts only once the report is retracted.
		await superseding;
		expect(withdrawHostInput).toHaveBeenCalledWith("late-1");
		expect(retract).toHaveBeenCalled();
	});

	it("retracts a report the conversation refused because its check's turn was fenced", async () => {
		const { deferral, queueMessages, withdrawHostInput, refuse, retract, recorded, check } = fixture();
		deferral.defer(check());
		recorded();
		await vi.waitFor(() => expect(queueMessages).toHaveBeenCalledOnce());
		refuse();
		await vi.waitFor(() => expect(retract).toHaveBeenCalledOnce());
		// Nothing was queued, so a newer check of the file has nothing to withdraw.
		await deferral.supersede(PATH);
		expect(withdrawHostInput).not.toHaveBeenCalled();
		expect(retract).toHaveBeenCalledOnce();
	});

	it("never queues a report superseded before it was decided", async () => {
		const { deferral, queueMessages, retract, recorded, check } = fixture();
		deferral.defer(check());
		await Promise.resolve();
		const superseding = deferral.supersede(PATH);
		const superseded = await settlement(superseding);
		expect(superseded()).toBe(false);
		expect(retract).not.toHaveBeenCalled();
		recorded();
		await superseding;
		expect(retract).toHaveBeenCalled();
		expect(queueMessages).not.toHaveBeenCalled();
	});

	it("keeps an admitted report that nothing withdrew", async () => {
		const { deferral, queueMessages, withdrawHostInput, admit, retract, recorded, check } = fixture();
		deferral.defer(check());
		recorded();
		await vi.waitFor(() => expect(queueMessages).toHaveBeenCalledOnce());
		admit();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(withdrawHostInput).not.toHaveBeenCalled();
		expect(retract).not.toHaveBeenCalled();
		// The admitted report is still withdrawable by a newer check.
		await deferral.supersede(PATH);
		expect(withdrawHostInput).toHaveBeenCalledWith("late-1");
	});

	it("keeps a newer check's admitted report withdrawable when an earlier check finishes after it", async () => {
		const { deferral, queueMessages, withdrawHostInput, admit, recorded } = fixture();
		recorded();
		const newerRetract = vi.fn<() => void>();
		const older = deferred<ToolDiagnosticsReport>();
		const olderRetract = vi.fn<() => void>();
		const base = { absolutePath: PATH, path: "a.foo", trigger: "edit" as const, pendingOperationId: "op-pending" };
		deferral.defer({
			...base,
			toolCallId: "call-old",
			sequence: await deferral.supersede(PATH),
			report: older.promise,
		});
		const newerReport: ToolDiagnosticsReport = {
			diagnostics: "a.foo(2,1): error: newer",
			lsp: lsp(),
			retract: newerRetract,
		};
		deferral.defer({
			...base,
			toolCallId: "call-new",
			sequence: await deferral.supersede(PATH),
			report: Promise.resolve(newerReport),
		});
		await vi.waitFor(() => expect(queueMessages).toHaveBeenCalledOnce());
		admit();
		await new Promise((resolve) => setTimeout(resolve, 10));

		// The earlier check fails late with text of its own: it is retracted, never delivered.
		older.resolve({
			diagnostics: "Diagnostics unavailable; file mutation succeeded.",
			lsp: { ...lsp(), outcome: "request-failed", reason: "request-failed" },
			retract: olderRetract,
		});
		await vi.waitFor(() => expect(olderRetract).toHaveBeenCalled());
		expect(queueMessages).toHaveBeenCalledOnce();

		// The newer report is still withdrawn by the next check of the file.
		await deferral.supersede(PATH);
		expect(withdrawHostInput).toHaveBeenCalledWith("late-1");
		expect(newerRetract).toHaveBeenCalled();
	});

	it("queues a waking steer, or a quiet one where the host does not wake, under its check's turn", async () => {
		for (const wakes of [true, false]) {
			const { deferral, queueMessages, recorded, check } = fixture({ wakes });
			deferral.defer(check());
			recorded();
			await vi.waitFor(() => expect(queueMessages).toHaveBeenCalledOnce());
			expect(queueMessages.mock.calls[0]?.[2]).toEqual(
				wakes ? { turnId: "turn-1" } : { wake: false, turnId: "turn-1" },
			);
		}
	});
});
