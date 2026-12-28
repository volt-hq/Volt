import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FINAL_RESPONSE_POLICY } from "@hansjm10/volt-agent-core";
import { applyReplayPolicy, type Context, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { expect, it } from "vitest";
import { convertToLlm } from "../../src/core/messages.ts";
import { policyTimeline } from "../../src/core/session/provider-policy.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { getScratchDirectoryName, getScratchSessionsDirectory } from "../../src/core/session-scratch.ts";
import { encodeSolidPng } from "../utilities/test-images.ts";
import { createHarness, getMessageText } from "./harness.ts";
import { createHostHarness } from "./host-harness.ts";

it("offers present only in ordinary Build requests, including in the cached provider catalog", async () => {
	const h = await createHarness({ systemPrompt: "" });
	try {
		const runtime = h.control.toolRuntime;
		const catalog = runtime.providerCatalog()!;
		expect(catalog.tools.map(({ name }) => name)).toContain("present");
		expect(runtime.trustedOperationResolver("present")?.resolve({})).toMatchObject({
			capabilities: ["workspace.read", "session.execution"],
		});
		const check = (mode: keyof typeof catalog.selections) => {
			expect(h.session.getActiveToolNames()).toEqual(catalog.selections[mode]);
			expect(h.session.getActiveToolNames().includes("present")).toBe(mode === "build");
			expect(h.session.getAllTools().some(({ name }) => name === "present")).toBe(mode === "build");
			expect(h.session.systemPrompt.includes("call present alone")).toBe(mode === "build");
		};
		check("build");
		await h.session.startGoal("Complete the export");
		check("goal");
		await h.session.stopGoal();
		check("build");
		await h.session.setAgentMode("plan");
		check("plan");
		h.setResponses([fauxAssistantMessage("ok")]);
		await h.session.prompt("Research");
		const draft = await h.session.updatePlan({ title: "T", summary: "S", steps: [{ text: "one" }] });
		await h.session.submitPlan({ planId: draft.id, expectedRevision: draft.revision, title: "T", summary: "S" });
		const ready = h.session.planningState.plan!;
		await h.session.activatePlan(ready.id, ready.revision, {
			strategy: "retain_context",
			id: "r",
			approvedRevision: ready.revision,
			sourceSessionId: h.session.sessionId,
			targetSessionId: h.session.sessionId,
		});
		check("approved");
		expect(runtime.providerCatalog()).toEqual(catalog);
	} finally {
		await h.cleanup();
	}
});

it.each([false, true])(
	"disables tools for exactly the final reply and replays that boundary (blockImages=%s)",
	async (blockImages) => {
		const h = await createHostHarness({ globalSettings: { images: { blockImages } } });
		try {
			const conversation = await h.openStartup();
			const { session } = conversation;
			const bytes = await encodeSolidPng(3, 2);
			writeFileSync(join(h.tempDir, "good.png"), bytes);
			const requests: Context[] = [];
			const record = (answer: ReturnType<typeof fauxAssistantMessage>) => (ctx: Context) => {
				requests.push(ctx);
				return answer;
			};
			const select = (path: string) => fauxToolCall("present", { images: [{ path }] });
			h.faux.setResponses([
				record(fauxAssistantMessage(select("bad.png"), { stopReason: "toolUse" })),
				record(fauxAssistantMessage(select("good.png"), { stopReason: "toolUse" })),
				record(fauxAssistantMessage("Here it is")),
				record(fauxAssistantMessage("Next")),
			]);
			await session.prompt("Show me");
			expect(requests).toHaveLength(3);
			expect(requests[2].tools).toEqual([]);
			expect(requests[2].systemPrompt).toContain(FINAL_RESPONSE_POLICY);
			await session.prompt("Continue");
			expect(requests).toHaveLength(4);
			for (const index of [0, 1, 3]) {
				expect(requests[index].tools?.map(({ name }) => name)).toContain("present");
				expect(requests[index].systemPrompt).not.toContain(FINAL_RESPONSE_POLICY);
			}
			for (const request of requests.slice(2)) {
				expect(JSON.stringify(request.messages).includes(bytes.toString("base64"))).toBe(!blockImages);
			}
			const ref = session.sessionRef!;
			await h.host.close(conversation);
			const reopened = await createHarness({ sessionManager: await SessionManager.open(ref) });
			try {
				const state = reopened.control.conversation.state;
				const messages = applyReplayPolicy(convertToLlm([...state.context.messages]));
				expect(policyTimeline(state, messages, false)?.map(({ mode }) => mode)).toEqual([
					"build",
					"final",
					"build",
				]);
				expect(reopened.session.getActiveToolNames()).toContain("present");
				expect(JSON.stringify(messages)).toContain(bytes.toString("base64"));
			} finally {
				await reopened.cleanup();
			}
		} finally {
			await h.cleanup();
		}
	},
);

it.each(["present", "read"])("refuses a selection batched with %s without disabling tools", async (sibling) => {
	const h = await createHarness();
	try {
		const path = "good.png";
		writeFileSync(join(h.tempDir, path), await encodeSolidPng(2, 2));
		const select = () => fauxToolCall("present", { images: [{ path }] });
		let next: Context | undefined;
		h.setResponses([
			fauxAssistantMessage([select(), sibling === "present" ? select() : fauxToolCall("read", { path })], {
				stopReason: "toolUse",
			}),
			(ctx) => {
				next = ctx;
				return fauxAssistantMessage("retry later");
			},
		]);
		await h.session.prompt("Show me");
		const results = h.session.messages.filter((m) => m.role === "toolResult");
		expect(results.map((m) => m.isError)).toEqual([true, sibling === "present"]);
		expect(getMessageText(results[0])).toContain("Call present alone");
		expect(next?.tools?.map(({ name }) => name)).toContain("present");
	} finally {
		await h.cleanup();
	}
});

it("expands scratch aliases in each image path and rejects traversal before delivery", async () => {
	const h = await createHarness();
	try {
		const dir = join(
			getScratchSessionsDirectory(h.scratchRoot),
			getScratchDirectoryName(h.session.sessionId),
			"scratch",
		);
		writeFileSync(join(dir, "one.png"), await encodeSolidPng(2, 2));
		writeFileSync(join(dir, "two.png"), await encodeSolidPng(3, 2));
		const select = (file: string) =>
			fauxAssistantMessage(
				fauxToolCall("present", {
					images: [{ path: "$VOLT_SCRATCH_DIR/one.png" }, { path: `$VOLT_SCRATCH_DIR/${file}`, caption: "Two" }],
				}),
				{ stopReason: "toolUse" },
			);
		h.setResponses([select("../scratch/two.png"), select("two.png"), fauxAssistantMessage("done")]);
		await h.session.prompt("Show both");
		const [bad, good] = h.session.messages.filter((message) => message.role === "toolResult");
		expect(bad.isError).toBe(true);
		expect(getMessageText(bad)).toContain("Scratch paths cannot contain");
		expect(good).toMatchObject({ isError: false, details: { finalImages: [{}, { caption: "Two" }] } });
	} finally {
		await h.cleanup();
	}
});
