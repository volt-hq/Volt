import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { expect, it } from "vitest";
import { createHarness } from "./harness.ts";

it("records the admitted prefix for refresh and rejects stale snapshots", async () => {
	const frames: Context[] = [];
	const h = await createHarness({
		api: "openai-responses",
		models: [{ id: "cached", promptCache: { modes: ["implicit"], retention: { short: {} }, refreshesOnHit: true } }],
		refreshPromptCache: (context) => {
			frames.push(context);
			return { status: "refreshed", usage: fauxAssistantMessage("ok").usage };
		},
		seed: (seed) => {
			seed.user("hello").assistant("partial", { stopReason: "aborted" });
		},
	});
	try {
		h.setResponses([
			(ctx) => {
				frames.push(ctx);
				return fauxAssistantMessage("one");
			},
			(ctx) => {
				frames.push(ctx);
				return fauxAssistantMessage("two");
			},
		]);
		await h.session.prompt("retry");
		const prefix = frames[0]!.providerPrefix!;
		expect(prefix.controls).toHaveLength(1);
		expect(prefix.controls[0]!.before).toBe(2);
		expect((await h.control.conversation.refreshPromptCache()).status).toBe("refreshed");
		expect(frames[1]!.providerPrefix).toEqual(prefix);
		await h.session.setAgentMode("plan");
		expect(h.control.conversation.canRefreshPromptCache()).toBe(false);
		await h.session.prompt("plan");
		const next = frames[2]!.providerPrefix!;
		expect(next.controls[0]).toEqual(prefix.controls[0]);
		expect(next.controls[1]!.active).toEqual(h.session.getActiveToolNames());
		expect(next.controls[1]!.before).toBe(frames[2]!.messages.length);
		expect(next.controls[1]!.instructions).toContain("VOLT PLAN MODE");
		expect(next.tools).toEqual(prefix.tools);
	} finally {
		await h.cleanup();
	}
});

it("drops rejected refresh state and refuses a stale recovery after configuration changes", async () => {
	const h = await createHarness({
		api: "openai-responses",
		models: [{ id: "cached", promptCache: { modes: ["implicit"], retention: { short: {} }, refreshesOnHit: true } }],
		refreshPromptCache: () => ({ status: "refreshed", usage: fauxAssistantMessage("ok").usage }),
	});
	try {
		const checks: boolean[] = [];
		h.setResponses([
			(_ctx, options) => {
				const current = options!.onProviderPrefixRejected!();
				checks.push(current());
				h.control.conversation.setStreamOptions({ cacheRetention: "none" });
				checks.push(current());
				return fauxAssistantMessage("ok");
			},
		]);
		await h.session.prompt("go");
		expect(checks).toEqual([true, false]);
		expect((await h.control.conversation.refreshPromptCache()).status).toBe("unavailable");
	} finally {
		await h.cleanup();
	}
});

it.each([false, true])(
	"uses no tools only for the actual final-response request (ignored selector: %s)",
	async (ignored) => {
		const h = await createHarness({ api: "openai-codex-responses" });
		try {
			const s = h.session;
			const path = join(h.tempDir, "blocked.txt");
			await s.setAgentMode("plan");
			const d = await s.updatePlan({ title: "Test", summary: "test", steps: [{ text: "Verify" }] });
			await s.submitPlan({ planId: d.id, expectedRevision: d.revision, title: "Test", summary: "test" });
			const r = s.planningState.plan!;
			await s.activatePlan(r.id, r.revision, {
				strategy: "retain_context",
				id: "run",
				approvedRevision: r.revision,
				sourceSessionId: s.sessionId,
				targetSessionId: s.sessionId,
			});
			const args = (status: "in_progress" | "completed") => ({
				planId: d.id,
				expectedRevision: s.planningState.plan!.revision,
				updates: [{ id: d.steps[0]!.id, status }],
			});
			await s.updatePlanProgress(args("in_progress"));
			const frames: Context[] = [];
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("update_plan_progress", args("completed")), { stopReason: "toolUse" }),
				...["finished", "next"].map((text) => (ctx: Context) => {
					frames.push(ctx);
					if (ignored && text === "finished")
						return fauxAssistantMessage(fauxToolCall("write", { path, content: "blocked" }), {
							stopReason: "toolUse",
						});
					return fauxAssistantMessage(text);
				}),
			]);
			await s.prompt("finish");
			expect(existsSync(path)).toBe(false);
			if (ignored) expect(s.messages.at(-1)).toMatchObject({ role: "toolResult", isError: true });
			await s.prompt("next");
			const final = frames[0]!.providerPrefix!.controls.at(-1)!;
			expect(final.active).toEqual([]);
			expect(final.instructions).toContain("VOLT FINAL RESPONSE");
			expect(frames[1]!.providerPrefix!.controls.at(-2)).toEqual(final);
			expect(frames[1]!.providerPrefix!.controls.at(-1)!.active).toContain("bash");
		} finally {
			await h.cleanup();
		}
	},
);
