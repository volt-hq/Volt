import type { AgentMessage, AgentTool, Conversation, ConversationInputAdmission } from "@hansjm10/volt-agent-core";
import { describe, expect, it, vi } from "vitest";
import type { LspOperationMetadata } from "../src/core/lsp/outcome.ts";
import { SessionDeferredLspDiagnostics } from "../src/core/session/deferred-lsp-diagnostics.ts";
import type { SessionWriter } from "../src/core/session-writer.ts";
import type { DeferredToolDiagnostics } from "../src/core/tools/diagnostics-provider.ts";

const PATH = "/work/a.foo";

function deferred<T>() {
	let resolve: (value: T) => void = () => {};
	const promise = new Promise<T>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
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
	retract: ReturnType<typeof vi.fn>;
	/** Settles the `lsp_deferred_check` entry write. */
	recorded: () => void;
	check: () => DeferredToolDiagnostics;
}

function fixture(options: { wakes?: boolean } = {}): Fixture {
	const admission = deferred<ConversationInputAdmission>();
	const entry = deferred<string>();
	const queueMessages = vi.fn(
		(_kind: "steer", _messages: readonly AgentMessage[], _options?: { wake?: false }) => admission.promise,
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
		recorded: () => entry.resolve("entry-1"),
		check: () => ({
			toolCallId: "call-1",
			absolutePath: PATH,
			path: "a.foo",
			trigger: "edit",
			pendingOperationId: "op-pending",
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

		await deferral.supersede(PATH);
		expect(withdrawHostInput).not.toHaveBeenCalled();
		admit();
		await vi.waitFor(() => expect(withdrawHostInput).toHaveBeenCalledWith("late-1"));
		await vi.waitFor(() => expect(retract).toHaveBeenCalled());
	});

	it("withdraws a report whose turn was fenced while it was admitted", async () => {
		const { deferral, queueMessages, withdrawHostInput, admit, retract, recorded, check } = fixture();
		deferral.defer(check());
		recorded();
		await vi.waitFor(() => expect(queueMessages).toHaveBeenCalledOnce());

		await deferral.fence("turn-1");
		admit();
		await vi.waitFor(() => expect(withdrawHostInput).toHaveBeenCalledWith("late-1"));
		await vi.waitFor(() => expect(retract).toHaveBeenCalled());
	});

	it("never queues a report superseded before it was decided", async () => {
		const { deferral, queueMessages, retract, recorded, check } = fixture();
		deferral.defer(check());
		await Promise.resolve();
		await deferral.supersede(PATH);
		recorded();
		await vi.waitFor(() => expect(retract).toHaveBeenCalled());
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

	it("queues a waking steer, or a quiet one where the host does not wake", async () => {
		for (const wakes of [true, false]) {
			const { deferral, queueMessages, recorded, check } = fixture({ wakes });
			deferral.defer(check());
			recorded();
			await vi.waitFor(() => expect(queueMessages).toHaveBeenCalledOnce());
			expect(queueMessages.mock.calls[0]?.[2]).toEqual(wakes ? {} : { wake: false });
		}
	});
});
