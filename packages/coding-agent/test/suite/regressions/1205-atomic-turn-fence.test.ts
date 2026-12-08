/**
 * Issue #1205: a turn fence that ran while a host input was being admitted
 * could not see it, so a fenced turn's work notice was queued anyway. The
 * conversation now fences turns and admits host input in one commit lane: a
 * fence that runs while the input commits withdraws it, and work running
 * when its turn is fenced stays fenced however many turns are fenced later.
 */

import {
	type AgentTool,
	Conversation,
	type ConversationLogAppend,
	type ConversationLogAppendResult,
	InMemoryConversationLog,
	type StreamFn,
} from "@hansjm10/volt-agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveState } from "../../../src/core/host/live-state.ts";
import type { LspOperationMetadata } from "../../../src/core/lsp/outcome.ts";
import { SessionDeferredLspDiagnostics } from "../../../src/core/session/deferred-lsp-diagnostics.ts";
import type { SessionWriter } from "../../../src/core/session-writer.ts";
import { type WorkExecution, WorkRegistry } from "../../../src/core/work/registry.ts";

const noTurns: StreamFn = () => {
	throw new Error("No turn runs in this test");
};

/** A log whose appends wait once held, so the test can fence while a commit is in flight. */
class HeldLog extends InMemoryConversationLog {
	private gate: PromiseWithResolvers<void> | undefined;
	private appending = Promise.withResolvers<void>();

	/** Hold appends from now on; resolves once one is waiting. */
	hold(): Promise<void> {
		this.gate = Promise.withResolvers<void>();
		this.appending = Promise.withResolvers<void>();
		return this.appending.promise;
	}

	release(): void {
		this.gate?.resolve();
		this.gate = undefined;
	}

	override async append(batch: ConversationLogAppend): Promise<ConversationLogAppendResult> {
		const gate = this.gate;
		if (gate) {
			this.appending.resolve();
			await gate.promise;
		}
		return await super.append(batch);
	}
}

const opened: Conversation[] = [];

afterEach(async () => {
	for (const conversation of opened.splice(0)) await conversation.close().catch(() => undefined);
});

async function open(log: HeldLog): Promise<Conversation> {
	const conversation = await Conversation.open({ log, stream: noTurns, resolveModel: () => undefined });
	opened.push(conversation);
	return conversation;
}

function hostInputStates(conversation: Conversation): string[] {
	return [...conversation.state.clientInputs.inputs.values()]
		.filter((record) => record.origin === "host")
		.map((record) => record.state);
}

function lsp(): LspOperationMetadata {
	return {
		operationId: "op-late",
		trigger: "edit",
		action: "diagnostics",
		completedAt: "2026-12-08T00:00:00.000Z",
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

describe("issue #1205: turn fences are atomic with host input admission", () => {
	it("withdraws a work notice whose finish was committing when its turn was fenced", async () => {
		const log = new HeldLog("1205-work");
		const conversation = await open(log);
		const registry = new WorkRegistry({
			conversationId: () => conversation.conversationId,
			work: () => conversation.work,
			state: () => conversation.state,
			live: () => new LiveState({ head: () => conversation.state.ordinal }),
			turnId: () => "turn-1",
		});
		registry.register({
			kind: "ext:test/run",
			delivery: "wake",
			cancellable: true,
			maxActive: 1,
			title: () => "Run",
		});
		const result = Promise.withResolvers<WorkExecution>();
		const record = await registry.start("ext:test/run", null, () => result.promise);

		const finishing = log.hold();
		result.resolve({ outcome: "completed" });
		await finishing;
		// The turn stops while the work's finish and notice commit.
		const fencing = conversation.fenceTurn("turn-1");
		log.release();
		await fencing;
		await registry.waitForIdle();

		expect(registry.get(record.workId)?.outcome).toBe("completed");
		expect(hostInputStates(conversation)).toEqual(["withdrawn"]);
		expect(conversation.queue.steer).toEqual([]);
	});

	it("drops the notice of work that outlived more turn fences than the conversation remembers", async () => {
		const conversation = await open(new HeldLog("1205-long-work"));
		let turnId: string | undefined = "turn-1";
		const registry = new WorkRegistry({
			conversationId: () => conversation.conversationId,
			work: () => conversation.work,
			state: () => conversation.state,
			live: () => new LiveState({ head: () => conversation.state.ordinal }),
			turnId: () => turnId,
		});
		registry.register({
			kind: "ext:test/run",
			delivery: "wake",
			cancellable: true,
			maxActive: 1,
			title: () => "Run",
		});
		const result = Promise.withResolvers<WorkExecution>();
		const record = await registry.start("ext:test/run", null, () => result.promise);
		turnId = undefined;

		for (let turn = 1; turn <= 40; turn++) await conversation.fenceTurn(`turn-${turn}`);
		result.resolve({ outcome: "completed" });
		await registry.waitForIdle();

		expect(registry.get(record.workId)?.outcome).toBe("completed");
		expect(hostInputStates(conversation)).toEqual([]);
		expect(conversation.operation).toBeUndefined();
	});

	it("withdraws and retracts late diagnostics whose report was committing when its turn was fenced", async () => {
		const log = new HeldLog("1205-lsp");
		const conversation = await open(log);
		// The check starts during turn-1; everything else is the real conversation.
		const view = {
			operation: { kind: "turn", id: "turn-1" },
			queueMessages: conversation.queueMessages.bind(conversation),
			work: conversation.work,
		} as unknown as Conversation<AgentTool>;
		const deferral = new SessionDeferredLspDiagnostics({
			conversation: () => view,
			sessionWriter: () => ({ appendCustomEntry: async () => "entry" }) as unknown as SessionWriter,
			isDisposed: () => false,
			inlineMs: () => 50,
			wakes: () => true,
		});
		const retract = vi.fn<() => void>();

		const admitting = log.hold();
		deferral.defer({
			toolCallId: "call-1",
			absolutePath: "/work/a.foo",
			path: "a.foo",
			trigger: "edit",
			pendingOperationId: "op-pending",
			sequence: await deferral.supersede("/work/a.foo"),
			report: Promise.resolve({ diagnostics: "a.foo(1,1): error: late", lsp: lsp(), retract }),
		});
		await admitting;
		const fencing = conversation.fenceTurn("turn-1");
		log.release();
		await fencing;

		await vi.waitFor(() => expect(retract).toHaveBeenCalledOnce());
		expect(hostInputStates(conversation)).toEqual(["withdrawn"]);
		expect(conversation.queue.steer).toEqual([]);
	});
});
