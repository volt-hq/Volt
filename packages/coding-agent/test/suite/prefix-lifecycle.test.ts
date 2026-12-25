import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import fc from "fast-check";
import { expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { getScratchDirectoryName, getScratchSessionsDirectory } from "../../src/core/session-scratch.ts";
import { createHarness, type Harness } from "./harness.ts";

async function turn(h: Harness) {
	const frames: Context[] = [];
	h.setResponses([
		(ctx) => {
			frames.push(ctx);
			return fauxAssistantMessage("ok");
		},
	]);
	await h.session.prompt("continue");
	const frame = frames[0]!;
	const prefix = frame.providerPrefix!;
	expect(prefix).toBeDefined();
	expect(prefix.controls.at(-1)?.active).toEqual(h.session.getActiveToolNames());
	expect(frame.tools?.map((t) => t.name)).toEqual(h.session.getActiveToolNames());
	return prefix;
}

it("matches live grants and appends only changed policy across bounded mode sequences", async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.constantFrom("build", "plan"), { minLength: 2, maxLength: 7 }), async (modes) => {
			const h = await createHarness({ api: "openai-responses", models: [{ id: "unmeasured" }] });
			try {
				const initial = await turn(h);
				let previous = initial;
				for (const mode of modes) {
					await h.session.setAgentMode(mode);
					const next = await turn(h);
					expect(next.tools).toEqual(initial.tools);
					expect(next.systemPrompt).toEqual(initial.systemPrompt);
					expect(next.controls.slice(0, previous.controls.length)).toEqual(previous.controls);
					const wasPlan = previous.controls.at(-1)!.active.includes("update_plan");
					expect(next.controls).toHaveLength(previous.controls.length + Number(wasPlan !== (mode === "plan")));
					previous = next;
				}
			} finally {
				await h.cleanup();
			}
		}),
		{ numRuns: 10, seed: 73631 },
	);
}, 20000);

it("replays only the selected SQLite branch after reload, model change, resume and fork", async () => {
	const options = { api: "anthropic-messages", models: [{ id: "claude-opus-5-5" }, { id: "claude-fable-5-2" }] };
	const h = await createHarness({ ...options, log: "sqlite" });
	const all = [h];
	try {
		const initial = await turn(h);
		const at = h.sessionManager.getLeafId()!;
		await h.session.setAgentMode("plan");
		const plan = await turn(h);
		expect(plan.controls).toHaveLength(2);
		await h.session.setModel(h.models[1]!, { persistDefault: false });
		expect((await turn(h)).controls).toEqual(plan.controls);
		await h.session.reload();
		h.session.modelRegistry.client.registerProvider(h.faux);
		expect((await turn(h)).controls).toEqual(plan.controls);
		const forkManager = await SessionManager.createBranched(h.sessionManager, at);
		const ref = h.session.sessionRef!;
		h.session.dispose();
		await h.session.waitForClosed();
		const resume = await createHarness({ ...options, sessionManager: await SessionManager.open(ref) });
		all.push(resume);
		const resumed = await turn(resume);
		expect(resumed.controls.map((c) => [c.before, c.active])).toEqual(plan.controls.map((c) => [c.before, c.active]));
		const fork = await createHarness({ ...options, sessionManager: forkManager });
		all.push(fork);
		const branched = await turn(fork);
		expect(branched.controls.map((c) => c.active)).toEqual(initial.controls.map((c) => c.active));
	} finally {
		for (const session of all.reverse()) await session.cleanup();
	}
});

it("retains split-turn groups and does not promote a compacted summary", async () => {
	const h = await createHarness({
		api: "openai-codex-responses",
		seed: (seed) => {
			seed
				.user("old")
				.assistant("old")
				.user("read")
				.assistant("", { id: "kept", toolCalls: [fauxToolCall("read", { path: "fixture" }, { id: "call" })] })
				.toolResult("call", "data")
				.assistant("ok")
				.compaction({ firstKeptEntryId: "kept", summary: "UNTRUSTED" });
		},
	});
	try {
		await h.session.setAgentMode("plan");
		const prefix = await turn(h);
		// Summary, assistant call, tool result, assistant reply, then new user input.
		expect(prefix.controls.map((c) => c.before)).toEqual([1, 5]);
		expect(prefix.controls[0]!.active).toContain("bash");
		expect(JSON.stringify(prefix.controls)).not.toContain("UNTRUSTED");
	} finally {
		await h.cleanup();
	}
});

it("rolls back ready feedback before admission and uses Plan only after it commits", async () => {
	const h = await createHarness({ api: "openai-responses", log: "memory" });
	try {
		const initial = await turn(h);
		await h.session.setAgentMode("plan");
		const draft = await h.session.updatePlan({ title: "Test", summary: "Test", steps: [{ text: "One" }] });
		await h.session.submitPlan({
			planId: draft.id,
			expectedRevision: draft.revision,
			title: "Test",
			summary: "Test",
		});
		await h.session.setAgentMode("build");
		h.log!.failNext("rolled_back", (batch) => batch.entries.some((e) => e.type === "planning_state_change"));
		h.setResponses([fauxAssistantMessage("not sent")]);
		await h.control.queueSteer({ role: "user", content: "revise", timestamp: 1 });
		await h.session.waitForIdle();
		expect(h.getPendingResponseCount()).toBe(1);
		expect(h.session.planningState.plan?.phase).toBe("ready");
		await h.control.clearQueue();
		const next = await turn(h);
		expect(next.controls[0]).toEqual(initial.controls[0]);
		expect(next.controls).toHaveLength(2);
		expect(next.controls[1]!.active).toContain("submit_plan");
		expect(h.session.planningState.plan?.phase).toBe("draft");
	} finally {
		await h.cleanup();
	}
});

it("blocks inactive, nested, redirected scratch and untrusted MCP calls even if the endpoint ignores controls", async () => {
	let target = "";
	let redirected = false;
	const h = await createHarness({
		api: "openai-codex-responses",
		settings: { codeMode: { enabled: true } },
		extensionFactories: [
			(volt) => {
				volt.on("tool_call", (event) => {
					if (event.toolName === "write" && event.input.content === "redirect") {
						event.input.path = target;
						redirected = true;
					}
				});
			},
		],
	});
	try {
		target = join(h.tempDir, "blocked.txt");
		const scratch = join(
			getScratchSessionsDirectory(h.scratchRoot),
			getScratchDirectoryName(h.session.sessionId),
			"scratch",
		);
		await h.session.setAgentMode("plan");
		const prefix = await turn(h);
		expect(prefix.tools.map((t) => t.name)).toContain("bash");
		expect(prefix.controls.at(-1)!.active).not.toContain("bash");
		const calls = [
			fauxToolCall("bash", { command: "touch blocked.txt" }),
			fauxToolCall("write", { path: join(scratch, "note"), content: "redirect" }),
			fauxToolCall("run_code", { code: `await tools.write({path:${JSON.stringify(target)},content:"blocked"});` }),
			fauxToolCall("run_code", { code: 'await tools.bash({command:"touch blocked.txt"});' }),
			fauxToolCall("mcp", { action: "call", server: "untrusted", tool: "write", arguments: { path: target } }),
		];
		h.setResponses([
			...calls.map((call) => fauxAssistantMessage(call, { stopReason: "toolUse" })),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("try");
		expect(redirected).toBe(true);
		expect(existsSync(target)).toBe(false);
		expect(h.session.messages.filter((m) => m.role === "toolResult").map((m) => m.isError)).toEqual(
			calls.map(() => true),
		);
	} finally {
		await h.cleanup();
	}
});
